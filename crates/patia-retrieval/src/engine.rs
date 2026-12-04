//! The retrieval engine: exact, lexical, vector and graph, fused, bounded, and scoped.
//!
//! Everything here runs inside one `Database::scoped` transaction opened with the caller's
//! `ExecutionContext`. That is not decoration: with `FORCE` row-level security, a query in this
//! transaction sees only the tenant and organisation the context authorised, so a bug that forgets a
//! `WHERE` clause reads *fewer* rows rather than another client's.
//!
//! Three boundaries are enforced by construction rather than by care:
//!
//!   * **Index version.** Every query pins `index_version` to the tenant's active version, so a retrieval
//!     cannot straddle two builds or read a candidate.
//!   * **Graph expansion.** A recursive walk over `rag.edge`, bounded by depth and by row limit, and the
//!     edges are themselves subject to RLS (migration 006 makes an edge readable only when its source
//!     node is). No count or error message reveals what was filtered out.
//!   * **Provenance.** Each item carries the typed source the row names, and the packet labels its trust.
//!     Retrieved text is `Untrusted`: data to be read, never an instruction to follow.

use patia_domain::{OrganisationId, TenantId};
use patia_persistence::scoped::{Scope, ScopedTransaction};
use patia_persistence::{Database, DbError};
use patia_runtime::policy::{Action, AccessRequest};

use crate::embed::{cosine, EmbedError, Embedder, NoEmbedder};
use crate::packet::{
    EvidenceItem, Integrity, Method, Outcome, Packet, Provenance, Request, RetrievalConfig, ScopeIds, Trust,
};
use crate::rank::{fuse, top, RankedList};

#[derive(Debug)]
pub enum RetrievalError {
    /// The context could not be resolved or authorised: the caller must not receive evidence.
    Denied(String),
    /// No active index version for this tenant: a real state, distinct from "no evidence".
    NoIndex,
    /// The database refused or failed.
    Database(String),
}

impl std::fmt::Display for RetrievalError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RetrievalError::Denied(m) => write!(f, "{m}"),
            RetrievalError::NoIndex => write!(f, "no active index version for this tenant"),
            RetrievalError::Database(m) => write!(f, "{m}"),
        }
    }
}

impl std::error::Error for RetrievalError {}

impl From<DbError> for RetrievalError {
    fn from(err: DbError) -> Self {
        RetrievalError::Database(err.to_string())
    }
}

/// A row as it comes back from the node table, before fusion.
pub struct NodeRow {
    pub node_id: String,
    pub kind: String,
    pub label: String,
    pub text: String,
    pub organisation_id: Option<String>,
    pub source_table: String,
    pub source_id: String,
    pub source_rev: Option<String>,
    pub trust: String,
    pub meta: serde_json::Value,
}

impl NodeRow {
    pub fn provenance(&self) -> Provenance {
        // The node names its source; the packet reports that, not a guess. A document chunk cites its
        // page (it is in `meta`), a database row cites table + key, a registry row cites the register.
        let page = self.meta.get("page").and_then(|v| v.as_i64()).map(|p| p as i32);
        match self.kind.as_str() {
            "chunk" | "extraction_field" if page.is_some() => Provenance::DocumentPage {
                document_id: self.source_id.clone(),
                page: page.unwrap_or(0),
                self_ref: self.meta.get("self_ref").and_then(|v| v.as_str()).map(|s| s.to_string()),
                sha256: self.meta.get("sha256").and_then(|v| v.as_str()).map(|s| s.to_string()),
            },
            "procedure" | "procedure_step" => Provenance::Procedure {
                skill_id: self.source_id.clone(),
                version: self.meta.get("version").and_then(|v| v.as_i64()).unwrap_or(0),
            },
            "registry_document" | "registry" => Provenance::Registry {
                registry_id: self.source_id.clone(),
                layer: self.meta.get("layer").and_then(|v| v.as_str()).map(|s| s.to_string()),
            },
            "outcome_exemplar" => Provenance::SignedOutcome {
                source_table: self.source_table.clone(),
                source_id: self.source_id.clone(),
                actor: self.meta.get("actor").and_then(|v| v.as_str()).unwrap_or("unknown").to_string(),
                authority: self.meta.get("authority").and_then(|v| v.as_str()).unwrap_or("unrecorded").to_string(),
            },
            _ => Provenance::DbRecord {
                table: self.source_table.clone(),
                primary_key: self.source_id.clone(),
                row_version: self.source_rev.clone(),
            },
        }
    }

