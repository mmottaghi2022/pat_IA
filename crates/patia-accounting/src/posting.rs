//! Posting: event + entries, invoices, payments, reversals — the same rules as
//! `ledger/posting.js`, expressed with types instead of convention.

use postgres::{Client, Transaction};
use serde_json::{json, Value};

use patia_persistence::idempotency::{
    canonical_decimal_scaled, canonical_request, claim_operation, complete_operation, find_operation, fingerprint,
    stock_identity, IdempotencyKey, OperationIdentity, OperationScope,
};
use patia_persistence::DbError;

use crate::model::{as_minor, Line, Operation};
use crate::money::{format_minor, parse_minor};

pub type Result<T> = std::result::Result<T, String>;

/// Error text that keeps the CAUSE. `Display` on postgres::Error is often just
/// "error serializing parameter N", which says nothing about which value or why.
pub fn pg_err(e: postgres::Error) -> String {
    use std::error::Error;
    let mut out = e.to_string();
    let mut src = e.source();
    while let Some(s) = src {
        out.push_str(&format!(": {s}"));
        src = s.source();
    }
    out
}

/// One posting line, already reduced to exact minor units.
pub struct Entry {
    pub account_code: String,
    pub debit: i64,
    pub credit: i64,
    pub currency: String,
    pub tags: Value,
}

impl Entry {
    /// A line is either a debit or a credit — the schema has the same CHECK.
    pub fn new(account_code: &str, debit: i64, credit: i64, currency: &str, tags: Value) -> Result<Entry> {
        if debit < 0 || credit < 0 {
            return Err("an entry amount is a magnitude; the side says debit or credit".into());
        }
        if debit > 0 && credit > 0 {
            return Err("a line is either debit or credit, not both".into());
        }
        Ok(Entry {
            account_code: account_code.to_string(),
            debit,
            credit,
            currency: currency.to_string(),
            tags,
        })
    }
}

/// An event ready to post: identity plus lines.
pub struct EventDraft {
    pub event_type: String,
    pub source_ref: Option<String>,
    pub description: Option<String>,
    pub created_by: String,
    pub entries: Vec<Entry>,
    /// `Some("draft")` for a movement awaiting HIL approval. Defaults to posted, which is what
    /// the JS core does when `status` is not `pending_hil`.
    pub status: Option<String>,
}

/// The balance rule, enforced here as well as in the database: per currency, debits equal
/// credits, and an event must carry at least one line.
pub fn check_balance(entries: &[Entry]) -> Result<()> {
    if entries.is_empty() {
        return Err("an event must carry at least one line".into());
    }
    let mut by_currency: std::collections::BTreeMap<&str, (i64, i64)> = Default::default();
    for e in entries {
        let slot = by_currency.entry(e.currency.as_str()).or_insert((0, 0));
        slot.0 += e.debit;
        slot.1 += e.credit;
    }
    for (currency, (debit, credit)) in by_currency {
        if debit != credit {
            return Err(format!(
                "event does not balance in {currency}: debit {} <> credit {}",
                format_minor(debit),
                format_minor(credit)
            ));
        }
    }
    Ok(())
}

/// Post an event inside an existing transaction. The caller owns the transaction, as in
/// the JS core, so a movement and its journal entry commit together or not at all.
pub fn post_event(tx: &mut Transaction<'_>, draft: &EventDraft) -> Result<String> {
    check_balance(&draft.entries)?;

    let row = tx
        .query_one(
            "INSERT INTO ledger.events (event_type, source_ref, description, status, created_by)
             VALUES ($1,$2,$3,CAST($4 AS text)::ledger.event_status,$5) RETURNING event_id::text",
            &[
                &draft.event_type,
                &draft.source_ref,
                &draft.description,
                &draft.status.clone().unwrap_or_else(|| "posted".to_string()),
                &draft.created_by,
            ],
        )
        .map_err(pg_err)?;
    let event_id: String = row.get(0);

    for entry in &draft.entries {
        let amount = tx
            .query_opt("SELECT account_id::text FROM ledger.accounts WHERE code = $1", &[&entry.account_code])
            .map_err(pg_err)?
            .ok_or_else(|| format!("unknown account code {}", entry.account_code))?;
        let account_id: String = amount.get(0);
        tx.execute(
            "INSERT INTO ledger.entries (event_id, account_id, debit_amount, credit_amount, currency, tags)
             VALUES ($1::text::uuid,$2::text::uuid,$3::text::numeric,$4::text::numeric,$5,$6)",
            &[
                &event_id,
                &account_id,
                &decimal(entry.debit),
                &decimal(entry.credit),
                &entry.currency,
                &entry.tags,
            ],
        )
        .map_err(pg_err)?;
    }
    Ok(event_id)
}

