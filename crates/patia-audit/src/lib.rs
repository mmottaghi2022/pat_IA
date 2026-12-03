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

/// Canonical, order-independent serialisation for hashing — the same reason the document
/// hash needed one (Debug_1 N1): a hash over a map with unstable key order is not a hash.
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
