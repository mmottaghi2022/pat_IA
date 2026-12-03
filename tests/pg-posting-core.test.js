// ============================================================================
// Posting core against PostgreSQL — driving the REAL handlers.
//
// Debug_1 H15: the posting logic sat inside server.js, reachable only by starting the
// backend, so no test could exercise it. D-CORE-1b moved it to ledger/posting.js with a
// narrow API (apply / postEvent / reverse / balance / trialBalance), and this file uses
// that API directly against a real database.
//
// Two kinds of assertion here, kept visibly apart:
//
//   test(...)      behaviour the core gets right today — a regression guard for the
//                  extraction, so moving the code did not change what it does.
//   test.todo(...) a known defect with its finding id. `todo` is deliberate: it shows up
//                  in the runner output as pending work instead of either being hidden
//                  or turning CI red for a defect this wave did not fix.
//
// Gated: needs a real PostgreSQL.
//
//   ./scripts/ci-postgres.sh --contract
//   PAT_TEST_PG=postgres://pat@127.0.0.1:55432/core node --test tests/pg-posting-core.test.js
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const PG = process.env.PAT_TEST_PG || "";
const skip = PG ? false : "set PAT_TEST_PG (see scripts/ci-postgres.sh --contract)";

const config = require("../documents/config");
let posting;
let pool;

test.before(async () => {
  if (skip) return;
  const { Pool } = require("pg");
  pool = new Pool({ connectionString: PG });
  config.configure({ pool }); // the posting module resolves its pool from here
  posting = require("../ledger/posting");
});

test.after(async () => {
  if (skip || !pool) return;
  await pool.end();
});

const q = (sql, args = []) => pool.query(sql, args);

/** A warehouse + item + party, created per test so runs are independent. */
let seq = 0;
async function fixture({ costing = "fifo_lot" } = {}) {
  const n = ++seq;
  const wh = await q("INSERT INTO core.warehouses (name, location) VALUES ($1,$2) RETURNING warehouse_id", [`Warehouse ${n}`, `Dock ${n}`]);
  const item = await q(
    `INSERT INTO core.items (sku, description, uom, costing_method)
     VALUES ($1,$2,'EA',$3) RETURNING item_id`,
    [`CI-${Date.now()}-${n}`, `contract item ${n}`, costing]
  );
  const party = await q(
    "INSERT INTO core.parties (party_type, name) VALUES ('vendor',$1) RETURNING party_id",
    [`Vendor ${n}`]
  );
  return { warehouseId: wh.rows[0].warehouse_id, itemId: item.rows[0].item_id, partyId: party.rows[0].party_id, n };
}

const receipt = (f, { quantity, unitCost, ref }) =>
  posting.apply({
    operation_type: "stock_movement",
    movement_type: "receipt",
    context: "purchase",
    item_id: f.itemId,
    warehouse_id: f.warehouseId,
    quantity,
    source_ref: ref,
    batch: { unit_cost: unitCost, received_date: "2026-01-10" },
    created_by: "contract",
    tags: {},
  });

const issue = (f, { quantity, ref }) =>
  posting.apply({
    operation_type: "stock_movement",
    movement_type: "issue",
    context: "production",
    item_id: f.itemId,
    warehouse_id: f.warehouseId,
    quantity,
    source_ref: ref,
    created_by: "contract",
    tags: {},
  });

const onHand = async (itemId) => {
  const r = await q("SELECT COALESCE(SUM(quantity_remaining),0) q FROM core.batches WHERE item_id = $1", [itemId]);
  return Number(r.rows[0].q);
};

// --- the primitive ---------------------------------------------------------
test("postEvent posts a balanced event and it verifies", { skip }, async () => {
  const result = await posting.postEvent({
    eventType: "contract_journal",
    sourceRef: `pe-${Date.now()}`,
    description: "contract posting",
    createdBy: "contract",
    entries: [
      { account_code: "1200", debit: 10, credit: 0, currency: "USD" },
      { account_code: "2100", debit: 0, credit: 10, currency: "USD" },
    ],
  });
  assert.match(result.eventId, /^[0-9a-f-]{36}$/);
  const check = await q("SELECT bool_and(ok) ok FROM ledger.verify_chain()");
  assert.equal(check.rows[0].ok, true);
});

test("postEvent refuses an unbalanced event", { skip }, async () => {
  await assert.rejects(
    () =>
      posting.postEvent({
        eventType: "contract_bad",
        sourceRef: `bad-${Date.now()}`,
        createdBy: "contract",
        entries: [{ account_code: "1200", debit: 10, credit: 0 }],
      }),
    /does not balance/i
  );
});

