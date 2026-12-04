//! Claim indexing: a verified claim bundle becomes `rag.node` rows, inside the caller's scope.
//!
//! # Where this sits
//!
//! The document pipeline (`documents/*.js`) has already converted the file, extracted fields and derived claims
//! (`documents/claims.js`). This module is the only place those claims enter PostgreSQL. It is not a second
//! ingestion pipeline: it takes an artifact the existing pipeline produced and writes the derived index rows.
//!
//! # Why a bundle and not a direct write from JavaScript
//!
//! Three invariants are enforced here rather than in the caller, and all three need the database's own
//! transaction boundary:
//!
//! 1. **Scope comes from the server-side context**, not from the bundle. A bundle that names another tenant or
//!    organisation is refused rather than trusted (`IndexError::ScopeMismatch`).
//! 2. **The content hash is verified before anything is written.** A claim set that does not hash to the digest
//!    the pipeline recorded is refused (`DigestMismatch`), so what is indexed is what was produced.
//! 3. **Re-indexing is idempotent by node identity**, and the row is only rewritten when its content hash
//!    changed — so reprocessing a document converges instead of accumulating duplicates.
//!
//! # Node identity
//!
//! `{tenant}:{organisation}:claim:{document_id}:{revision|none}:{page}:{field}` — deterministic, so the same
//! claim always lands on the same row. The revision segment is `none` when no revision was stated; the index
//! never invents one.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use patia_domain::{OrganisationId, TenantId};
use crate::embed::{Embedder, ModelIdentity};
use patia_persistence::scoped::{Scope, ScopedTransaction};
use patia_persistence::{Database, DbError};

/// One claim, as the pipeline produced it. Field names match `documents/claims.js` exactly; there is no second
/// claim representation to drift out of sync.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ClaimRecord {
    pub document_id: String,
    #[serde(default)]
    pub revision: Option<String>,
    #[serde(default)]
    pub supersedes: Option<String>,
    pub page: i32,
    #[serde(default)]
    pub self_ref: Option<String>,
    pub subject: String,
    pub field: String,
    pub kind: String,
    pub value: String,
    #[serde(default)]
    pub currency: Option<String>,
    #[serde(default)]
    pub unit: Option<String>,
    #[serde(default)]
    pub effective_from: Option<String>,
    #[serde(default)]
    pub effective_to: Option<String>,
    #[serde(default)]
    pub source_text: String,
    #[serde(default)]
    pub method: String,
    /// `extracted` | `ambiguous` | `unverified` — how far this claim got, never an authority ranking.
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub reason: Option<String>,
    /// Hash of the claim as the pipeline built it.
    #[serde(default)]
    pub claim_hash: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BundleDocument {
    pub document_id: String,
    #[serde(default)]
    pub revision: Option<String>,
    #[serde(default)]
    pub supersedes: Option<String>,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub effective_from: Option<String>,
    #[serde(default)]
    pub effective_to: Option<String>,
    #[serde(default)]
    pub extraction_method: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ClaimBundle {
    #[serde(default)]
    pub bundle_version: u32,
    #[serde(default)]
    pub tenant_id: Option<String>,
    #[serde(default)]
    pub organisation_id: Option<String>,
    pub document: BundleDocument,
    pub claims: Vec<ClaimRecord>,
    #[serde(default)]
    pub skipped: Vec<serde_json::Value>,
    #[serde(default)]
    pub content_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize)]
pub struct IndexReport {
    pub inserted: usize,
    pub updated: usize,
    pub unchanged: usize,
    pub index_version: i64,
}