    pub fn trust(&self) -> Trust {
        match self.trust.as_str() {
            "signed" => Trust::Signed,
            "untrusted" => Trust::Untrusted,
            _ => Trust::Internal,
        }
    }
}

/// Hydrate a node row. Public so citation resolution uses the same mapping — a second copy would drift and
/// the two would disagree about what a citation points at.
pub fn node_from_row(row: &postgres::Row) -> NodeRow {
    NodeRow {
        node_id: row.get(0),
        kind: row.get(1),
        label: row.get(2),
        text: row.get(3),
        organisation_id: row.get(4),
        source_table: row.get(5),
        source_id: row.get(6),
        source_rev: row.get(7),
        trust: row.get(8),
        meta: row.get(9),
    }
}

const NODE_COLUMNS: &str =
    "node_id, kind, label, text, organisation_id::text, source_table, source_id, source_rev, trust, meta";

/// The engine. Constructed per process; holds no state that could go stale between requests.
pub struct Engine<'a> {
    embedder: &'a dyn Embedder,
    config: RetrievalConfig,
    /// Evaluation mode: vector candidates only. Never the production default; it exists so configuration B
    /// (semantic-only) can be measured against the same harness as A and C.
    semantic_only: bool,
}

impl<'a> Engine<'a> {
    pub fn new(embedder: &'a dyn Embedder) -> Self {
        let mut config = RetrievalConfig::default();
        config.embedder = Some(embedder.model_id().to_string()).filter(|m| m != "none");
        Engine { embedder, config, semantic_only: false }
    }

    /// Measure configuration B: no exact, lexical or graph candidates. Evidence sufficiency, conflict
    /// detection, citation and security are unchanged — only the candidate source changes.
    pub fn semantic_only(mut self) -> Self {
        self.semantic_only = true;
        self
    }

    pub fn with_config(mut self, config: RetrievalConfig) -> Self {
        self.config = config;
        self.config.embedder = Some(self.embedder.model_id().to_string()).filter(|m| m != "none");
        self
    }

    pub fn config(&self) -> &RetrievalConfig {
        &self.config
    }

    /// Retrieve, and assemble the packet, inside one scoped transaction.
    /// The authorisation the database cannot do for us: this action, for this organisation. Shared by every
    /// public entry point, so no diagnostic surface can become a way around it.
    fn authorise(context: &ScopeIds) -> Result<(), RetrievalError> {
        // The memberships come from the identity resolution, not from the scope: passing
        // `&[context.organisation]` here would let a caller authorise itself.
        if !context.memberships.contains(&context.organisation) {
            return Err(RetrievalError::Denied(format!(
                "not a member of organisation {}",
                context.organisation
            )));
        }
        let execution = patia_runtime::ExecutionContext::new(
            context.tenant,
            context.organisation,
            context.actor,
            patia_runtime::PermissionSet::of([patia_runtime::Permission::RagRead]),
            context.configuration_version,
            &context.memberships,
        )
        .map_err(|e| RetrievalError::Denied(e.to_string()))?;
        patia_runtime::policy::authorise(
            &execution,
            &AccessRequest::for_organisation(Action::RagRead, context.organisation),
            &context.memberships,
        )
        .map_err(|e| RetrievalError::Denied(e.to_string()))?;
        Ok(())
    }

    /// Which lexical strategy answers this query, and how many candidates it produced.
    ///
    /// A diagnostic surface, not a retrieval path: it authorises exactly as `retrieve` does, runs in the same
    /// scoped transaction, and returns only a count and an enum — never evidence. It exists because the
    /// strategy is not part of the packet (widening the packet's provenance vocabulary is out of scope), so
    /// without this the fallback would be unobservable except through its effect on metrics.
    pub fn lexical_diagnosis(
        &self,
        database: &mut Database,
        context: &ScopeIds,
        query: &str,
    ) -> Result<(usize, LexicalStrategy), RetrievalError> {
        Self::authorise(context)?;
        let scope = Scope::organisation(context.tenant, context.organisation);
        database.scoped(&scope, |tx| {
            let Some(index_version) = active_version(tx, context.tenant, context.organisation)? else {
                return Err(RetrievalError::NoIndex);
            };
            let (list, strategy) = lexical_hits(tx, index_version, query, self.config.lexical_limit)?;
            Ok((list.items.len(), strategy))
        })
    }