/// NUMERIC takes a string here: passing an f64 would be the float the project forbids.
fn decimal(minor: i64) -> String {
    format_minor(minor)
}

// --- operations -------------------------------------------------------------

/// Dispatch one operation inside the caller's transaction. No handler opens its own transaction: the operation
/// identity row, the business effect, the ledger events and the stored result must commit or roll back together.
fn dispatch(tx: &mut Transaction<'_>, op: &Operation) -> Result<Value> {
    match op.operation_type.as_str() {
        "journal_entry" => journal_entry(tx, op),
        "invoice" => invoice(tx, op),
        "payment" => payment(tx, op),
        "reversal" => reversal(tx, op),
        "stock_movement" => crate::stock::apply_in(tx, op),
        other => Err(format!("operation_type {other} is not implemented in the Rust core yet")),
    }
}

/// Dispatch one operation with durable, database-enforced idempotency.
///
/// Order matters and is deliberate:
///   1. read the identity in a fresh transaction (cheap, no business write) → replay or conflict;
///   2. open the business transaction and CLAIM the identity inside it — a concurrent loser blocks on the unique
///      index and then receives 23505, which aborts its transaction (nothing to undo: nothing was written);
///   3. apply, store the result, commit together.
///
/// A savepoint-and-continue is not used: after 23505 the loser must re-read in a NEW transaction, and returning a
/// result from an uncommitted attempt would be a lie.
pub fn apply_scoped(client: &mut Client, op: &Operation, scope: &OperationScope) -> Result<Value> {
    let identity = identity_for(op, scope)?;

    // 1. replay / conflict check
    {
        let mut pre = client.transaction().map_err(pg_err)?;
        set_scope(&mut pre, scope)?;
        if let Some(existing) = find_operation(&mut pre, scope, &identity.key).map_err(|e| e.to_string())? {
            pre.rollback().map_err(pg_err)?;
            return replay(existing, &identity);
        }
        pre.rollback().map_err(pg_err)?;
    }

    // 2. claim inside the business transaction
    let mut tx = client.transaction().map_err(pg_err)?;
    set_scope(&mut tx, scope)?;
    let claimed = match claim_operation(&mut tx, scope, &identity) {
        Ok(id) => id,
        Err(e) => {
            drop(tx); // aborts: nothing was written
            if matches!(e, DbError::Constraint(_)) {
                let mut fresh = client.transaction().map_err(pg_err)?;
                let existing = find_operation(&mut fresh, scope, &identity.key).map_err(|e| e.to_string())?;
                fresh.rollback().map_err(pg_err)?;
                return match existing {
                    Some(row) => replay(row, &identity),
                    None => Err("IDEMPOTENCY_CONFLICT: the key is taken but its operation is not visible".into()),
                };
            }
            return Err(e.to_string());
        }
    };

    let value = dispatch(&mut tx, op)?;
    let event_id = value.get("eventId").or_else(|| value.get("ledgerEventId")).and_then(|v| v.as_str());
    let movement_id = value.get("movementId").and_then(|v| v.as_str());
    complete_operation(&mut tx, &claimed, &value, event_id, movement_id).map_err(|e| e.to_string())?;
    let mut out = value.clone();
    if let Some(obj) = out.as_object_mut() {
        obj.insert("operation_id".into(), json!(claimed));
        obj.insert("replayed".into(), json!(false));
    }
    // The business writes and the idempotency completion write are in this transaction; nothing is
    // returned as successful until they are durable. Dropping `tx` would roll all of them back while the
    // caller still received an operation id (M15 root cause).
    tx.commit().map_err(pg_err)?;
    Ok(out)
}

/// Declare the tenant/organisation for this transaction. `platform.operation` is FORCE RLS, so an unscoped write
/// would be refused by the database — which is the intended failure, not a workaround.
fn set_scope(tx: &mut Transaction<'_>, scope: &OperationScope) -> Result<()> {
    tx.execute(
        "SELECT set_config('patia.tenant_id', $1, true), set_config('patia.organisation_id', $2, true)",
        &[&scope.tenant_id, &scope.organisation_id],
    )
    .map_err(pg_err)?;
    Ok(())
}