#[derive(Debug)]
pub enum IndexError {
    /// The bundle names a tenant or organisation other than the caller's.
    ScopeMismatch { claimed: String, actual: String },
    /// The claims do not hash to the digest recorded with them.
    DigestMismatch { expected: String, actual: String },
    /// The bundle is structurally unusable, or a claim violates an invariant.
    Invalid(String),
    /// No active index version for the scope: nothing to write into.
    NoIndex,
    /// The embedding provider failed or is unreachable: transient, retryable, never a completed job.
    Provider(String),
    /// The vectors were unusable (wrong dimension, non-finite, not normalised, model mismatch in the
    /// catalogue): permanent, because the same input will produce the same bad vectors.
    Embedding(String),
    /// The database refused the operation for a permission or configuration reason (RLS, a missing grant, a
    /// missing table, an invalid role). Retrying this produces the same refusal for ever, so it is its own
    /// category rather than a `Database` error.
    Authorisation(String),
    Database(DbError),
}

impl std::fmt::Display for IndexError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            IndexError::ScopeMismatch { claimed, actual } => {
                write!(f, "bundle belongs to {claimed}, which is not the caller's scope ({actual})")
            }
            IndexError::DigestMismatch { expected, actual } => {
                write!(f, "claim bundle digest {actual} does not match the recorded {expected}")
            }
            IndexError::Invalid(why) => write!(f, "invalid claim bundle: {why}"),
            IndexError::Provider(why) => write!(f, "embedding provider failed: {why}"),
            IndexError::Embedding(why) => write!(f, "embedding rejected: {why}"),
            IndexError::Authorisation(why) => write!(f, "refused by database permissions: {why}"),
            IndexError::NoIndex => write!(f, "no active index version for this scope"),
            IndexError::Database(err) => write!(f, "database: {err}"),
        }
    }
}

impl std::error::Error for IndexError {}

impl From<DbError> for IndexError {
    fn from(err: DbError) -> Self {
        IndexError::Database(err)
    }
}

/// SQLSTATE classes that mean "you may not do this", not "try again later".
///
/// 42501 insufficient_privilege (an RLS policy or a missing GRANT), 42P01 undefined_table, 3F000 invalid_schema,
/// 28000/28P01 invalid_authorization, 3D000 invalid_catalog (wrong database). None of these improve by retrying.
pub fn authorisation_sqlstate(code: &str) -> bool {
    matches!(code, "42501" | "42P01" | "3F000" | "28000" | "28P01" | "3D000")
        || code.starts_with("425")
}

fn classify_postgres(err: postgres::Error) -> IndexError {
    let code = err.code().map(|c| c.code().to_string()).unwrap_or_default();
    if authorisation_sqlstate(&code) {
        IndexError::Authorisation(format!("{code}: {err}"))
    } else {
        IndexError::Database(DbError::from(err))
    }
}

/// The canonical digest of a bundle, computed the same way `documents/claims.js` computes it: SHA-256 over the
/// canonical JSON of `{document, claims}` with sorted keys.
pub fn bundle_digest(bundle: &ClaimBundle) -> String {
    use sha2::{Digest, Sha256};
    let canonical = serde_json::json!({ "document": bundle.document, "claims": bundle.claims });
    // `serde_json::Value` sorts map keys (BTreeMap), which is the ordering the JavaScript canonicaliser uses.
    let text = serde_json::to_string(&canonical).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    format!("{:x}", hasher.finalize())
}

/// The node id for a claim. Deterministic and namespaced by tenant, as `rag_node_id_namespaced` requires.
pub fn node_id(tenant: TenantId, organisation: OrganisationId, claim: &ClaimRecord) -> String {
    let revision = claim.revision.as_deref().filter(|r| !r.is_empty()).unwrap_or("none");
    format!(
        "{tenant}:{organisation}:claim:{}:{revision}:{}:{}",
        claim.document_id, claim.page, claim.field
    )
}