    pub fn retrieve(&self, database: &mut Database, context: &ScopeIds, request: &Request) -> Result<Packet, RetrievalError> {
        Self::authorise(context)?;

        let scope = Scope::organisation(context.tenant, context.organisation);
        let mut unavailable: Vec<String> = Vec::new();
        let mut methods: Vec<Method> = Vec::new();

        let outcome = database.scoped(&scope, |tx| {
            let index_version = active_version(tx, context.tenant, context.organisation)?;
            let Some(index_version) = index_version else { return Err(RetrievalError::NoIndex) };

            let mut lists: Vec<RankedList> = Vec::new();

            // 1. exact: an id, a SKU, a document number. Weighed as a first-class method rather than a
            //    boost, so its rank participates in the fusion like any other.
            let declared_model: Option<String> = tx
                .query("SELECT embedding_model_id FROM rag.index_version WHERE index_version = $1", &[&index_version])
                .map_err(|e| RetrievalError::Database(e.to_string()))?
                .first()
                .and_then(|r| r.get::<_, Option<String>>(0));
            let semantic_only = self.semantic_only;
            let exact = if semantic_only {
                RankedList::new(Method::Exact)
            } else {
                exact_hits(tx, index_version, &request.query, self.config.exact_limit)?
            };
            if !exact.is_empty() {
                methods.push(Method::Exact);
                lists.push(exact);
            }

            // 2. lexical: PostgreSQL FTS over label + text. Strict AND first; a broader OR pass is appended
            //    only when the strict pass cannot support a ranking on its own (`MIN_STRICT_RESULTS`).
            let (lexical, lexical_strategy) = if semantic_only {
                (RankedList::new(Method::Lexical), LexicalStrategy::None)
            } else {
                lexical_hits(tx, index_version, &request.query, self.config.lexical_limit)?
            };
            if !lexical.is_empty() {
                methods.push(Method::Lexical);
                lists.push(lexical);
            }

            // 3. vector: only if a provider exists. Its absence is recorded, never silently ignored.
            // Only use vectors when the version actually declares this embedder's model. An unbound version
            // is lexical-only, and pretending otherwise would mix spaces or return "no evidence" for the
            // wrong reason.
            let vector_ready = declared_model.as_deref() == Some(self.embedder.model_id());
            match if vector_ready {
                vector_hits(tx, index_version, &request.query, self.embedder, self.config.vector_limit)
            } else {
                Err(EmbedError::Unavailable)
            } {
                Ok(list) => {
                    if !list.items.is_empty() {
                        methods.push(Method::Vector);
                        lists.push(list);
                    }
                }
                Err(EmbedError::Unavailable) => unavailable.push("vector: no embedding provider configured".into()),
                Err(EmbedError::Failed(why)) => unavailable.push(format!("vector: {why}")),
            }

            let fused = fuse(&lists, self.config.rrf_k);
            let best = fused.first().map(|f| f.score).unwrap_or(0.0);

            // 4. graph expansion from the seeds, bounded by depth and rows. Its results join the fusion as
            //    one more ranked list, so a neighbour never outranks a direct hit.
            let seeds: Vec<String> = if self.semantic_only { Vec::new() } else { top(fused.clone(), 3).into_iter().map(|f| f.node_id).collect() };
            if !seeds.is_empty() && self.config.max_depth > 0 {
                let mut graph = graph_expand(tx, index_version, &seeds, self.config.max_depth, self.config.graph_limit)?;
                // Deduplicate before fusion: evidence a direct pass already returned is not *graph* evidence.
                // Left in, it is scored twice and can outrank the direct hit it was reached from — reachable
                // whenever the walk cycles back to a seed, which is exactly what a two-way edge does.
                let direct: Vec<&str> = fused.iter().map(|f| f.node_id.as_str()).collect();
                graph.items.retain(|(node_id, _)| !direct.contains(&node_id.as_str()));
                if !graph.items.is_empty() {
                    methods.push(Method::Graph);
                    let mut all = lists.clone();
                    all.push(graph);
                    let re_fused = fuse(&all, self.config.rrf_k);
                    return Ok((index_version, re_fused, best, methods, unavailable, lexical_strategy));
                }
            }

            Ok((index_version, fused, best, methods, unavailable, lexical_strategy))
        })?;

        let (index_version, fused, best_score, methods, unavailable, _lexical_strategy) = outcome;

        // Hydrate the selected rows, in the same transaction, so a row cannot change between ranking and
        // citation. This is also where organisation ownership is re-read: the boundary is enforced by the
        // policy, and the packet records what it saw.
        let limit = 12usize;
        let selected = top(fused, limit);
        let hydrated = database.scoped(&scope, |tx| -> Result<Vec<EvidenceItem>, RetrievalError> {
            let mut items: Vec<EvidenceItem> = Vec::new();
            for fused_item in &selected {
                let rows = tx
                    .query(
                        &format!("SELECT {NODE_COLUMNS} FROM rag.node WHERE index_version = $1 AND node_id = $2"),
                        &[&index_version, &fused_item.node_id],
                    )
                    .map_err(|e| RetrievalError::Database(e.to_string()))?;
                let Some(row) = rows.first() else { continue }; // filtered or gone: never an error that leaks it
                let node = node_from_row(row);
                items.push(EvidenceItem {
                    node_id: node.node_id.clone(),
                    kind: node.kind.clone(),
                    label: node.label.clone(),
                    text: node.text.clone(),
                    provenance: node.provenance(),
                    trust: node.trust(),
                    organisation_id: node.organisation_id.clone(),
                    score: fused_item.score,
                    hits: fused_item.hits.clone(),
                    distance: if fused_item.hits.iter().any(|h| h.method == Method::Graph) { 1 } else { 0 },
                    conflicts_with: vec![],
                    claim: Some(claim_for(&node)),
                });
            }
            Ok(items)
        })?;

        let mut items = hydrated;
        let assessment = assess_conflicts(&mut items);

        // Sufficiency is decided from what the items actually matched, not from their rank. The matching is done
        // by the database, with the same `@@` operator the retrieval used, so "matched" means one thing only.
        let (matched_terms, present_terms) = if items.is_empty() {
            (Vec::new(), Vec::new())
        } else {
            database.scoped(&scope, |tx| -> Result<(Vec<Vec<String>>, Vec<String>), RetrievalError> {
                let matched = matched_terms_per_item(tx, index_version, &items, &request.query)?;
                let present = present_terms(tx, index_version, &request.query)?;
                Ok((matched, present))
            })?
        };
        let (coverage, sufficiency) = crate::sufficiency::evaluate(&request.query, &matched_terms, &present_terms);

        let outcome = if items.is_empty() {
            Outcome::NoEvidence
        } else if assessment.has_conflict() {
            // A conflict outranks sufficiency: two records disagreeing is a fact the caller must see even when
            // the query is otherwise answerable, and picking one silently is how a stale figure becomes the
            // answer.
            Outcome::ConflictingEvidence {
                items: items.len(),
                coverage,
                sufficiency,
                conflicts: assessment.conflicts.clone(),
                distinctions: assessment.distinctions.clone(),
                ambiguities: assessment.ambiguities.clone(),
            }
        } else if !sufficiency.is_answerable() || best_score < self.config.min_score {
            let missing = coverage.missing.clone();
            Outcome::InsufficientEvidence { items: items.len(), coverage, sufficiency, missing }
        } else {
            Outcome::Evidence { items: items.len(), coverage, sufficiency }
        };

        let mut config = self.config.clone();
        config.methods = methods;
        config.embedder = Some(self.embedder.model_id().to_string()).filter(|m| m != "none");

        Ok(Packet {
            packet_version: 1,
            packet_id: String::new(),
            tenant_id: context.tenant.to_string(),
            organisation_id: context.organisation.to_string(),
            actor_id: context.actor.to_string(),
            request_id: context.request.to_string(),
            index_version,
            configuration_version: context.configuration_version,
            config_digest: config.digest(),
            config,
            query: request.query.clone(),
            items,
            outcome,
            unavailable,
            integrity: Integrity { algorithm: String::new(), hash: String::new(), signature: "NOT_VERIFIED".into() },
        }
        .seal())
    }
}

