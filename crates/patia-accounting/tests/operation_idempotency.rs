//! M15 stage 1 — durable operation identity on real PostgreSQL (gated on PAT_TEST_PG).
//! Cases A–J of M15_TRANSACTION_COMMIT_FIX_AND_VALIDATION.md. No mocks: the guarantees are the unique index,
//! the transaction abort and the durability of a committed row.
//!
//! NOTE: the harness connects as a superuser (`pat`), which bypasses RLS. Scope isolation is exercised at the
//! identity level (D1: tenant + organisation are in the key and in the unique index) but row-level security
//! enforcement is not proven here — recorded as a limitation in the report.

use postgres::{Client, NoTls};
use serde_json::{json, Value};

use patia_accounting::model::Operation;
use patia_accounting::posting::apply_scoped;
use patia_persistence::idempotency::OperationScope;

const T1: &str = "11111111-1111-1111-1111-111111111111";
const T2: &str = "22222222-2222-2222-2222-222222222222";
const O1: &str = "aaaaaaaa-0000-0000-0000-00000000000a";
const O2: &str = "bbbbbbbb-0000-0000-0000-00000000000b";

fn dsn() -> Option<String> { std::env::var("PAT_TEST_PG").ok() }
fn scope(t: &str, o: &str) -> OperationScope { OperationScope { tenant_id: t.into(), organisation_id: o.into() } }
fn sc1() -> OperationScope { scope(T1, O1) }

fn once<F: FnOnce() -> String>(cell: &'static std::sync::OnceLock<String>, f: F) -> String {
    cell.get_or_init(f).clone()
}

fn item_id() -> String {
    static I: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    once(&I, || {
        let mut c = Client::connect(&dsn().expect("PAT_TEST_PG"), NoTls).unwrap();
        c.query_one("SELECT item_id::text FROM core.items WHERE sku = 'STL-2201'", &[]).unwrap().get(0)
    })
}

fn warehouse_id() -> String {
    static W: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    once(&W, || {
        let mut c = Client::connect(&dsn().expect("PAT_TEST_PG"), NoTls).unwrap();
        c.query_one("SELECT warehouse_id::text FROM core.warehouses WHERE name = 'WH-North'", &[]).unwrap().get(0)
    })
}

fn movement(kind: &str, qty: &str, src: &str, op_id: Option<&str>, ctx: &str, cost: &str) -> Operation {
    serde_json::from_value(json!({
        "operation_type": "stock_movement", "movement_type": kind,
        "item_id": item_id(), "warehouse_id": warehouse_id(), "quantity": qty,
        "currency": "EUR", "context": ctx, "source_ref": src,
        "source_operation_id": op_id, "batch": { "unit_cost": cost }
    })).expect("operation")
}
fn receipt(qty: &str, src: &str, op_id: Option<&str>) -> Operation {
    movement("receipt", qty, src, op_id, "purchase", "4.00")
}
fn issue(qty: &str, src: &str, op_id: Option<&str>) -> Operation {
    movement("issue", qty, src, op_id, "sales", "4.00")
}

fn fresh(d: &str) -> Client {
    let mut c = Client::connect(d, NoTls).expect("connect");
    c.batch_execute(include_str!("../../../migrations/pg/proposed/011_operation_identity.sql")).expect("011");
    c
}
fn counts(c: &mut Client) -> (i64, i64, i64) {
    let m = c.query_one("SELECT count(*) FROM core.stock_movements", &[]).unwrap().get(0);
    let e = c.query_one("SELECT count(*) FROM ledger.events", &[]).unwrap().get(0);
    let o = c.query_one("SELECT count(*) FROM platform.operation", &[]).unwrap().get(0);
    (m, e, o)
}
/// Durable counts, read on a connection that is not the one that posted (case A: "visible through a fresh
/// database connection after the operation returns").
fn durable(d: &str) -> (i64, i64, i64) { counts(&mut fresh(d)) }
fn replayed(v: &Value) -> Option<bool> { v.get("replayed").and_then(|x| x.as_bool()) }
fn keys_like(d: &str, needle: &str) -> Vec<String> {
    let mut c = fresh(d);
    c.query("SELECT idempotency_key FROM platform.operation WHERE idempotency_key LIKE $1 ORDER BY 1", &[&format!("%{needle}%")])
        .unwrap().iter().map(|r| r.get(0)).collect()
}
fn received(d: &str, src: &str) -> String {
    let mut c = fresh(d);
    let v: Option<rust_decimal::Decimal> = c
        .query_one("SELECT sum(quantity) FROM core.stock_movements WHERE source_ref = $1", &[&src]).unwrap().get(0);
    format!("{:.4}", v.unwrap_or_default())
}