/// Return the original committed result, or an explicit conflict. Never re-executes.
fn replay(existing: Value, identity: &OperationIdentity) -> Result<Value> {
    let stored_hash = existing.get("request_hash").and_then(|v| v.as_str()).unwrap_or_default();
    if stored_hash != identity.fingerprint {
        return Err(format!(
            "IDEMPOTENCY_CONFLICT: key {} was used with a different request (stored {}, received {})",
            identity.key.as_str(), stored_hash, identity.fingerprint
        ));
    }
    let mut result = existing.get("result").cloned().unwrap_or_else(|| json!({}));
    if let Some(obj) = result.as_object_mut() {
        obj.insert("operation_id".into(), existing.get("operation_id").cloned().unwrap_or(Value::Null));
        obj.insert("replayed".into(), json!(true));
        if let Some(ev) = existing.get("ledger_event_id") { obj.entry("ledgerEventId").or_insert(ev.clone()); }
        if let Some(mv) = existing.get("movement_id") { obj.entry("movementId").or_insert(mv.clone()); }
    }
    Ok(result)
}

/// Derive the identity from the operation. Every business operation needs one (D2); a missing source reference is
/// refused before any mutation.
fn identity_for(op: &Operation, scope: &OperationScope) -> Result<OperationIdentity> {
    if op.operation_type == "stock_movement" {
        return stock_identity(
            scope,
            op.movement_type.as_deref().unwrap_or(""),
            op.source_ref.as_deref(),
            op.source_operation_id.as_deref(),
            op.item_id.as_deref().unwrap_or(""),
            op.warehouse_id.as_deref().unwrap_or(""),
            op.quantity.as_deref().unwrap_or(""),
            op.currency.as_deref().unwrap_or(""),
            op.batch.as_ref().and_then(|b| b.unit_cost.as_deref()),
            op.context.as_deref(),
        );
    }
    let src = op
        .source_ref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "SOURCE_REFERENCE_REQUIRED".to_string())?;
    let key = IdempotencyKey::parse(&format!("{}:{}", op.operation_type, src))?;
    let amount = op
        .total_amount
        .as_ref()
        .and_then(|v| match v { serde_json::Value::String(s) => Some(s.clone()), serde_json::Value::Number(n) => Some(n.to_string()), _ => None })
        .unwrap_or_default();
    let canon = canonical_request(
        &op.operation_type,
        scope,
        ("source_ref", src, ""),
        &[("direction", op.direction.as_deref().unwrap_or("")),
          ("party", op.party_name.as_deref().unwrap_or("")),
          ("amount", &canonical_decimal_scaled(&amount, 2).unwrap_or_default()),
          ("currency", op.currency.as_deref().unwrap_or(""))],
    );
    Ok(OperationIdentity {
        key,
        fingerprint: fingerprint(&canon),
        operation_type: op.operation_type.clone(),
        source_type: Some("source_ref".into()),
        source_id: Some(src.to_string()),
        source_line_id: op.source_operation_id.clone(),
    })
}

/// Backwards-compatible entry point: scope comes from the deployment environment, and is refused when absent —
/// a business operation never runs under an implicit global tenant.
pub fn apply(client: &mut Client, op: &Operation) -> Result<Value> {
    let scope = OperationScope {
        tenant_id: std::env::var("PAT_TENANT_ID").map_err(|_| "SCOPE_REQUIRED: PAT_TENANT_ID is not set".to_string())?,
        organisation_id: std::env::var("PAT_ORGANISATION_ID").map_err(|_| "SCOPE_REQUIRED: PAT_ORGANISATION_ID is not set".to_string())?,
    };
    apply_scoped(client, op, &scope)
}

fn journal_entry(tx: &mut Transaction<'_>, op: &Operation) -> Result<Value> {
    let currency = op
        .lines
        .first()
        .and_then(|l| l.currency.clone())
        .unwrap_or_else(|| "USD".to_string());
    let mut entries = Vec::new();
    for line in &op.lines {
        entries.push(entry_from_line(line, &currency)?);
    }
    let draft = EventDraft {
        event_type: op.entry_type.clone().unwrap_or_else(|| "journal_entry".into()),
        source_ref: op.source_ref.clone(),
        description: op.reason.clone(),
        created_by: op.created_by.clone().unwrap_or_else(|| "rust".into()),
        entries,
        status: None,
    };
    let event_id = post_event(tx, &draft)?;
    Ok(json!({ "eventId": event_id }))
}

fn entry_from_line(line: &Line, default_currency: &str) -> Result<Entry> {
    let debit = as_minor(line.debit.as_ref()).unwrap_or(0);
    let credit = as_minor(line.credit.as_ref()).unwrap_or(0);
    Entry::new(
        &line.account_code,
        debit,
        credit,
        line.currency.as_deref().unwrap_or(default_currency),
        line.tags.clone().unwrap_or_else(|| json!({})),
    )
}