/// The tenant's active index version, preferring one owned by the caller's organisation.
/// Public so an evaluation or indexing tool can resolve the same version the engine would read, rather than
/// re-implementing the rule (which is how a tool ends up measuring a different index than the service uses).
pub fn active_version_for(
    database: &mut Database,
    tenant: TenantId,
    organisation: OrganisationId,
) -> Result<Option<i64>, RetrievalError> {
    database
        .scoped(&Scope::organisation(tenant, organisation), |tx| active_version(tx, tenant, organisation))
        .map_err(|e: RetrievalError| e)
}

fn active_version(tx: &mut ScopedTransaction<'_>, tenant: TenantId, organisation: OrganisationId) -> Result<Option<i64>, RetrievalError> {
    let row = tx
        .query_opt(
            "SELECT index_version FROM rag.index_version
              WHERE tenant_id = $1 AND state = 'active'
                AND (organisation_id IS NULL OR organisation_id = $2)
              ORDER BY organisation_id NULLS LAST
              LIMIT 1",
            &[&tenant.as_uuid(), &organisation.as_uuid()],
        )
        .map_err(|e| RetrievalError::Database(e.to_string()))?;
    Ok(row.map(|r| r.get::<_, i64>(0)))
}

fn exact_hits(tx: &mut ScopedTransaction<'_>, version: i64, query: &str, limit: usize) -> Result<RankedList, RetrievalError> {
    // An identifier match is the strongest evidence there is: a document number, a SKU, a node id.
    // Reported rank 1..n so fusion treats it as one method among several.
    let rows = tx
        .query(
            &format!(
                "SELECT {NODE_COLUMNS} FROM rag.node
                  WHERE index_version = $1 AND (node_id = $2 OR source_id = $2 OR lower(label) = lower($2))
                  ORDER BY node_id LIMIT $3"
            ),
            &[&version, &query, &(limit as i64)],
        )
        .map_err(|e| RetrievalError::Database(e.to_string()))?;
    let mut list = RankedList::new(Method::Exact);
    for (index, row) in rows.iter().enumerate() {
        list.items.push((row.get::<_, String>(0), 1.0 - index as f64 * 0.01));
    }
    Ok(list)
}