// A — a new operation has exactly one effect and one operation record, durable on a fresh connection.
#[test]
fn a_new_operation_persists_one_effect() {
    let Some(d) = dsn() else { return };
    let mut c = fresh(&d);
    let before = durable(&d);
    let out = apply_scoped(&mut c, &receipt("10.0000", "PO-A1", Some("EV-A1")), &sc1()).expect("post");
    assert_eq!(replayed(&out), Some(false));
    assert!(out.get("operation_id").is_some());
    let after = durable(&d);
    assert_eq!((after.0 - before.0, after.1 - before.1, after.2 - before.2), (1, 1, 1),
        "movement, ledger event and operation row must all be durable");
    assert_eq!(keys_like(&d, "EV-A1").len(), 1, "exactly one operation record");
}

// B — an identical replay returns the original result and writes nothing.
#[test]
fn b_identical_replay_is_a_replay() {
    let Some(d) = dsn() else { return };
    let mut c = fresh(&d);
    let op = receipt("11.0000", "PO-B1", Some("EV-B1"));
    let first = apply_scoped(&mut c, &op, &sc1()).expect("first");
    let after = durable(&d);
    let second = apply_scoped(&mut c, &op, &sc1()).expect("replay");
    assert_eq!(replayed(&second), Some(true), "a retry is a replay");
    assert_eq!(second.get("operation_id"), first.get("operation_id"), "same operation id");
    assert_eq!(durable(&d), after, "no second effect, balance untouched");
}

// C — the same key with a materially different payload is a conflict and overwrites nothing.
#[test]
fn c_conflicting_payload_is_a_conflict() {
    let Some(d) = dsn() else { return };
    let mut c = fresh(&d);
    apply_scoped(&mut c, &receipt("12.0000", "PO-C1", Some("EV-C1")), &sc1()).expect("first");
    let after = durable(&d);
    let err = apply_scoped(&mut c, &receipt("13.0000", "PO-C1", Some("EV-C1")), &sc1()).expect_err("conflict");
    assert!(err.contains("IDEMPOTENCY_CONFLICT"), "got: {err}");
    assert_eq!(durable(&d), after, "no additional effects");
    assert_eq!(keys_like(&d, "EV-C1").len(), 1);
    assert_eq!(received(&d, "PO-C1"), "12.0000", "the original operation is not overwritten");
}

// D — equivalent decimal representations replay; they are not a conflict.
#[test]
fn d_equivalent_decimal_formatting_replays() {
    let Some(d) = dsn() else { return };
    let mut c = fresh(&d);
    apply_scoped(&mut c, &receipt("4.0", "PO-D1", Some("EV-D1")), &sc1()).expect("first");
    let after = durable(&d);
    let out = apply_scoped(&mut c, &receipt("4.0000", "PO-D1", Some("EV-D1")), &sc1()).expect("replay, not conflict");
    assert_eq!(replayed(&out), Some(true));
    assert_eq!(durable(&d), after);
    assert_eq!(received(&d, "PO-D1"), "4.0000");
}

// E — a missing identity is refused before any mutation, independently of rollback behaviour.
#[test]
fn e_missing_key_is_rejected_before_mutation() {
    let Some(d) = dsn() else { return };
    let mut c = fresh(&d);
    let before = durable(&d);
    let err = apply_scoped(&mut c, &receipt("5.0000", "", None), &sc1()).expect_err("refuse");
    assert_eq!(err, "SOURCE_REFERENCE_REQUIRED", "got: {err}");
    assert_eq!(durable(&d), before, "inventory, ledger and operation records unchanged");
}