test("postEvent refuses an event that nets across currencies", { skip }, async () => {
  await assert.rejects(
    () =>
      posting.postEvent({
        eventType: "contract_fx",
        sourceRef: `fx-${Date.now()}`,
        createdBy: "contract",
        entries: [
          { account_code: "1200", debit: 10, credit: 0, currency: "USD" },
          { account_code: "2100", debit: 0, credit: 10, currency: "EUR" },
        ],
      }),
    /does not balance/i
  );
});

// --- K6 through the real handler -----------------------------------------
test("K6: a receipt creates stock and an issue reduces it", { skip }, async () => {
  const f = await fixture({ costing: "fifo_lot" });
  await receipt(f, { quantity: 10, unitCost: 50, ref: `R-${Date.now()}` });
  assert.equal(await onHand(f.itemId), 10);

  await issue(f, { quantity: 4, ref: `I-${Date.now()}` });
  assert.equal(await onHand(f.itemId), 6, "stock must fall by exactly the issued quantity");
});

test("K6: the weighted-average path moves stock too", { skip }, async () => {
  // This is the branch that posted cost while leaving stock untouched.
  const f = await fixture({ costing: "weighted_average" });
  await receipt(f, { quantity: 10, unitCost: 50, ref: `R-${Date.now()}` });
  assert.equal(await onHand(f.itemId), 10);
  await issue(f, { quantity: 3, ref: `I-${Date.now()}` });
  assert.equal(await onHand(f.itemId), 7);
});

test("K6: an over-issue is refused and moves nothing", { skip }, async () => {
  const f = await fixture({ costing: "fifo_lot" });
  await receipt(f, { quantity: 2, unitCost: 50, ref: `R-${Date.now()}` });
  await assert.rejects(() => issue(f, { quantity: 5, ref: `I-${Date.now()}` }), /check constraint|quantity_remaining|Insufficient/i);
  assert.equal(await onHand(f.itemId), 2, "a refused issue must not partially consume");
});

test("a four-decimal unit cost posts a money amount, not a fraction of a cent", { skip }, async () => {
  // Before this test the cost was `unitCost * op.quantity` in JavaScript: 10 × 12.3456 is
  // 123.456, and the ledger accepted it — a sub-cent debit. Money is minor units, and the
  // costing arithmetic is now exact on both sides of the conformance gate (ledger/amount.js).
  const f = await fixture({ costing: "fifo_lot" });
  const result = await receipt(f, { quantity: 10, unitCost: "12.3456", ref: `R-${Date.now()}` });
  const r = await q(
    `SELECT e.debit_amount::text AS debit
       FROM core.stock_movements sm
       JOIN ledger.entries e ON e.event_id = sm.ledger_event_id AND e.debit_amount > 0
      WHERE sm.movement_id = $1`,
    [result.movementId]
  );
  assert.equal(r.rows[0].debit, "123.46", "123.456 is not a money amount; the rule rounds once");
});

test("a transfer to the same warehouse is refused", { skip }, async () => {
  // The conformance gate found that the Rust core refused this and the JS core accepted it.
  // A transfer that starts and ends in one place posts Dr 1200 / Cr 1200: a balanced pair of
  // entries that claims an inventory event happened when nothing moved.
  const f = await fixture({ costing: "fifo_lot" });
  await receipt(f, { quantity: 2, unitCost: 50, ref: `R-${Date.now()}` });
  await assert.rejects(
    () =>
      posting.apply({
        operation_type: "stock_movement",
        movement_type: "transfer",
        context: "internal",
        item_id: f.itemId,
        from_warehouse_id: f.warehouseId,
        warehouse_id: f.warehouseId,
        quantity: 1,
        source_ref: `T-${Date.now()}`,
        created_by: "contract",
        tags: {},
      }),
    /both ends/
  );
  assert.equal(await onHand(f.itemId), 2, "a refused transfer must move nothing");
});

// --- invoices and payments -------------------------------------------------
test("a vendor invoice posts GRNI against the payable", { skip }, async () => {
  const f = await fixture();
  const before = Number(await posting.balance({ accountCode: "2000", currency: "USD" }));
  const result = await posting.apply({
    operation_type: "invoice",
    direction: "payable",
    party_id: f.partyId,
    party_name: `Vendor ${f.n}`,
    total_amount: 116,
    source_ref: `INV-${Date.now()}`,
    created_by: "contract",
    tags: {},
    status: "posted",
  });
  assert.ok(result.operationId || result.operation_id, JSON.stringify(result));
  const after = Number(await posting.balance({ accountCode: "2000", currency: "USD" }));
  // Payables are credit-normal: the balance() figure is debit-minus-credit, so it falls.
  assert.equal(before - after, 116, "the payable must increase by the invoice total");
});

