//! Idempotency keys: the difference between "retry" and "post twice".
//!
//! An HTTP client that times out does not know whether the posting happened, so it retries.
//! The ledger refuses a second event with the same `(source_ref, event_type)` (Debug_1 H10),
//! which covers the posting itself; this table covers the operations that are not a single
//! event — a whole workflow step, an external submission — where the key belongs to the
//! request rather than to a row.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct IdempotencyKey(String);

impl IdempotencyKey {
    pub fn new() -> Self {
        Self(Uuid::new_v4().to_string())
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        let trimmed = raw.trim();
        if trimmed.len() < 8 || trimmed.len() > 200 {
            return Err("an idempotency key is 8–200 characters".into());
        }
        Ok(Self(trimmed.to_string()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl Default for IdempotencyKey {
    fn default() -> Self {
        Self::new()
    }
}

impl std::fmt::Display for IdempotencyKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_a_trivially_short_key() {
        assert!(IdempotencyKey::parse("abc").is_err());
    }

    #[test]
    fn accepts_a_uuid() {
        assert!(IdempotencyKey::parse(&IdempotencyKey::new().to_string()).is_ok());
    }
}

// ============================================================================
// Operation identity and canonical request fingerprint (M15 stage 1).
//
// The identity is derived from the BUSINESS operation, not from the API path: source document, line, and the
// scope dimensions that make it distinct (warehouse, item when a receipt is split). The fingerprint is derived
// from the CONTENT, and detects a reused key carrying a different request.
//
// Both are required, and neither is a substitute for the other: identity decides "is this the same operation",
// the fingerprint decides "is it the same request".
// ============================================================================

use serde_json::Value;

use crate::DbError;

/// The scope an operation belongs to. Supplied by the caller (derived from the session) — never from the payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OperationScope {
    pub tenant_id: String,
    pub organisation_id: String,
}

/// The identity of one logical business operation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OperationIdentity {
    pub key: IdempotencyKey,
    pub fingerprint: String,
    pub operation_type: String,
    pub source_type: Option<String>,
    pub source_id: Option<String>,
    pub source_line_id: Option<String>,
}

/// Canonical decimal text: sign, digits, optional scale, no exponent, no float. `"4.0"` and `"4.00"` are different
/// requests (scale is semantic for money); `"4"` and `"4.0"` are different too. Callers pass the source scale.
pub fn canonical_decimal(raw: &str) -> Option<String> {
    let t = raw.trim().replace(',', "");
    let (sign, rest) = match t.strip_prefix('-') {
        Some(r) => ("-", r),
        None => ("", t.as_str()),
    };
    let mut parts = rest.splitn(2, '.');
    let whole = parts.next().unwrap_or("");
    let frac = parts.next();
    if whole.is_empty() || !whole.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    match frac {
        None => Some(format!("{sign}{whole}")),
        Some(f) if !f.is_empty() && f.chars().all(|c| c.is_ascii_digit()) => Some(format!("{sign}{whole}.{f}")),
        Some("") => Some(format!("{sign}{whole}")),
        _ => None,
    }
}

/// Deterministic canonical text for a request. Field order is fixed here (never JSON map order), absent fields are
/// omitted rather than rendered as null, and every value is rendered in a defined form.
pub fn canonical_request(op_type: &str, scope: &OperationScope, source: (&str, &str, &str), dims: &[(&str, &str)]) -> String {
    let mut out = String::new();
    out.push_str("v1\n");
    out.push_str(&format!("op:{op_type}\n"));
    out.push_str(&format!("tenant:{}\n", scope.tenant_id));
    out.push_str(&format!("org:{}\n", scope.organisation_id));
    out.push_str(&format!("src:{}:{}:{}\n", source.0, source.1, source.2));
    let mut dims_sorted: Vec<(&str, &str)> = dims.to_vec();
    dims_sorted.sort();
    for (k, v) in dims_sorted {
        if v.is_empty() {
            continue; // absent, not empty
        }
        out.push_str(&format!("dim:{k}={v}\n"));
    }
    out
}

/// Canonical decimal at the precision the business field defines.
///
/// Money is stored with scale 2, quantity and unit cost with scale 4. `"4.0"` and `"4.00"` are the SAME amount and
/// must fingerprint identically; `"4.00001"` is not representable in a scale-4 column and is refused rather than
/// silently truncated. This replaces the earlier "textual scale is semantic" rule, which would have treated two
/// equivalent requests as different operations.
pub fn canonical_decimal_scaled(raw: &str, scale: usize) -> Option<String> {
    let t = raw.trim().replace(',', "");
    let (sign, rest) = match t.strip_prefix('-') { Some(r) => ("-", r), None => ("", t.as_str()) };
    let mut parts = rest.splitn(2, '.');
    let whole = parts.next().unwrap_or("");
    let frac = parts.next().unwrap_or("");
    if whole.is_empty() || !whole.chars().all(|c| c.is_ascii_digit()) { return None; }
    if !frac.chars().all(|c| c.is_ascii_digit()) { return None; }
    if frac.len() > scale {
        // More precision than the column holds: refuse rather than round a business amount.
        if frac[scale..].chars().any(|c| c != '0') { return None; }
    }
    let mut padded = frac.to_string();
    while padded.len() < scale { padded.push('0'); }
    padded.truncate(scale);
    Some(format!("{sign}{whole}.{padded}"))
}

pub fn fingerprint(canonical: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(canonical.as_bytes());
    format!("{:x}", h.finalize())
}

/// Derive the identity of a stock movement: the source document + line, the movement type, and the dimensions that
/// make it a distinct physical event (item, warehouse). A partial receipt against the same line is distinguished by
/// an explicit source-operation id, not by quantity — quantity is content, not identity.
pub fn stock_identity(
    scope: &OperationScope,
    movement_type: &str,
    source_ref: Option<&str>,
    source_operation_id: Option<&str>,
    item_id: &str,
    warehouse_id: &str,
    quantity: &str,
    currency: &str,
    unit_cost: Option<&str>,
    context: Option<&str>,
) -> Result<OperationIdentity, String> {
    // Identity is the physical event: the explicit source_operation_id when given (so two partial receipts of one
    // line differ), otherwise the document reference.
    let src = source_operation_id
        .filter(|s| !s.trim().is_empty())
        .or(source_ref)
        .ok_or_else(|| "SOURCE_REFERENCE_REQUIRED".to_string())?;
    let src = src.trim();
    if src.is_empty() {
        return Err("SOURCE_REFERENCE_REQUIRED".to_string());
    }
    let key = IdempotencyKey::parse(&format!("stock:{movement_type}:{src}:{item_id}:{warehouse_id}"))?;
    let canon = canonical_request(
        "stock_movement",
        scope,
        ("source_ref", src, source_operation_id.unwrap_or("")),
        &[
            ("movement_type", movement_type),
            ("item", item_id),
            ("warehouse", warehouse_id),
            ("quantity", &canonical_decimal_scaled(quantity, 4).ok_or("quantity must be a scale-4 decimal")?),
            ("currency", currency),
            ("unit_cost", &match unit_cost {
                Some(c) => canonical_decimal_scaled(c, 4).ok_or("unit_cost must be a scale-4 decimal")?,
                None => String::new(),
            }),
            ("context", context.unwrap_or("")),
        ],
    );
    Ok(OperationIdentity {
        key,
        fingerprint: fingerprint(&canon),
        operation_type: "stock_movement".into(),
        source_type: Some("source_ref".into()),
        source_id: Some(source_ref.unwrap_or(src).to_string()),
        source_line_id: source_operation_id.map(|s| s.to_string()),
    })
}

/// Read an existing operation for replay/conflict, in the caller's (already scoped) transaction.
pub fn find_operation(
    tx: &mut postgres::Transaction<'_>,
    scope: &OperationScope,
    key: &IdempotencyKey,
) -> Result<Option<Value>, DbError> {
    let rows = tx
        .query(
            "SELECT operation_id::text, request_hash, status, result, ledger_event_id::text, movement_id::text
               FROM platform.operation
              WHERE tenant_id = $1::text::uuid AND organisation_id = $2::text::uuid AND idempotency_key = $3",
            &[&scope.tenant_id, &scope.organisation_id, &key.as_str().to_string()],
        )
        .map_err(DbError::from)?;
    Ok(rows.first().map(|r| {
        serde_json::json!({
            "operation_id": r.get::<_, String>(0),
            "request_hash": r.get::<_, String>(1),
            "status": r.get::<_, String>(2),
            "result": r.get::<_, Option<Value>>(3),
            "ledger_event_id": r.get::<_, Option<String>>(4),
            "movement_id": r.get::<_, Option<String>>(5),
        })
    }))
}

/// Claim the operation inside the business transaction. A conflicting claim raises `23505` and aborts the whole
/// transaction — which is the intended behaviour: the loser must re-read in a fresh transaction.
pub fn claim_operation(
    tx: &mut postgres::Transaction<'_>,
    scope: &OperationScope,
    identity: &OperationIdentity,
) -> Result<String, DbError> {
    let rows = tx
        .query(
            "INSERT INTO platform.operation
               (tenant_id, organisation_id, idempotency_key, request_hash, operation_type,
                source_type, source_id, source_line_id, status)
             VALUES ($1::text::uuid, $2::text::uuid, $3, $4, $5, $6, $7, $8, 'committed')
             RETURNING operation_id::text",
            &[
                &scope.tenant_id,
                &scope.organisation_id,
                &identity.key.as_str().to_string(),
                &identity.fingerprint,
                &identity.operation_type,
                &identity.source_type,
                &identity.source_id,
                &identity.source_line_id,
            ],
        )
        .map_err(DbError::from)?;
    Ok(rows[0].get(0))
}

/// Complete the operation row with its result, in the same transaction as the business effect.
pub fn complete_operation(
    tx: &mut postgres::Transaction<'_>,
    operation_id: &str,
    result: &Value,
    ledger_event_id: Option<&str>,
    movement_id: Option<&str>,
) -> Result<(), DbError> {
    tx.execute(
        "UPDATE platform.operation
            SET result = $2, ledger_event_id = $3::text::uuid, movement_id = $4::text::uuid, completed_at = now()
          WHERE operation_id = $1::text::uuid",
        &[&operation_id, result, &ledger_event_id, &movement_id],
    )
    .map_err(DbError::from)?;
    Ok(())
}