// F — tenant/organisation scoping: the same event identity text in two tenants is two operations, and the
// ledger's event index is global (it keys on source_ref, not on tenant) so the documents must differ.
#[test]
fn f_other_tenant_does_not_collide() {
    let Some(d) = dsn() else { return };
    let mut c = fresh(&d);
    let t1 = receipt("6.0000", "PO-F1", Some("EV-F1"));
    let t2 = receipt("7.0000", "PO-F2", Some("EV-F1")); // same event id, different document
    let first = apply_scoped(&mut c, &t1, &sc1()).expect("tenant 1");
    let after = durable(&d);
    let other = apply_scoped(&mut c, &t2, &scope(T2, O2)).expect("tenant 2 posts its own operation");
    assert_eq!(replayed(&other), Some(false), "not a replay of tenant 1");
    assert_ne!(other.get("operation_id"), first.get("operation_id"));
    assert_eq!(durable(&d).0, after.0 + 1, "one movement each");
    // both keys carry the same event id, and both rows exist: scoping, not string collision
    let k1 = keys_like(&d, "EV-F1");
    assert_eq!(k1.len(), 2, "same key text, two tenant-scoped rows: {k1:?}");
    assert_eq!(k1[0], k1[1], "the key text is identical; the scope is what differs");
    // each tenant's retry replays its own operation
    assert_eq!(replayed(&apply_scoped(&mut c, &t1, &sc1()).expect("t1 retry")), Some(true));
    assert_eq!(replayed(&apply_scoped(&mut c, &t2, &scope(T2, O2)).expect("t2 retry")), Some(true));
}

// G — BLOCKING LIMITATION (documented, not worked around): the identity layer distinguishes two partial
// receipts of one document, but `ledger.events` refuses the second one. `uq_events_source_ref_type`
// (schema.sql:95) is UNIQUE (source_ref, event_type) and knows nothing about the physical event, so two
// receipts of one purchase document cannot both be posted today. This test proves (i) the identities differ,
// (ii) the second event is refused by that index and not by the identity layer, (iii) the refusal leaves no
// partial effect, and (iv) retrying the first receipt replays it.
#[test]
fn g_partial_receipts_blocked_by_ledger_event_index() {
    let Some(d) = dsn() else { return };
    let mut c = fresh(&d);
    let first = receipt("40.0000", "PO-G1", Some("RCPT-G-1"));
    let second = receipt("60.0000", "PO-G1", Some("RCPT-G-2"));
    let before = durable(&d);

    apply_scoped(&mut c, &first, &sc1()).expect("first partial");
    assert_eq!(received(&d, "PO-G1"), "40.0000");

    // (i) the two events have different identities — derived, not asserted from the error message
    let k1 = patia_persistence::idempotency::stock_identity(
        &sc1(), "receipt", Some("PO-G1"), Some("RCPT-G-1"), &item_id(), &warehouse_id(),
        "40.0000", "EUR", Some("4.00"), Some("purchase")).expect("identity 1");
    let k2 = patia_persistence::idempotency::stock_identity(
        &sc1(), "receipt", Some("PO-G1"), Some("RCPT-G-2"), &item_id(), &warehouse_id(),
        "60.0000", "EUR", Some("4.00"), Some("purchase")).expect("identity 2");
    assert_ne!(k1.key.as_str(), k2.key.as_str(), "two physical events, two identities");

    // (ii) the second event is refused by the ledger's coarse unique index
    let after_first = durable(&d);
    let err = apply_scoped(&mut c, &second, &sc1()).expect_err("second partial cannot post");
    assert!(err.contains("uq_events_source_ref_type"), "refused by: {err}");

    // (iii) no partial effect survives the refusal
    assert_eq!(durable(&d), after_first, "the refused event left no movement, event or operation row");
    assert_eq!(received(&d, "PO-G1"), "40.0000", "received quantity is not inflated");
    assert_eq!(keys_like(&d, "RCPT-G-").len(), 1, "no operation row for the refused event");

    // (iv) the first receipt still replays
    let retry = apply_scoped(&mut c, &first, &sc1()).expect("retry");
    assert_eq!(replayed(&retry), Some(true));
    assert_eq!(durable(&d), after_first, "retry creates nothing");
    assert_eq!(received(&d, "PO-G1"), "40.0000");
    let _ = before;
}