/// Validate a bundle before touching the database. Every rule here is a refusal, never a repair.
fn validate(bundle: &ClaimBundle) -> Result<(), IndexError> {
    if bundle.claims.is_empty() && bundle.document.document_id.is_empty() {
        return Err(IndexError::Invalid("no document identity".into()));
    }
    for claim in &bundle.claims {
        if claim.document_id.trim().is_empty() {
            return Err(IndexError::Invalid("a claim has no document id".into()));
        }
        if claim.document_id != bundle.document.document_id {
            return Err(IndexError::Invalid(format!(
                "claim for document {} appears in a bundle for {}",
                claim.document_id, bundle.document.document_id
            )));
        }
        if claim.page < 1 {
            return Err(IndexError::Invalid(format!(
                "claim {}:{} has page {}, and a citation to page 0 is not a citation",
                claim.document_id, claim.field, claim.page
            )));
        }
        if claim.subject.trim().is_empty() || claim.field.trim().is_empty() {
            return Err(IndexError::Invalid(format!(
                "claim {}:{} has no subject or field to compare",
                claim.document_id, claim.field
            )));
        }
        if claim.value.trim().is_empty() {
            return Err(IndexError::Invalid(format!(
                "claim {}:{} has an empty value",
                claim.document_id, claim.field
            )));
        }
        if claim.effective_from.is_some() && claim.effective_to.is_some()
            && claim.effective_to.as_deref().unwrap() <= claim.effective_from.as_deref().unwrap()
        {
            return Err(IndexError::Invalid(format!(
                "claim {}:{} ends before it begins",
                claim.document_id, claim.field
            )));
        }
    }
    Ok(())
}

/// Write the bundle into the scope's active index version.
///
/// Runs as the restricted application role inside a scoped transaction, so row-level security applies to every
/// read and write. Nothing here elevates privilege.
pub fn index_bundle(
    database: &mut Database,
    scope: Scope,
    bundle: &ClaimBundle,
) -> Result<IndexReport, IndexError> {
    validate(bundle)?;

    if let Some(claimed) = &bundle.tenant_id {
        if claimed != &scope.tenant_id().to_string() {
            return Err(IndexError::ScopeMismatch { claimed: claimed.clone(), actual: scope.tenant_id().to_string() });
        }
    }
    let Some(organisation) = scope.organisation_id() else {
        return Err(IndexError::Invalid(
            "claim indexing requires an organisation scope: a claim belongs to somebody".into(),
        ));
    };
    if let Some(claimed) = &bundle.organisation_id {
        if claimed != &organisation.to_string() {
            return Err(IndexError::ScopeMismatch { claimed: claimed.clone(), actual: organisation.to_string() });
        }
    }

    if !bundle.content_sha256.is_empty() {
        let actual = bundle_digest(bundle);
        if actual != bundle.content_sha256 {
            return Err(IndexError::DigestMismatch { expected: bundle.content_sha256.clone(), actual });
        }
    }

    database.scoped(&scope, |tx| -> Result<IndexReport, IndexError> {
        let index_version: i64 = tx
            .query_opt(
                "SELECT index_version FROM rag.index_version
                  WHERE tenant_id = $1 AND state = 'active'
                    AND (organisation_id IS NULL OR organisation_id = $2)
                  ORDER BY organisation_id NULLS LAST LIMIT 1",
                &[&scope.tenant_id().as_uuid(), &organisation.as_uuid()],
            )
            .map_err(classify_postgres)?
            .map(|row| row.get(0))
            .ok_or(IndexError::NoIndex)?;

        let mut report = IndexReport { index_version, ..Default::default() };

        for claim in &bundle.claims {
            let id = node_id(scope.tenant_id(), organisation, claim);
            let label = format!("{} ({} {})", claim.field, claim.value, claim.page);
            let text = if claim.source_text.is_empty() {
                format!("{}: {}", claim.field, claim.value)
            } else {
                claim.source_text.clone()
            };
            let meta = serde_json::json!({
                "page": claim.page,
                "self_ref": claim.self_ref,
                "subject": claim.subject,
                "field": claim.field,
                "value": claim.value,
                "kind": claim.kind,
                "currency": claim.currency,
                "unit": claim.unit,
                "effective_from": claim.effective_from,
                "effective_to": claim.effective_to,
                "revision": claim.revision,
                "supersedes": claim.supersedes,
                "sha256": bundle.document.sha256,
                "extraction_method": claim.method,
                // Status and confidence describe how the value was obtained. They are deliberately NOT used as an
                // authority ranking by the conflict assessor: a confidence score is not authority.
                "claim_status": claim.status,
                "claim_reason": claim.reason,
                "claim_hash": claim.claim_hash,
            });

            // Idempotency: the row is keyed by claim identity, and rewritten only when its content changed. A
            // document that is reprocessed a hundred times converges on the same rows.
            let existing = tx
                .query_opt(
                    "SELECT coalesce(meta->>'claim_hash', ''), label, text, coalesce(source_rev, '')
                       FROM rag.node WHERE index_version = $1 AND node_id = $2",
                    &[&index_version, &id],
                )
                .map_err(classify_postgres)?;

            let revision = claim.revision.clone().unwrap_or_default();
            match existing {
                Some(row) => {
                    let old_hash: String = row.get(0);
                    let old_label: String = row.get(1);
                    let old_text: String = row.get(2);
                    let old_rev: String = row.get(3);
                    let new_hash = claim.claim_hash.clone().unwrap_or_default();
                    if old_hash == new_hash && old_label == label && old_text == text && old_rev == revision {
                        report.unchanged += 1;
                        continue;
                    }
                    tx.execute(
                        "UPDATE rag.node
                            SET label = $3, text = $4, source_rev = $5, meta = CAST($6 AS jsonb),
                                organisation_id = $7, trust = 'untrusted'
                          WHERE index_version = $1 AND node_id = $2",
                        &[&index_version, &id, &label, &text, &revision, &meta, &organisation.as_uuid()],
                    )
                    .map_err(classify_postgres)?;
                    report.updated += 1;
                }
                None => {
                    tx.execute(
                        "INSERT INTO rag.node (index_version, node_id, tenant_id, organisation_id, kind,
                                               source_table, source_id, source_rev, label, text, trust, meta)
                         VALUES ($1,$2,$3,$4,'extraction_field','documents',$5,$6,$7,$8,'untrusted',CAST($9 AS jsonb))",
                        &[
                            &index_version,
                            &id,
                            &scope.tenant_id().as_uuid(),
                            &organisation.as_uuid(),
                            &claim.document_id,
                            &revision,
                            &label,
                            &text,
                            &meta,
                        ],
                    )
                    .map_err(classify_postgres)?;
                    report.inserted += 1;
                }
            }
        }
        Ok(report)
    })
}