/// Which lexical query produced the evidence.
///
/// Recorded so a caller can tell "the words matched" from "only a broadened query matched". It is deliberately
/// **not** a new `Method`: `Method` is part of the packet's provenance vocabulary, and widening it would change
/// what every stored packet means (out of scope for this correction).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LexicalStrategy {
    /// The strict AND query answered; no broadening was needed.
    Strict,
    /// The strict query was insufficient, and a broader OR query was appended.
    FallbackOr,
    /// Nothing matched, even after the fallback.
    None,
}

impl LexicalStrategy {
    pub fn as_str(&self) -> &'static str {
        match self {
            LexicalStrategy::Strict => "strict",
            LexicalStrategy::FallbackOr => "fallback-or",
            LexicalStrategy::None => "none",
        }
    }
}

/// How many strict matches make a broader pass unnecessary.
///
/// Two, because two is the smallest set that can be *ranked*: with one hit there is no ordering to produce, no
/// alternative to show, and no way to satisfy a joint question. This is a count, not a score threshold — a
/// score floor here would be an unmeasured weight, and the architecture forbids introducing one without
/// measurement. Above two, the strict set already has its own evidence and adding OR noise could only
/// displace it.
const MIN_STRICT_RESULTS: usize = 2;

/// One lexical query: the same SQL shape for both passes, only the tsquery parameter differs.
///
/// `websearch_to_tsquery` never errors on user text (it ignores what it cannot parse), which is why it is used
/// rather than `to_tsquery`: a query string typed by a person must not become a syntax error.
fn lexical_query(tx: &mut ScopedTransaction<'_>, version: i64, tsquery: &str, limit: usize) -> Result<Vec<(String, f64)>, RetrievalError> {
    let rows = tx
        .query(
            &format!(
                "SELECT {NODE_COLUMNS}, ts_rank(search, websearch_to_tsquery('simple', $2)) AS rank
                   FROM rag.node
                  WHERE index_version = $1 AND search @@ websearch_to_tsquery('simple', $2)
                    -- A superseded revision is not current evidence. Strict AND rarely reached one (its wording
                    -- shares little with a current question), but a broadened query does: the 2024 price list
                    -- matches the word price as readily as the 2026 one. This is a selection rule, not conflict
                    -- detection: the current revision of the same record is still served.
                    AND coalesce(meta->>'superseded', 'false') <> 'true'
                  ORDER BY rank DESC, node_id ASC
                  LIMIT $3"
            ),
            &[&version, &tsquery, &(limit as i64)],
        )
        .map_err(|e| RetrievalError::Database(e.to_string()))?;
    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        items.push((row.get::<_, String>(0), row.get::<_, f32>(10) as f64));
    }
    Ok(items)
}