/// Vendor / customer invoice. Same leg template as the JS core and the Xdoc catalog:
/// Dr GRNI 2100 (or receivables 1100) / Cr payables 2000 (or revenue 4000).
fn invoice(tx: &mut Transaction<'_>, op: &Operation) -> Result<Value> {
    let direction = op.direction.clone().unwrap_or_default();
    if !["payable", "receivable"].contains(&direction.as_str()) {
        return Err(format!("invoice direction must be 'payable' or 'receivable', got '{direction}'"));
    }
    let total = as_minor(op.total_amount.as_ref())
        .ok_or_else(|| "invoice needs a total_amount as a decimal string".to_string())?;
    let created_by = op.created_by.clone().unwrap_or_else(|| "rust".into());

    let tags = json!({ "party": op.party_id, "source": "rust" });
    let entries = if direction == "payable" {
        vec![
            Entry::new("2100", total, 0, "USD", tags.clone())?,
            Entry::new("2000", 0, total, "USD", tags.clone())?,
        ]
    } else {
        vec![
            Entry::new("1100", total, 0, "USD", tags.clone())?,
            Entry::new("4000", 0, total, "USD", tags.clone())?,
        ]
    };

    let doc = tx
        .query_one(
            "INSERT INTO core.documents (operation_type, direction, party_id, status, payload, next_move)
             VALUES ($1,$2,$3::text::uuid,'posted',$4,'{}'::jsonb) RETURNING operation_id::text",
            &[&op.operation_type, &direction, &op.party_id, &json!(op)],
        )
        .map_err(pg_err)?;
    let operation_id: String = doc.get(0);

    let draft = EventDraft {
        event_type: if direction == "payable" { "vendor_invoice".into() } else { "sales_invoice".into() },
        source_ref: op.source_ref.clone(),
        description: op.reason.clone(),
        created_by,
        entries,
        status: None,
    };
    let event_id = post_event(tx, &draft)?;
    Ok(json!({ "operationId": operation_id, "ledgerEventId": event_id }))
}

/// Payment: Dr payables 2000 / Cr cash, or the mirror for an incoming one.
fn payment(tx: &mut Transaction<'_>, op: &Operation) -> Result<Value> {
    let direction = op.direction.clone().unwrap_or_default();
    if !["outgoing", "incoming"].contains(&direction.as_str()) {
        return Err(format!("payment direction must be 'outgoing' or 'incoming', got '{direction}'"));
    }
    let amount = as_minor(op.amount.as_ref())
        .ok_or_else(|| "payment needs an amount as a decimal string".to_string())?;
    let cash = op.cash_account_code.clone().unwrap_or_else(|| "1000".into());
    let created_by = op.created_by.clone().unwrap_or_else(|| "rust".into());
    let tags = json!({ "party": op.party_id, "source": "rust" });

    let entries = if direction == "outgoing" {
        vec![Entry::new("2000", amount, 0, "USD", tags.clone())?, Entry::new(&cash, 0, amount, "USD", tags.clone())?]
    } else {
        vec![Entry::new(&cash, amount, 0, "USD", tags.clone())?, Entry::new("1100", 0, amount, "USD", tags.clone())?]
    };

    let doc = tx
        .query_one(
            "INSERT INTO core.documents (operation_type, direction, party_id, status, payload, next_move)
             VALUES ($1,$2,$3::text::uuid,'posted',$4,'{}'::jsonb) RETURNING operation_id::text",
            &[&op.operation_type, &direction, &op.party_id, &json!(op)],
        )
        .map_err(pg_err)?;
    let operation_id: String = doc.get(0);
    let draft = EventDraft {
        event_type: if direction == "outgoing" { "payment_outgoing".into() } else { "payment_incoming".into() },
        source_ref: op.source_ref.clone(),
        description: op.reason.clone(),
        created_by,
        entries,
        status: None,
    };
    let event_id = post_event(tx, &draft)?;
    Ok(json!({ "operationId": operation_id, "ledgerEventId": event_id }))
}

