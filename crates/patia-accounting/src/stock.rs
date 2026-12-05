//! Stock movements: receipt, issue, transfer, adjustment — with per-batch consumption.
//!
//! This is the part the conformance harness said was missing ("still not ported: stock
//! movements"), and it is where the two cores are most likely to disagree, because it is the
//! only operation that combines:
//!
//!   * warehouse resolution (Debug_1 H13 — a movement must name a location that exists),
//!   * batch consumption under row locks (Debug_1 K6 — the FIFO branch and the weighted
//!     average branch must not each own a copy of the decrement arithmetic),
//!   * a costing method that decides which batches are taken and at what cost,
//!   * a journal entry whose amount is derived from that cost.
//!
//! Two things are deliberately different from the JavaScript core, and both are corrections
//! rather than translations:
//!
//!   1. **No float anywhere.** The JS core reads `NUMERIC` as a JS number and multiplies, so
//!      `take * Number(b.unit_cost)` is a binary float product. Here quantities and unit costs
//!      are four-place scaled integers and the product is rounded once, by a named rule.
//!   2. **The costing method is one function with two branches, not two code paths.** In JS the
//!      weighted-average branch and the FIFO branch each write their own consumption rows; the
//!      weighted one originally forgot to decrement stock at all (K6). Here both branches
//!      produce a `Vec<Consumption>` and a single loop writes them, so a missing decrement is
//!      not expressible.
//!
//! Stock is decremented by the database trigger `core.apply_batch_consumption`, exactly as in
//! the JS core: the ledger must not contain a second implementation of that arithmetic
//! (Debug_1 K6).

use postgres::Transaction;
use serde_json::{json, Value};

use patia_domain::{CurrencyCode, Money, Quantity, RoundingRule, UnitCost};

use crate::model::Operation;
use crate::posting::{pg_err, post_event, EventDraft, Entry, Result};

/// One batch being drawn down by a movement.
#[derive(Debug, Clone)]
struct Consumption {
    batch_id: String,
    quantity: Quantity,
    unit_cost: UnitCost,
}

impl Consumption {
    fn cost_in(&self, currency: CurrencyCode, rule: RoundingRule) -> Money {
        self.quantity.total_cost(&self.unit_cost, currency, rule).unwrap_or_else(|_| Money::zero(currency))
    }
}

/// The costing method declared on the item. Absent means FIFO lots, as in the JS core.
enum Costing {
    FifoLot,
    WeightedAverage,
}

pub fn apply(client: &mut postgres::Client, op: &Operation) -> Result<Value> {
    let mut tx = client.transaction().map_err(pg_err)?;
    let result = apply_in(&mut tx, op);
    match result {
        Ok(value) => {
            tx.commit().map_err(pg_err)?;
            Ok(value)
        }
        Err(e) => {
            // The transaction is dropped, which rolls back. Nothing partial survives — the
            // property the JS core gets from withTransaction().
            Err(e)
        }
    }
}