/// Lexical evidence: strict AND first, then — only if the strict pass was insufficient — a broader OR pass.
///
/// Ordering rule that makes the fallback safe: strict matches keep ranks 1..n, and fallback-only matches are
/// **appended** after them. A broadened match can therefore never outrank evidence that matched every word.
/// Both passes are ordered by `rank DESC, node_id ASC`, so the result is deterministic; duplicates are removed
/// before the list reaches fusion, so a node found by both passes is counted once, at its strict position.
fn lexical_hits(
    tx: &mut ScopedTransaction<'_>,
    version: i64,
    query: &str,
    limit: usize,
) -> Result<(RankedList, LexicalStrategy), RetrievalError> {
    let strict = lexical_query(tx, version, query, limit)?;

    // The strict pass already has enough evidence to rank: do not broaden, and do not dilute precision.
    if strict.len() >= MIN_STRICT_RESULTS {
        let mut list = RankedList::new(Method::Lexical);
        list.items = strict.into_iter().take(limit).collect();
        return Ok((list, LexicalStrategy::Strict));
    }

    let Some(expression) = crate::query::or_expression(query) else {
        let strategy = if strict.is_empty() { LexicalStrategy::None } else { LexicalStrategy::Strict };
        let mut list = RankedList::new(Method::Lexical);
        list.items = strict;
        return Ok((list, strategy));
    };

    let broad = lexical_query(tx, version, &expression, limit)?;

    let mut merged: Vec<(String, f64)> = Vec::with_capacity(strict.len() + broad.len());
    let mut seen: Vec<String> = Vec::with_capacity(strict.len() + broad.len());
    for (node_id, score) in strict.into_iter().chain(broad.into_iter()) {
        if seen.contains(&node_id) {
            continue;
        }
        seen.push(node_id.clone());
        merged.push((node_id, score));
    }
    merged.truncate(limit);

    let strategy = if merged.is_empty() { LexicalStrategy::None } else { LexicalStrategy::FallbackOr };
    let mut list = RankedList::new(Method::Lexical);
    list.items = merged;
    Ok((list, strategy))
}

/// Which of the query's terms each returned item matched, straight from PostgreSQL.
///
/// One round trip for the whole packet: the query terms are unnested against the node ids already selected, and
/// the `@@` operator does the matching. Nothing is inferred from the item's text in Rust — a second
/// implementation of "does this match" would be a second answer to the same question.
fn matched_terms_per_item(
    tx: &mut ScopedTransaction<'_>,
    version: i64,
    items: &[EvidenceItem],
    query_text: &str,
) -> Result<Vec<Vec<String>>, RetrievalError> {
    let terms = crate::query::content_terms(query_text);
    if terms.is_empty() {
        return Ok(vec![Vec::new(); items.len()]);
    }
    let node_ids: Vec<String> = items.iter().map(|i| i.node_id.clone()).collect();
    let rows = tx
        .query(
            "SELECT n.node_id, t.term
               FROM rag.node n
               CROSS JOIN unnest($3::text[]) AS t(term)
              WHERE n.index_version = $1
                AND n.node_id = ANY($2::text[])
                AND n.search @@ websearch_to_tsquery('simple', t.term)",
            &[&version, &node_ids, &terms],
        )
        .map_err(|e| RetrievalError::Database(e.to_string()))?;

    let mut per_item: Vec<Vec<String>> = vec![Vec::new(); items.len()];
    for row in &rows {
        let node_id: String = row.get(0);
        let term: String = row.get(1);
        if let Some(index) = items.iter().position(|i| i.node_id == node_id) {
            per_item[index].push(term);
        }
    }
    Ok(per_item)
}