/// Reversal: a new, offsetting event. The original is untouched — the immutability
/// triggers mean it could not be changed even if we tried.
fn reversal(tx: &mut Transaction<'_>, op: &Operation) -> Result<Value> {
    let linked = op
        .linked_operation_id
        .clone()
        .ok_or_else(|| "reversal requires linked_operation_id".to_string())?;

    let row = tx
        .query_opt(
            "SELECT payload->>'ledger_event_id' FROM core.documents WHERE operation_id = $1::text::uuid",
            &[&linked],
        )
        .map_err(pg_err)?
        .ok_or_else(|| format!("no operation {linked}"))?;
    let event_id: Option<String> = row.get(0);
    let source_event = event_id.ok_or_else(|| format!("operation {linked} has no ledger event"))?;

    let lines = tx
        .query(
            "SELECT a.code, e.debit_amount::text, e.credit_amount::text, e.currency
               FROM ledger.entries e JOIN ledger.accounts a USING (account_id)
              WHERE e.event_id = $1::text::uuid ORDER BY a.code",
            &[&source_event],
        )
        .map_err(pg_err)?;

    let mut entries = Vec::new();
    for row in lines {
        let code: String = row.get(0);
        let debit: String = row.get(1);
        let credit: String = row.get(2);
        let currency: String = row.get(3);
        // Swap the sides: a reversal is a mirror, not a deletion.
        entries.push(Entry::new(
            &code,
            parse_minor(&credit).unwrap_or(0),
            parse_minor(&debit).unwrap_or(0),
            &currency,
            json!({ "reason": "reversal", "reverses": source_event }),
        )?);
    }
    if entries.is_empty() {
        return Err(format!("event {source_event} has no entries to reverse"));
    }

    let doc = tx
        .query_one(
            "INSERT INTO core.documents (operation_type, status, payload, next_move)
             VALUES ('reversal','posted',$1,'{}'::jsonb) RETURNING operation_id::text",
            &[&json!(op)],
        )
        .map_err(pg_err)?;
    let operation_id: String = doc.get(0);

    let draft = EventDraft {
        event_type: "reversal".into(),
        source_ref: op.source_ref.clone(),
        description: op.reason.clone(),
        created_by: op.created_by.clone().unwrap_or_else(|| "rust".into()),
        entries,
        status: None,
    };
    let reversal_event = post_event(tx, &draft)?;
    Ok(json!({ "operationId": operation_id, "ledgerEventIds": [reversal_event] }))
}

/// Balance of one account in one currency: debits minus credits, per currency.
pub fn balance(client: &mut Client, account_code: &str, currency: &str) -> Result<String> {
    let row = client
        .query_one(
            "SELECT COALESCE(SUM(e.debit_amount - e.credit_amount),0)::text
               FROM ledger.entries e
               JOIN ledger.accounts a USING (account_id)
               JOIN ledger.events ev USING (event_id)
              WHERE a.code = $1 AND e.currency = $2 AND ev.status = 'posted'",
            &[&account_code, &currency],
        )
        .map_err(pg_err)?;
    let net: String = row.get(0);
    Ok(net)
}

/// Trial balance: one row per account and currency, never summed across currencies.
pub fn trial_balance(client: &mut Client) -> Result<Vec<Value>> {
    let rows = client
        .query(
            "SELECT a.code, e.currency,
                    COALESCE(SUM(e.debit_amount),0)::text  AS debit,
                    COALESCE(SUM(e.credit_amount),0)::text AS credit
               FROM ledger.entries e
               JOIN ledger.accounts a USING (account_id)
               JOIN ledger.events ev USING (event_id)
              WHERE ev.status = 'posted'
              GROUP BY a.code, e.currency
              ORDER BY a.code, e.currency",
            &[],
        )
        .map_err(pg_err)?;
    Ok(rows
        .iter()
        .map(|r| {
            json!({
                "code": r.get::<_, String>(0),
                "currency": r.get::<_, String>(1),
                "debit": r.get::<_, String>(2),
                "credit": r.get::<_, String>(3),
            })
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(code: &str, debit: i64, credit: i64, ccy: &str) -> Entry {
        Entry::new(code, debit, credit, ccy, serde_json::json!({})).expect("valid entry")
    }

    #[test]
    fn balance_is_per_currency() {
        let balanced = vec![entry("1200", 10000, 0, "USD"), entry("2100", 0, 10000, "USD")];
        assert!(check_balance(&balanced).is_ok());

        let cross = vec![entry("1200", 10000, 0, "USD"), entry("2100", 0, 10000, "EUR")];
        let err = check_balance(&cross).unwrap_err();
        assert!(err.contains("does not balance in"), "{err}");
    }

    #[test]
    fn an_event_must_have_a_line() {
        assert!(check_balance(&[]).is_err());
    }

    #[test]
    fn a_line_is_one_side_only() {
        assert!(Entry::new("1200", 100, 100, "USD", serde_json::json!({})).is_err());
        assert!(Entry::new("1200", -100, 0, "USD", serde_json::json!({})).is_err());
    }

    #[test]
    fn amounts_survive_the_round_trip_exactly() {
        let e = entry("1200", crate::money::parse_minor("1250.75").unwrap(), 0, "USD");
        assert_eq!(crate::money::format_minor(e.debit), "1250.75");
    }
}