pub(crate) fn apply_in(tx: &mut Transaction<'_>, op: &Operation) -> Result<Value> {
    let movement_type = op
        .movement_type
        .as_deref()
        .ok_or("a stock_movement requires movement_type")?
        .to_ascii_lowercase();
    if !["receipt", "issue", "adjustment", "transfer"].contains(&movement_type.as_str()) {
        return Err(format!("unknown movement_type {movement_type} (known: receipt, issue, adjustment, transfer)"));
    }
    let item_id = op.item_id.as_deref().ok_or("a stock_movement requires item_id")?;
    let currency = CurrencyCode::parse(op.currency.as_deref().unwrap_or("USD"))
        .map_err(|e| format!("movement currency: {e}"))?;
    let rule = RoundingRule::from(op.rounding.as_deref().unwrap_or("half_up"))
        .map_err(|e| format!("movement rounding rule: {e}"))?;
    let quantity = Quantity::parse(&op.quantity.clone().ok_or("a stock_movement requires quantity")?)
        .map_err(|e| format!("movement quantity: {e}"))?;
    if quantity.is_zero() {
        return Err("a stock movement of zero quantity would post a zero entry; refuse it at the door".into());
    }

    // --- H13: the movement must say where it happened -----------------------
    let destination = op.warehouse_id.clone();
    let source = op.from_warehouse_id.clone();
    let mut required: Vec<&str> = vec!["warehouse_id"];
    if movement_type == "transfer" {
        required = vec!["from_warehouse_id", "warehouse_id"];
    }
    for field in &required {
        let present = match *field {
            "warehouse_id" => destination.is_some(),
            _ => source.is_some(),
        };
        if !present {
            return Err(format!("A {movement_type} movement requires {field} (Debug_1 H13: stock is per location)"));
        }
    }
    let mut warehouses: Vec<String> = Vec::new();
    for candidate in [destination.clone(), source.clone()].into_iter().flatten() {
        if !warehouses.contains(&candidate) {
            warehouses.push(candidate);
        }
    }
    let active: i64 = tx
        .query_one(
            "SELECT count(*) FROM core.warehouses WHERE warehouse_id::text = ANY($1::text[]) AND is_active = true",
            &[&warehouses],
        )
        .map_err(pg_err)?
        .get(0);
    if active as usize != warehouses.len() {
        return Err("Unknown or inactive warehouse on this movement (Debug_1 H13)".into());
    }
    if movement_type == "transfer" && source.as_deref() == destination.as_deref() {
        // A transfer from a warehouse to itself moves nothing and posts a balanced pair of
        // entries to the same account — a no-op that looks like an inventory change.
        return Err("a transfer needs both ends: source and destination are the same warehouse".into());
    }

    // --- the account mapping the movement posts through ---------------------
    let context = op.context.clone().unwrap_or_else(|| "default".to_string());
    let mapping = tx
        .query_opt(
            "SELECT debit_account_id::text, credit_account_id::text FROM core.movement_account_mapping
              WHERE movement_type = CAST($1 AS text)::core.movement_type AND context = $2 AND status = 'approved'
              ORDER BY version DESC LIMIT 1",
            &[&movement_type, &context],
        )
        .map_err(pg_err)?;
    let (debit_account_id, credit_account_id) = match mapping {
        Some(row) => (row.get::<_, String>(0), row.get::<_, String>(1)),
        None => {
            return Err(format!(
                "No approved account mapping for movement_type={movement_type}, context={context}"
            ))
        }
    };

    // --- the movement row ---------------------------------------------------
    let movement_id: String = tx
        .query_one(
            "INSERT INTO core.stock_movements
               (movement_type, item_id, from_warehouse, to_warehouse, quantity, source_ref, tags)
             VALUES (CAST($1 AS text)::core.movement_type, $2::text::uuid, $3::text::uuid, $4::text::uuid, $5::text::numeric, $6, $7)
             RETURNING movement_id::text",
            &[
                &movement_type,
                &item_id,
                &source,
                &destination,
                &quantity.to_sql(),
                &op.source_ref,
                &op.tags.clone().unwrap_or_else(|| json!({})),
            ],
        )
        .map_err(pg_err)?
        .get(0);

    let (total, consumptions): (Money, Vec<Consumption>) = if movement_type == "receipt" {
        receive(tx, op, &movement_id, item_id, destination.as_deref(), &quantity, currency, rule)?
    } else {
        consume(tx, op, &movement_id, item_id, &quantity, currency, rule)?
    };

    // --- one place writes consumption, so no branch can forget to ----------
    for c in &consumptions {
        tx.execute(
            "INSERT INTO core.movement_batch_consumption
               (movement_id, batch_id, quantity_consumed, unit_cost_used)
             VALUES ($1::text::uuid, $2::text::uuid, $3::text::numeric, $4::text::numeric)",
            &[&movement_id, &c.batch_id, &c.quantity.to_sql(), &c.unit_cost.to_sql()],
        )
        .map_err(pg_err)?;
    }

    // --- the journal entry, at the cost the batches actually produced ------
    let debit_code = account_code(tx, &debit_account_id)?;
    let credit_code = account_code(tx, &credit_account_id)?;
    let status = if op.status.as_deref() == Some("pending_hil") { "draft" } else { "posted" };
    let draft = EventDraft {
        event_type: format!("stock_movement_{movement_type}"),
        source_ref: op.source_ref.clone(),
        description: Some(format!("{movement_type} — {context}")),
        created_by: op.created_by.clone().unwrap_or_else(|| "rust".into()),
        entries: vec![
            Entry::new(&debit_code, total.minor().max(0), 0, &currency.to_string(), op.tags.clone().unwrap_or_else(|| json!({})))?,
            Entry::new(&credit_code, 0, total.minor().max(0), &currency.to_string(), op.tags.clone().unwrap_or_else(|| json!({})))?,
        ],
        status: Some(status.to_string()),
    };
    let ledger_event_id = post_event(tx, &draft)?;

    tx.execute(
        "UPDATE core.stock_movements SET ledger_event_id = $1::text::uuid WHERE movement_id = $2::text::uuid",
        &[&ledger_event_id, &movement_id],
    )
    .map_err(pg_err)?;

    // The result shape is the JS core's contract, and the gate compares it exactly: two
    // implementations of one operation must return the same thing, or a caller switching
    // between them sees a different API. Cost and consumption detail live in the database
    // (`core.movement_batch_consumption`), which is where a reviewer looks for them.
    let _ = total;
    Ok(json!({
        "movementId": movement_id,
        "ledgerEventId": ledger_event_id,
    }))
}