/// Which of the query's terms occur anywhere in the caller's scope at all.
///
/// A presence test, not a frequency cutoff: `EXISTS`, so no threshold can be tuned. It answers "could this
/// scope have heard of this word", which is what decides whether a term may be *required* for sufficiency.
///
/// The query runs inside the caller's scoped transaction, so the answer is the answer for the caller's
/// organisation only. A word that exists solely in another organisation's evidence is indistinguishable from a
/// word that exists nowhere — which is what stops this from becoming an existence oracle.
fn present_terms(tx: &mut ScopedTransaction<'_>, version: i64, query_text: &str) -> Result<Vec<String>, RetrievalError> {
    let terms = crate::query::content_terms(query_text);
    if terms.is_empty() {
        return Ok(Vec::new());
    }
    let rows = tx
        .query(
            "SELECT t.term
               FROM unnest($2::text[]) AS t(term)
              WHERE EXISTS (
                    SELECT 1 FROM rag.node n
                     WHERE n.index_version = $1
                       AND n.search @@ websearch_to_tsquery('simple', t.term))",
            &[&version, &terms],
        )
        .map_err(|e| RetrievalError::Database(e.to_string()))?;
    Ok(rows.iter().map(|row| row.get::<_, String>(0)).collect())
}

fn vector_hits(
    tx: &mut ScopedTransaction<'_>,
    version: i64,
    query: &str,
    embedder: &dyn Embedder,
    limit: usize,
) -> Result<RankedList, EmbedError> {
    let query_vector = embedder.embed(&[query])?.into_iter().next().ok_or(EmbedError::Unavailable)?;
    let rows = tx
        .query(
            // Scoped to *this* model: an index version is bound to one embedding model, and a vector from
            // another model is not comparable even when the dimensions happen to match.
            // The join is the isolation: `rag.node` is organisation-scoped, so a vector that belongs to
            // another organisation's node simply does not appear here. Reading `rag.embedding` alone was a
            // measured leak (one forbidden node id in the adversarial group) because the embedding policy
            // only knew about the version, and a version is shared across organisations.
            "SELECT e.node_id, e.vector FROM rag.embedding e
               JOIN rag.node n ON n.index_version = e.index_version AND n.node_id = e.node_id
              WHERE e.index_version = $1 AND e.model_id = $2
                -- Superseded evidence is excluded for the same reason lexical excludes it: an old revision is
                -- not current evidence. Without this the vector list reintroduced superseded rows (measured:
                -- one forbidden node in the adversarial group), which lexical had already stopped doing.
                AND coalesce(n.meta->>'superseded', 'false') <> 'true'",
            &[&version, &embedder.model_id()],
        )
        .map_err(|e| EmbedError::Failed(e.to_string()))?;

    // A similarity floor: any embedding produces small positive cosines for unrelated text, and those
    // must not become evidence. 0.15 is a starting value, recorded in the configuration and therefore
    // visible in every packet; it is a parameter to calibrate, not a truth.
    const VECTOR_FLOOR: f64 = 0.15;
    // No ANN index is available (REAL[], not pgvector), so this is a full scan of the version's vectors:
    // correct, and O(N) per query. Recorded as a limitation rather than hidden behind an arbitrary LIMIT.
    let mut scored: Vec<(String, f64)> = Vec::new();
    for row in &rows {
        let node_id: String = row.get(0);
        let vector: Vec<f32> = row.get(1);
        let similarity = cosine(&query_vector, &vector);
        if similarity >= VECTOR_FLOOR {
            scored.push((node_id, similarity));
        }
    }
    scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal).then_with(|| a.0.cmp(&b.0)));
    let mut list = RankedList::new(Method::Vector);
    list.items = scored.into_iter().take(limit).collect();
    Ok(list)
}