/// Count the indexed claims for a document — used by tests and by operators checking a reprocess.
pub fn indexed_claim_count(
    tx: &mut ScopedTransaction<'_>,
    index_version: i64,
    document_id: &str,
) -> Result<i64, IndexError> {
    let row = tx
        .query_one(
            "SELECT count(*) FROM rag.node
              WHERE index_version = $1 AND source_table = 'documents' AND source_id = $2",
            &[&index_version, &document_id],
        )
        .map_err(classify_postgres)?;
    Ok(row.get(0))
}

/// The claims a document has in the index, by field — a compact view for diagnostics and tests.
pub fn indexed_fields(
    tx: &mut ScopedTransaction<'_>,
    index_version: i64,
    document_id: &str,
) -> Result<BTreeMap<String, String>, IndexError> {
    let rows = tx
        .query(
            "SELECT coalesce(meta->>'field', ''), coalesce(meta->>'value', '')
               FROM rag.node
              WHERE index_version = $1 AND source_table = 'documents' AND source_id = $2
              ORDER BY 1",
            &[&index_version, &document_id],
        )
        .map_err(classify_postgres)?;
    Ok(rows.iter().map(|r| (r.get::<_, String>(0), r.get::<_, String>(1))).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claim(document: &str, page: i32, field: &str, value: &str) -> ClaimRecord {
        ClaimRecord {
            document_id: document.into(),
            revision: None,
            supersedes: None,
            page,
            self_ref: Some("#/texts/1".into()),
            subject: format!("invoice:{document}"),
            field: field.into(),
            kind: "money".into(),
            value: value.into(),
            currency: Some("USD".into()),
            unit: None,
            effective_from: None,
            effective_to: None,
            source_text: format!("{field}: {value}"),
            method: "heuristic-v1".into(),
            status: "extracted".into(),
            reason: None,
            claim_hash: Some("h".into()),
        }
    }

    fn bundle(claims: Vec<ClaimRecord>) -> ClaimBundle {
        ClaimBundle {
            bundle_version: 1,
            tenant_id: None,
            organisation_id: None,
            document: BundleDocument {
                document_id: "INV-1".into(),
                revision: None,
                supersedes: None,
                sha256: None,
                effective_from: None,
                effective_to: None,
                extraction_method: "heuristic-v1".into(),
            },
            claims,
            skipped: vec![],
            content_sha256: String::new(),
        }
    }

    #[test]
    fn node_identity_is_stable_and_page_specific() {
        let tenant = TenantId::parse("11111111-1111-1111-1111-111111111111").unwrap();
        let org = OrganisationId::parse("aaaaaaaa-0000-0000-0000-00000000000a").unwrap();
        let a = node_id(tenant, org, &claim("INV-1", 1, "total", "999"));
        let b = node_id(tenant, org, &claim("INV-1", 1, "total", "999"));
        let other_page = node_id(tenant, org, &claim("INV-1", 2, "total", "999"));
        assert_eq!(a, b, "the same claim always lands on the same row");
        assert_ne!(a, other_page, "a claim on another page is a different claim");
        assert!(a.starts_with("11111111-1111-1111-1111-111111111111:"));
        assert!(a.contains(":none:"), "an unstated revision is recorded as none, not invented");
    }

    #[test]
    fn a_claim_without_a_citable_page_is_refused() {
        let err = validate(&bundle(vec![claim("INV-1", 0, "total", "999")])).unwrap_err();
        assert!(matches!(err, IndexError::Invalid(_)), "{err:?}");
    }

    #[test]
    fn a_claim_about_another_document_is_refused() {
        let err = validate(&bundle(vec![claim("INV-2", 1, "total", "999")])).unwrap_err();
        assert!(format!("{err}").contains("appears in a bundle for"), "{err}");
    }

    #[test]
    fn an_empty_value_is_refused_rather_than_indexed() {
        let mut empty = claim("INV-1", 1, "total", "999");
        empty.value = "   ".into();
        let err = validate(&bundle(vec![empty])).unwrap_err();
        assert!(format!("{err}").contains("empty value"), "{err}");
    }

    #[test]
    fn an_inverted_validity_window_is_refused() {
        let mut bad = claim("INV-1", 1, "rate", "18.40");
        bad.effective_from = Some("2026-01-01".into());
        bad.effective_to = Some("2025-01-01".into());
        let err = validate(&bundle(vec![bad])).unwrap_err();
        assert!(format!("{err}").contains("ends before it begins"), "{err}");
    }

    #[test]
    fn the_digest_covers_claims_and_identity() {
        let a = bundle(vec![claim("INV-1", 1, "total", "999")]);
        let mut b = a.clone();
        assert_eq!(bundle_digest(&a), bundle_digest(&b));
        b.claims[0].value = "1000".into();
        assert_ne!(bundle_digest(&a), bundle_digest(&b), "a changed value changes the digest");
        let mut c = a.clone();
        c.document.document_id = "INV-2".into();
        assert_ne!(bundle_digest(&a), bundle_digest(&c), "a changed document changes the digest");
    }
}

// ============================================================================
// Embedding persistence, inside the same index version.
//
// The rule the schema already encodes — one embedding model per index version — is enforced by a trigger.
// This module is what makes it true from the application side: it registers the model, refuses to attach a
// second model to a version that already has one, and only ever fills in nodes that have no vector yet, so a
// retried job adds rows instead of duplicating them.
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct EmbedReport {
    pub model_id: String,
    pub embedded: usize,
    pub remaining: usize,
    pub dims: usize,
    pub batches: usize,
}

/// Register the provider's model in the catalogue, and refuse a contradictory re-registration.
///
/// `model_id` is a primary key, so re-registering the same model with a different dimension or provider means
/// the catalogue lies about what is in the index. That is a hard error, not an update.
pub fn register_embedding_model(
    tx: &mut ScopedTransaction<'_>,
    identity: &ModelIdentity,
) -> Result<(), IndexError> {
    let rows = tx
        .query(
            "INSERT INTO rag.embedding_model (model_id, revision, dims, provider, preprocessing, is_local)
             VALUES ($1, $2, $3, $4, $5::jsonb, true)
             ON CONFLICT (model_id) DO NOTHING
             RETURNING model_id",
            &[
                &identity.model_id,
                &identity.revision,
                &(identity.dims as i32),
                &identity.provider,
                &identity.preprocessing_value(),
            ],
        )
        .map_err(classify_postgres)?;
    if !rows.is_empty() {
        return Ok(());
    }
    let existing = tx
        .query(
            "SELECT dims, provider, revision FROM rag.embedding_model WHERE model_id = $1",
            &[&identity.model_id],
        )
        .map_err(classify_postgres)?;
    let Some(row) = existing.first() else {
        return Err(IndexError::Embedding(format!("model {} vanished during registration", identity.model_id)));
    };
    let dims: i32 = row.get(0);
    let provider: String = row.get(1);
    if dims as usize != identity.dims || provider != identity.provider {
        return Err(IndexError::Embedding(format!(
            "model {} is already registered as {provider}/{dims}-d but is now {} / {}-d: refusing to redefine a model in place",
            identity.model_id, identity.provider, identity.dims
        )));
    }
    Ok(())
}

/// Attach a model to an index version. A version that already declares a different model cannot be reused:
/// its vectors were produced by another model, and mixing them is the corruption this whole path prevents.
pub fn attach_embedding_model(
    tx: &mut ScopedTransaction<'_>,
    index_version: i64,
    identity: &ModelIdentity,
) -> Result<(), IndexError> {
    let rows = tx
        .query(
            "SELECT embedding_model_id, vector_count FROM rag.index_version WHERE index_version = $1",
            &[&index_version],
        )
        .map_err(classify_postgres)?;
    let Some(row) = rows.first() else {
        return Err(IndexError::Embedding(format!("index version {index_version} does not exist")));
    };
    let declared: Option<String> = row.get(0);
    match declared.as_deref() {
        Some(m) if m == identity.model_id => Ok(()),
        Some(m) => Err(IndexError::Embedding(format!(
            "index version {index_version} is bound to embedding model {m}; create a new index version for {}",
            identity.model_id
        ))),
        None => {
            tx.execute(
                "UPDATE rag.index_version SET embedding_model_id = $1 WHERE index_version = $2 AND embedding_model_id IS NULL",
                &[&identity.model_id, &index_version],
            )
            .map_err(classify_postgres)?;
            Ok(())
        }
    }
}

/// Embed every node in the version that does not yet have a vector for this model.
///
/// Idempotent by construction: the selection excludes nodes that already have a row for `model_id`, and the
/// insert upserts. A crashed or expired-lease run therefore resumes rather than duplicating.
pub fn embed_version_nodes(
    tx: &mut ScopedTransaction<'_>,
    index_version: i64,
    embedder: &dyn Embedder,
    identity: &ModelIdentity,
    batch: usize,
    max_nodes: usize,
) -> Result<EmbedReport, IndexError> {
    if embedder.model_id() != identity.model_id {
        return Err(IndexError::Embedding(format!(
            "embedder reports model {} but identity says {}",
            embedder.model_id(),
            identity.model_id
        )));
    }
    if embedder.dims() != identity.dims {
        return Err(IndexError::Embedding(format!(
            "embedder reports {} dimensions but identity says {}",
            embedder.dims(),
            identity.dims
        )));
    }
    register_embedding_model(tx, identity)?;
    attach_embedding_model(tx, index_version, identity)?;

    let mut report = EmbedReport { model_id: identity.model_id.clone(), dims: identity.dims, ..Default::default() };
    let batch = batch.clamp(1, 128);
    loop {
        let remaining_budget = max_nodes.saturating_sub(report.embedded);
        if remaining_budget == 0 {
            break;
        }
        let rows = tx
            .query(
                "SELECT n.node_id, n.text
                   FROM rag.node n
                  WHERE n.index_version = $1
                    AND length(btrim(n.text)) > 0
                    AND NOT EXISTS (
                        SELECT 1 FROM rag.embedding e
                         WHERE e.index_version = n.index_version
                           AND e.node_id = n.node_id
                           AND e.model_id = $2)
                  ORDER BY n.node_id
                  LIMIT $3",
                &[&index_version, &identity.model_id, &(batch.min(remaining_budget) as i64)],
            )
            .map_err(classify_postgres)?;
        if rows.is_empty() {
            break;
        }
        let ids: Vec<String> = rows.iter().map(|r| r.get(0)).collect();
        let texts: Vec<String> = rows.iter().map(|r| r.get(1)).collect();
        let refs: Vec<&str> = texts.iter().map(String::as_str).collect();
        let vectors = embedder.embed(&refs).map_err(|e| IndexError::Provider(e.to_string()))?;
        if vectors.len() != refs.len() {
            return Err(IndexError::Embedding(format!(
                "provider returned {} vectors for {} nodes",
                vectors.len(),
                refs.len()
            )));
        }
        identity.validate(&vectors).map_err(|e| IndexError::Embedding(e.to_string()))?;
        for (node_id, vector) in ids.iter().zip(vectors.iter()) {
            tx.execute(
                "INSERT INTO rag.embedding (index_version, node_id, model_id, dims, vector)
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (index_version, node_id, model_id)
                 DO UPDATE SET dims = EXCLUDED.dims, vector = EXCLUDED.vector",
                &[&index_version, node_id, &identity.model_id, &(identity.dims as i32), vector],
            )
            .map_err(classify_postgres)?;
        }
        report.embedded += ids.len();
        report.batches += 1;
    }
    tx.execute(
        "UPDATE rag.index_version
            SET vector_count = (SELECT count(*) FROM rag.embedding WHERE index_version = $1)
          WHERE index_version = $1",
        &[&index_version],
    )
    .map_err(classify_postgres)?;
    let left = tx
        .query(
            "SELECT count(*) FROM rag.node n
              WHERE n.index_version = $1 AND length(btrim(n.text)) > 0
                AND NOT EXISTS (SELECT 1 FROM rag.embedding e
                                 WHERE e.index_version = n.index_version AND e.node_id = n.node_id
                                   AND e.model_id = $2)",
            &[&index_version, &identity.model_id],
        )
        .map_err(classify_postgres)?;
    report.remaining = left.first().map(|r| r.get::<_, i64>(0) as usize).unwrap_or(0);
    Ok(report)
}

/// How many nodes in the version carry a vector from this model.
pub fn embedded_count(
    tx: &mut ScopedTransaction<'_>,
    index_version: i64,
    model_id: &str,
) -> Result<usize, IndexError> {
    let rows = tx
        .query(
            "SELECT count(*) FROM rag.embedding WHERE index_version = $1 AND model_id = $2",
            &[&index_version, &model_id],
        )
        .map_err(classify_postgres)?;
    Ok(rows.first().map(|r| r.get::<_, i64>(0) as usize).unwrap_or(0))
}