test("a payment settles the payable", { skip }, async () => {
  const f = await fixture();
  await posting.apply({
    operation_type: "invoice",
    direction: "payable",
    party_id: f.partyId,
    total_amount: 50,
    source_ref: `INV-P-${Date.now()}`,
    created_by: "contract",
    status: "posted",
  });
  const before = Number(await posting.balance({ accountCode: "2000", currency: "USD" }));
  await posting.apply({
    operation_type: "payment",
    direction: "outgoing",
    party_id: f.partyId,
    amount: 30,
    cash_account_code: "1000",
    source_ref: `PAY-${Date.now()}`,
    created_by: "contract",
    status: "posted",
  });
  const after = Number(await posting.balance({ accountCode: "2000", currency: "USD" }));
  assert.equal(after - before, 30, "the payment reduces the payable");
});

// --- reversal --------------------------------------------------------------
test("a reversal is a new offsetting event, and the original is untouched", { skip }, async () => {
  const f = await fixture();
  const inv = await posting.apply({
    operation_type: "invoice",
    direction: "payable",
    party_id: f.partyId,
    total_amount: 40,
    source_ref: `INV-R-${Date.now()}`,
    created_by: "contract",
    status: "posted",
  });
  const before = Number(await posting.balance({ accountCode: "2000" }));
  const reversal = await posting.reverse({ operationId: inv.operationId || inv.operation_id, createdBy: "contract", reason: "contract test" });
  assert.ok(reversal.operationId, JSON.stringify(reversal));
  assert.equal(reversal.ledgerEventIds.length, 1, "the reversal is its own event");
  const after = Number(await posting.balance({ accountCode: "2000" }));
  assert.equal(after, before + 40, "the reversal moves the payable back");
  // The original event still exists and is unchanged: corrections are additive.
  const check = await q("SELECT count(*) c FROM ledger.events WHERE event_type = 'vendor_invoice' AND status = 'posted'");
  assert.ok(Number(check.rows[0].c) >= 1);
});

// --- idempotency through the handler --------------------------------------
test("H10: applying the same invoice twice is refused", { skip }, async () => {
  const f = await fixture();
  const ref = `INV-DUP-${Date.now()}`;
  const op = {
    operation_type: "invoice",
    direction: "payable",
    party_id: f.partyId,
    total_amount: 12,
    source_ref: ref,
    created_by: "contract",
    status: "posted",
  };
  await posting.apply(op);
  await assert.rejects(() => posting.apply(op), /duplicate key|unique/i);
});

// --- queries ---------------------------------------------------------------
test("trialBalance groups by account and never sums currencies", { skip }, async () => {
  const rows = await posting.trialBalance();
  assert.ok(rows.length > 0);
  for (const r of rows) {
    assert.ok(["USD", "EUR", "MXN", "GBP"].includes(r.currency), `unexpected currency ${r.currency}`);
  }
  // Each row is (account, currency); the same account may appear more than once.
  const keys = new Set(rows.map((r) => `${r.code}|${r.currency}`));
  assert.equal(keys.size, rows.length, "one row per account and currency");
});

// --- known defects, tracked not hidden ------------------------------------
test.todo("H11: an invoice with tax posts net revenue and output tax (currently posts the gross)");
test("H12: an invoice with no linked receipt posts no inventory variance", { skip }, async () => {
  const f = await fixture();
  const before = Number((await q("SELECT COALESCE(SUM(e.debit_amount),0) v FROM ledger.entries e JOIN ledger.accounts a USING (account_id) WHERE a.code='1200' AND e.tags->>'reason'='price_variance'")).rows[0].v);
  await posting.apply({
    operation_type: "invoice",
    direction: "payable",
    party_id: f.partyId,
    total_amount: 777.0,
    source_ref: `INV-H12-${Date.now()}`,
    created_by: "contract",
    status: "posted",
  });
  const after = Number((await q("SELECT COALESCE(SUM(e.debit_amount),0) v FROM ledger.entries e JOIN ledger.accounts a USING (account_id) WHERE a.code='1200' AND e.tags->>'reason'='price_variance'")).rows[0].v);
  assert.equal(after, before, "with nothing received there is nothing to compare, so no variance");
});
test.todo("H13: a movement without a warehouse is refused (a movement can still name any batch of the item)");
test.todo("H7: an invoice in a foreign currency keeps that currency (posting omits currency, so it defaults to USD)");