fn graph_expand(
    tx: &mut ScopedTransaction<'_>,
    version: i64,
    seeds: &[String],
    max_depth: u32,
    limit: usize,
) -> Result<RankedList, RetrievalError> {
    // One recursive query, depth-bounded and row-limited. The edges are subject to the organisation policy,
    // so a hop into another organisation's evidence simply does not return a row — and the query cannot
    // report how many were filtered.
    //
    // `depth > 0` drops the seeds themselves. Without it the walk returns each seed at depth 0, so a node that
    // is both a direct hit and a seed is scored twice by the fusion and can outrank the direct hit it came
    // from — the opposite of what this list is for. It also makes `Method::Graph` mean what its name says:
    // evidence reached *through* an edge, not evidence already found.
    let rows = tx
        .query(
            "WITH RECURSIVE walk(node_id, depth) AS (
                 SELECT unnest($2::text[]), 0
                 UNION
                 SELECT e.to_node, w.depth + 1
                   FROM rag.edge e JOIN walk w ON e.from_node = w.node_id
                  WHERE e.index_version = $1 AND w.depth < $3
             )
             SELECT node_id, min(depth) AS depth FROM walk WHERE depth > 0 GROUP BY node_id
             ORDER BY depth ASC, node_id ASC LIMIT $4",
            &[&version, &seeds.to_vec(), &(max_depth as i32), &(limit as i64)],
        )
        .map_err(|e| RetrievalError::Database(e.to_string()))?;
    let mut list = RankedList::new(Method::Graph);
    for row in &rows {
        let depth: i32 = row.get(1);
        // Distance decays the contribution: a neighbour is evidence about the seed, not equal evidence.
        list.items.push((row.get::<_, String>(0), 1.0 / (1.0 + f64::from(depth))));
    }
    Ok(list)
}

/// Attach each item's claim (when the index recorded one) and compare every pair.
///
/// The previous rule compared `DbRecord` provenance only, so document evidence was never compared at all. The
/// assessment now covers `DocumentPage` as well, and distinguishes a contradiction from a legitimate historical
/// change, a duplicate copy, or metadata too ambiguous to decide. The items keep **both** sides: this function
/// marks and reports, it never removes or re-ranks.
fn assess_conflicts(items: &mut [EvidenceItem]) -> crate::conflict::Assessment {
    let claims: Vec<crate::conflict::Claim> = items.iter().filter_map(|i| i.claim.clone()).collect();
    let assessment = crate::conflict::assess(&claims);
    for item in items.iter_mut() {
        item.conflicts_with = assessment
            .conflicts
            .iter()
            .filter(|f| f.left == item.node_id || f.right == item.node_id)
            .map(|f| {
                if f.left == item.node_id {
                    f.right.clone()
                } else {
                    f.left.clone()
                }
            })
            .collect();
    }
    assessment
}

/// Build an item's claim from the node it came from.
///
/// Only explicit fields are read. A node with no `meta.subject`/`meta.field`/`meta.value` produces a claim with
/// those as `None`, which the comparison refuses to compare against anything — silence rather than an invented
/// relationship. `meta` is the interim carrier for revision and validity metadata because no typed column exists
/// yet; `migrations/pg/proposed/008_document_revisions.sql` records the invariants JSON cannot enforce.
fn claim_for(node: &NodeRow) -> crate::conflict::Claim {
    let text = |key: &str| node.meta.get(key).and_then(|v| v.as_str()).map(|s| s.to_string());
    let provenance = node.provenance();
    let (key, from_document, revision) = match &provenance {
        Provenance::DocumentPage { document_id, .. } => (
            format!("doc:{document_id}"),
            true,
            // A document's revision is stated in the node, not inferred from its filename or its text.
            node.source_rev.clone().or_else(|| text("revision")),
        ),
        Provenance::DbRecord { table, primary_key, row_version } => (
            format!("row:{table}:{primary_key}"),
            false,
            row_version.clone(),
        ),
        other => (other.key(), false, None),
    };
    let page = node.meta.get("page").and_then(|v| v.as_i64()).map(|p| p as i32);
    crate::conflict::Claim {
        node_id: node.node_id.clone(),
        key,
        from_document,
        revision,
        sha256: text("sha256"),
        supersedes: text("supersedes"),
        page,
        organisation: node.organisation_id.clone(),
        trust: node.trust(),
        subject: text("subject"),
        field: text("field"),
        value: text("value"),
        valid_from: text("effective_from"),
        valid_to: text("effective_to"),
    }
}

/// The default engine: lexical and exact only, and it says so in every packet.
pub fn default_engine() -> Engine<'static> {
    Engine::new(&NoEmbedder)
}
