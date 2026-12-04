//! Audit: what happened, who did it, and a chain that makes quiet edits detectable.
//!
//! The ledger already has a content hash chain over postings (wave 3a). This is the same
//! idea one level up: configuration changes, permission changes and administrative actions
//! are not postings, but they change what the system will do next, so they get the same
//! treatment — append-only rows, each carrying the previous row's hash.
//!
//! It is a hash chain, not a signature. It makes a silent edit detectable; it does not prove
//! who made it against a forged key, because there is no key infrastructure yet (Debug_1
//! §12 says the same about the approvals register).

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use patia_domain::{OrganisationId, RequestId, TenantId, UserId};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditEvent {
    pub event_id: String,
    pub tenant_id: TenantId,
    pub organisation_id: Option<OrganisationId>,
    pub actor_id: Option<UserId>,
    pub request_id: Option<RequestId>,
    /// What kind of thing happened: `config.activated`, `permission.granted`, …
    pub action: String,
    /// What it happened to: a config version, a user, an invoice.
    pub subject: String,
    pub payload: serde_json::Value,
    pub previous_hash: String,
    pub hash: String,
    pub recorded_at: String,
}

/// Canonical, order-independent serialisation for hashing. Public because the evidence packet needs
/// the same property: a hash over a map with unstable key order is not a hash (Debug_1 N1). — the same reason the document
/// hash needed one (Debug_1 N1): a hash over a map with unstable key order is not a hash.
pub fn canonical_json(value: &serde_json::Value) -> String {
    canonical(value)
}

fn canonical(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::Null => "null".into(),
        serde_json::Value::Bool(b) => b.to_string(),
        serde_json::Value::Number(n) => n.to_string(),
        serde_json::Value::String(s) => serde_json::to_string(s).unwrap_or_default(),
        serde_json::Value::Array(items) => format!("[{}]", items.iter().map(canonical).collect::<Vec<_>>().join(",")),
        serde_json::Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let body = keys.iter().map(|k| format!("{}:{}", serde_json::to_string(k).unwrap_or_default(), canonical(&map[*k]))).collect::<Vec<_>>().join(",");
            format!("{{{body}}}")
        }
    }
}

/// The hash of one event: previous hash + identity + action + canonical payload.
pub fn event_hash(previous_hash: &str, tenant: &TenantId, action: &str, subject: &str, payload: &serde_json::Value) -> String {
    let mut hasher = Sha256::new();
    hasher.update(previous_hash.as_bytes());
    hasher.update(b"|");
    hasher.update(tenant.as_uuid().as_bytes());
    hasher.update(b"|");
    hasher.update(action.as_bytes());
    hasher.update(b"|");
    hasher.update(subject.as_bytes());
    hasher.update(b"|");
    hasher.update(canonical(payload).as_bytes());
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_hash_covers_the_payload() {
        let tenant = TenantId::new();
        let a = event_hash("GENESIS", &tenant, "config.activated", "v1", &json!({ "currency": "USD" }));
        let b = event_hash("GENESIS", &tenant, "config.activated", "v1", &json!({ "currency": "EUR" }));
        assert_ne!(a, b, "a changed payload must change the hash");
    }

    #[test]
    fn key_order_does_not_change_the_hash() {
        let tenant = TenantId::new();
        let a = event_hash("p", &tenant, "x", "s", &json!({ "a": 1, "b": 2 }));
        let b = event_hash("p", &tenant, "x", "s", &json!({ "b": 2, "a": 1 }));
        assert_eq!(a, b, "canonical serialisation must be order-independent");
    }

    #[test]
    fn nested_payloads_are_included() {
        let tenant = TenantId::new();
        let a = event_hash("p", &tenant, "x", "s", &json!({ "nested": { "v": 1 } }));
        let b = event_hash("p", &tenant, "x", "s", &json!({ "nested": { "v": 2 } }));
        assert_ne!(a, b, "the N1 lesson: nested content must be part of the hash");
    }

    #[test]
    fn the_previous_hash_links_the_chain() {
        let tenant = TenantId::new();
        let a = event_hash("GENESIS", &tenant, "x", "s", &json!({}));
        let b = event_hash(&a, &tenant, "y", "s", &json!({}));
        let c = event_hash("GENESIS", &tenant, "y", "s", &json!({}));
        assert_ne!(b, c, "the same event under a different predecessor must differ");
    }
}

// ============================================================================
// The writer — extending this crate from "a hash function" to "the one way an audit event is
// recorded".
//
// The audit boundary matters: events are emitted by the *application*, not fabricated inside a
// database function, because the chain is computed over a canonical payload that the runtime owns.
// A `rag.promote()` in SQL therefore mutates state only; the service records the event (see
// `documents/M12_AUDIT.md` §3.4 and the comment in `005_rag_joint_index.sql`).
//
// Signature status is explicit. `core.approvals.signature` is currently the literal string
// `{"value":"UNSIGNED","note":"security engine stub"}`, and nothing verifies it, so an audit event
// must not imply cryptographic authorship. `SIGNATURE_STATUS` says so in the row itself.
// ============================================================================

/// How much authorship the event actually proves. Stored per event so a reader never has to guess
/// from the presence of a hash.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignatureStatus {
    /// No signature exists (today's state for every event).
    NotVerified,
    /// A signature exists and was verified against a known key.
    Verified,
    /// A signature exists and failed verification — an alert condition, kept distinct from "absent".
    Failed,
}

impl SignatureStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            SignatureStatus::NotVerified => "NOT_VERIFIED",
            SignatureStatus::Verified => "VERIFIED",
            SignatureStatus::Failed => "FAILED",
        }
    }

    pub fn as_i16(&self) -> i16 {
        // The column is an integer so the vocabulary is enforced by a CHECK constraint in SQL,
        // rather than by three magic strings spread across two languages.
        match self {
            SignatureStatus::NotVerified => 0,
            SignatureStatus::Verified => 1,
            SignatureStatus::Failed => 2,
        }
    }
}