// H — a failure after the identity is claimed but before it completes rolls everything back.
#[test]
fn h_failure_after_business_mutation_leaves_no_partial_effect() {
    let Some(d) = dsn() else { return };
    let mut c = fresh(&d);
    // A well-formed operation naming an item that does not exist: identity derivation succeeds, the movement
    // fails. This is the "claimed, then failed" window.
    let mut bad: Operation = receipt("9.0000", "PO-H1", Some("EV-H1"));
    bad.item_id = Some("99999999-9999-4999-8999-999999999999".into());
    let before = durable(&d);
    let err = apply_scoped(&mut c, &bad, &sc1()).expect_err("must fail");
    assert!(!err.is_empty());
    assert_eq!(durable(&d), before, "no half-written movement, ledger event or operation row");
    assert!(keys_like(&d, "EV-H1").is_empty(), "the claimed identity was rolled back: {err}");
}

// J — the same document/event references must not collide across movement types and contexts.
#[test]
fn j_purchase_and_sales_events_do_not_collide() {
    let Some(d) = dsn() else { return };
    let mut c = fresh(&d);
    apply_scoped(&mut c, &receipt("10.0000", "XD-1", Some("EV-J1")), &sc1()).expect("receipt");
    let after = durable(&d);
    let out = apply_scoped(&mut c, &issue("5.0000", "XD-1", Some("EV-J1")), &sc1())
        .expect("a sales issue is not a retry of a purchase receipt");
    assert_eq!(replayed(&out), Some(false), "movement type/context keep the identities apart");
    assert_eq!(durable(&d).0, after.0 + 1);
    let keys = keys_like(&d, "EV-J1");
    assert_eq!(keys.len(), 2, "{keys:?}");
    assert!(keys.iter().any(|k| k.contains("receipt")), "{keys:?}");
    assert!(keys.iter().any(|k| k.contains("issue")), "{keys:?}");
    // stock moved in 10 and out 5
    let on_hand: rust_decimal::Decimal = fresh(&d)
        .query_one("SELECT COALESCE(sum(CASE WHEN movement_type='receipt' THEN quantity ELSE -quantity END),0) \
                    FROM core.stock_movements WHERE source_ref='XD-1'", &[]).unwrap().get(0);
    assert_eq!(format!("{on_hand:.4}"), "5.0000");
}

// I — concurrent identical requests: exactly one durable effect, the rest replay.
#[test]
fn i_concurrent_identical_requests_produce_one_effect() {
    let Some(d) = dsn() else { return };
    let before = durable(&d);
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(3));
    let mut handles = Vec::new();
    for _ in 0..3 {
        let d = d.clone();
        let b = barrier.clone();
        handles.push(std::thread::spawn(move || {
            let mut c = Client::connect(&d, NoTls).expect("connect");
            b.wait();
            apply_scoped(&mut c, &receipt("15.0000", "PO-I1", Some("EV-I1")), &sc1()).map(|v| replayed(&v))
        }));
    }
    let results: Vec<_> = handles.into_iter().map(|h| h.join().expect("join")).collect();
    let after = durable(&d);
    assert_eq!((after.0 - before.0, after.2 - before.2), (1, 1), "exactly one movement and one operation record");
    let ok = results.iter().filter(|r| r.is_ok()).count();
    let replays = results.iter().filter(|r| matches!(r, Ok(Some(true)))).count();
    assert_eq!(ok, 3, "every caller gets a result: {results:?}");
    assert_eq!(replays, 2, "one original execution, two replays: {results:?}");
    assert_eq!(received(&d, "PO-I1"), "15.0000", "no inflation from concurrency");
}