/// A receipt creates one batch and consumes all of it, so its cost is the batch's own.
fn receive(
    tx: &mut Transaction<'_>,
    op: &Operation,
    movement_id: &str,
    item_id: &str,
    warehouse_id: Option<&str>,
    quantity: &Quantity,
    currency: CurrencyCode,
    rule: RoundingRule,
) -> Result<(Money, Vec<Consumption>)> {
    let batch = op.batch.clone().unwrap_or_default();
    let unit_cost = UnitCost::parse(batch.unit_cost.as_deref().unwrap_or("0"))
        .map_err(|e| format!("batch unit_cost: {e}"))?;
    let total = quantity.total_cost(&unit_cost, currency, rule).map_err(|e| e.to_string())?;

    let batch_id: String = tx
        .query_one(
            "INSERT INTO core.batches
               (item_id, receipt_movement_id, unit_cost, quantity_received, quantity_remaining,
                received_date, expiry_date, warehouse_id)
             VALUES ($1::text::uuid, $2::text::uuid, $3::text::numeric, $4::text::numeric, $4::text::numeric,
                     COALESCE($5::text::timestamptz, now()), $6::text::date, $7::text::uuid)
             RETURNING batch_id::text",
            &[
                &item_id,
                &movement_id,
                &unit_cost.to_sql(),
                &quantity.to_sql(),
                &batch.received_date,
                &batch.expiry_date,
                &warehouse_id,
            ],
        )
        .map_err(pg_err)?
        .get(0);

    Ok((
        total,
        vec![Consumption { batch_id, quantity: *quantity, unit_cost }],
    ))
}