/// Everything an audit event must carry, assembled by the caller that knows them.
#[derive(Debug, Clone)]
pub struct AuditRecord {
    pub tenant_id: TenantId,
    pub organisation_id: Option<OrganisationId>,
    pub actor_id: Option<UserId>,
    pub request_id: Option<RequestId>,
    pub action: String,
    pub subject: String,
    pub payload: serde_json::Value,
    /// How authority was established, e.g. `session+scope:admin` or `system:outbox-worker`.
    /// Recorded as data because "who allowed this" is not recoverable from an actor name.
    pub authority: String,
    pub signature_status: SignatureStatus,
}

impl AuditRecord {
    pub fn new(tenant: TenantId, action: &str, subject: &str) -> Self {
        AuditRecord {
            tenant_id: tenant,
            organisation_id: None,
            actor_id: None,
            request_id: None,
            action: action.to_string(),
            subject: subject.to_string(),
            payload: serde_json::json!({}),
            authority: "unspecified".to_string(),
            signature_status: SignatureStatus::NotVerified,
        }
    }

    pub fn actor(mut self, actor: UserId, authority: &str) -> Self {
        self.actor_id = Some(actor);
        self.authority = authority.to_string();
        self
    }

    pub fn organisation(mut self, organisation: OrganisationId) -> Self {
        self.organisation_id = Some(organisation);
        self
    }

    pub fn correlation(mut self, request: RequestId) -> Self {
        self.request_id = Some(request);
        self
    }

    pub fn payload(mut self, payload: serde_json::Value) -> Self {
        self.payload = payload;
        self
    }
}

/// The hash of the last event for a tenant, or `GENESIS`.
///
/// Read inside the *same transaction* as the insert: two concurrent writers that each read the tail
/// outside a transaction would extend the same predecessor and fork the chain. The caller owns the
/// transaction (patia_persistence::ScopedTransaction) precisely so this can be true.
pub fn last_hash(tx: &mut postgres::Transaction<'_>, tenant: &TenantId) -> Result<String, String> {
    let row = tx
        .query_opt(
            "SELECT hash FROM platform.audit_event WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 1",
            &[&tenant.as_uuid()],
        )
        .map_err(|e| format!("cannot read the audit tail: {e}"))?;
    Ok(row.map(|r| r.get::<_, String>(0)).unwrap_or_else(|| "GENESIS".to_string()))
}

/// Append one event to the chain and return it.
///
/// Requires the caller to be inside a tenant-scoped transaction: with `FORCE` row-level security the
/// insert is refused for another tenant, which is the intended second line of defence behind the
/// caller's own decision.
pub fn record(
    tx: &mut postgres::Transaction<'_>,
    record: &AuditRecord,
) -> Result<AuditEvent, String> {
    let previous_hash = last_hash(tx, &record.tenant_id)?;
    let payload = serde_json::json!({
        "action": record.action,
        "actor": record.actor_id.map(|a| a.to_string()),
        "authority": record.authority,
        "signature": record.signature_status.as_str(),
        "detail": record.payload,
    });
    let hash = event_hash(&previous_hash, &record.tenant_id, &record.action, &record.subject, &payload);
    let event_id = uuid::Uuid::new_v4();

    tx.execute(
        "INSERT INTO platform.audit_event
           (event_id, tenant_id, organisation_id, actor_id, request_id, action, subject, payload,
            previous_hash, hash, signature_status, authority)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12)",
        &[
            &event_id,
            &record.tenant_id.as_uuid(),
            &record.organisation_id.map(|o| o.as_uuid()),
            &record.actor_id.map(|a| a.as_uuid()),
            &record.request_id.map(|r| r.as_uuid()),
            &record.action,
            &record.subject,
            &payload,
            &previous_hash,
            &hash,
            &record.signature_status.as_i16(),
            &record.authority,
        ],
    )
    .map_err(|e| format!("cannot append the audit event: {e}"))?;

    Ok(AuditEvent {
        event_id: event_id.to_string(),
        tenant_id: record.tenant_id,
        organisation_id: record.organisation_id,
        actor_id: record.actor_id,
        request_id: record.request_id,
        action: record.action.clone(),
        subject: record.subject.clone(),
        payload,
        previous_hash,
        hash,
        recorded_at: "now".to_string(),
    })
}

#[cfg(test)]
mod writer_tests {
    use super::*;

    #[test]
    fn the_signature_status_is_explicit_and_cannot_be_inferred_from_a_hash() {
        // An event with a valid chain and no signature must say so. This is the difference the audit
        // insisted on: `approvals.signature` is currently the string UNSIGNED, and a hash proves
        // ordering, not authorship.
        assert_eq!(SignatureStatus::NotVerified.as_str(), "NOT_VERIFIED");
        assert_eq!(SignatureStatus::NotVerified.as_i16(), 0);
        assert_eq!(SignatureStatus::Verified.as_i16(), 1);
        assert_eq!(SignatureStatus::Failed.as_i16(), 2);
    }

    #[test]
    fn a_record_defaults_to_unverified_and_names_its_authority() {
        let tenant = TenantId::new();
        let record = AuditRecord::new(tenant, "rag.index.promoted", "7");
        assert_eq!(record.signature_status, SignatureStatus::NotVerified);
        assert_eq!(record.authority, "unspecified");
        // The payload records the status too, so a reader of the JSON does not need the column.
        let payload = serde_json::json!({ "signature": record.signature_status.as_str() });
        assert_eq!(payload["signature"], "NOT_VERIFIED");
    }
}