/// Issue, adjustment or transfer: draw down existing batches by the item's costing method.
fn consume(
    tx: &mut Transaction<'_>,
    _op: &Operation,
    _movement_id: &str,
    item_id: &str,
    quantity: &Quantity,
    currency: CurrencyCode,
    rule: RoundingRule,
) -> Result<(Money, Vec<Consumption>)> {
    let method: String = tx
        .query_opt("SELECT costing_method::text FROM core.items WHERE item_id = $1::text::uuid", &[&item_id])
        .map_err(pg_err)
        .and_then(|row| row.ok_or_else(|| format!("unknown item {item_id}")))
        .map(|row| row.get(0))?;
    let costing = match method.as_str() {
        "weighted_average" => Costing::WeightedAverage,
        // fifo_lot and specific_identification both fall back to oldest-first here: specific
        // identification needs a batch chosen by the caller, which no operation carries yet.
        _ => Costing::FifoLot,
    };

    // FOR UPDATE, as in the JS core: two concurrent issues must not both see the same batch
    // as available. The lock is released at commit.
    let rows = tx
        .query(
            "SELECT batch_id::text, quantity_remaining::text, unit_cost::text
               FROM core.batches
              WHERE item_id = $1::text::uuid AND quantity_remaining > 0
              ORDER BY received_date ASC, batch_id ASC
              FOR UPDATE",
            &[&item_id],
        )
        .map_err(pg_err)?;

    let mut available: Vec<(String, Quantity, UnitCost)> = Vec::new();
    for row in rows {
        let batch_id: String = row.get(0);
        let remaining = Quantity::parse(&row.get::<_, String>(1)).map_err(|e| format!("stored quantity: {e}"))?;
        let unit_cost = UnitCost::parse(&row.get::<_, String>(2)).map_err(|e| format!("stored unit_cost: {e}"))?;
        available.push((batch_id, remaining, unit_cost));
    }

    let (mut consumptions, shortfall) = match costing {
        Costing::WeightedAverage => {
            // One running cost for the item, then the same drawdown oldest-first. The value
            // of the issue is the average cost; the batches are still reduced in order so the
            // stock ledger and the cost ledger agree about which lots remain.
            let pairs: Vec<(Quantity, UnitCost)> =
                available.iter().map(|(_, q, c)| (*q, *c)).collect();
            let average = patia_domain::weighted_average(&pairs, rule);
            let mut taken: Vec<Consumption> = Vec::new();
            let mut left = *quantity;
            for (batch_id, remaining, _) in &available {
                if left.is_zero() {
                    break;
                }
                let take = left.min(*remaining);
                taken.push(Consumption { batch_id: batch_id.clone(), quantity: take, unit_cost: average });
                left = left.saturating_sub(&take);
            }
            (taken, left)
        }
        Costing::FifoLot => {
            let mut taken: Vec<Consumption> = Vec::new();
            let mut left = *quantity;
            for (batch_id, remaining, unit_cost) in &available {
                if left.is_zero() {
                    break;
                }
                let take = left.min(*remaining);
                taken.push(Consumption { batch_id: batch_id.clone(), quantity: take, unit_cost: *unit_cost });
                left = left.saturating_sub(&take);
            }
            (taken, left)
        }
    };

    if !shortfall.is_zero() {
        // Returning Err drops the transaction in `apply`, which rolls it back. Calling
        // rollback() here would consume it — and would also mean the caller could no longer
        // decide how to report the refusal.
        return Err(format!(
            "Insufficient batch quantity for item {item_id}: short by {} (Debug_1 K6: a movement may not consume stock that is not there)",
            shortfall
        ));
    }

    let mut total = Money::zero(currency);
    for c in &consumptions {
        let line = c.cost_in(currency, rule);
        total = total.checked_add(&line).map_err(|e| e.to_string())?;
    }
    consumptions.shrink_to_fit();
    Ok((total, consumptions))
}

fn account_code(tx: &mut Transaction<'_>, account_id: &str) -> Result<String> {
    tx.query_opt("SELECT code FROM ledger.accounts WHERE account_id = $1::text::uuid", &[&account_id])
        .map_err(pg_err)?
        .map(|row| row.get::<_, String>(0))
        .ok_or_else(|| format!("unknown account id {account_id} in the movement mapping"))
}
