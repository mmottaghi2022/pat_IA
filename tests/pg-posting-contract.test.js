// ============================================================================
// Posting contract — database-level invariants wave 3 must put in PostgreSQL.
//
// Debug_1 H15: no test ever touched PostgreSQL, so defects like K6 (stock never
// decreases on issue) could not be caught. This file is that harness, and it is
// deliberately narrow: it asserts only what the DATABASE can enforce or expose.
//
// That line matters. A test that performs the correct SQL itself proves nothing —
// it tests the test. The first draft of this file did exactly that for H11/H12 and
// passed while the product still posts a gross invoice to revenue. So each test here
// asserts a property that must hold *whatever code writes the rows*: a constraint, a
// trigger, or a verifier. Every failure below is a specific missing invariant, and
// the fix for each is DDL (wave 3), not a handler rewrite.
//
// EXPECTED TO FAIL until wave 3. Gated: needs a real PostgreSQL.
//
//   ./scripts/ci-postgres.sh --contract
//   PAT_TEST_PG=postgres://pat@127.0.0.1:55432/core node --test tests/pg-posting-contract.test.js
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const PG = process.env.PAT_TEST_PG || "";
const skip = PG ? false : "set PAT_TEST_PG (see scripts/ci-postgres.sh --contract)";

let Client;
let client;

test.before(async () => {
  if (skip) return;
  const { Client: C } = require("pg");
  Client = C;
  client = new Client({ connectionString: PG });
  await client.connect();
});

test.after(async () => {
  if (skip || !client) return;
  await client.end();
});

const newEvent = async (type) => {
  const r = await client.query(
    "INSERT INTO ledger.events (event_type, description, created_by, status) VALUES ($1,$1,'contract','posted') RETURNING event_id",
    [type]
  );
  return r.rows[0].event_id;
};

// --- H7: the balance check must be per currency ---------------------------
// Today `SUM(debit) <> SUM(credit)` spans currencies, so 100 USD against 100 EUR is
// "balanced". Any writer can therefore cross currencies and pass.
test("H7: a cross-currency event must not be accepted", { skip }, async () => {
  const eventId = await newEvent("fx_cross");
  await assert.rejects(async () => {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO ledger.entries (event_id, account_id, debit_amount, credit_amount, currency)
       SELECT $1, account_id, 100, 0, 'USD' FROM ledger.accounts WHERE code = '1200'`,
      [eventId]
    );
    await client.query(
      `INSERT INTO ledger.entries (event_id, account_id, debit_amount, credit_amount, currency)
       SELECT $1, account_id, 0, 100, 'EUR' FROM ledger.accounts WHERE code = '2100'`,
      [eventId]
    );
    await client.query("COMMIT");
  }, /balance|currency/i);
  await client.query("ROLLBACK").catch(() => {});
});

// --- H8: the hash must cover what was posted, and be verifiable -----------
// Today the hash is over (prev_hash, event_id, type, timestamp): amounts and accounts
// are outside it, so a changed figure leaves the chain intact.
test("H8: the event hash must be computed over the entry content", { skip }, async () => {
  const def = await client.query("SELECT pg_get_functiondef('ledger.compute_event_hash()'::regprocedure) AS src");
  const src = def.rows[0].src.toLowerCase();
  assert.ok(
    /entries|debit_amount|credit_amount/.test(src),
    "compute_event_hash() hashes only id/type/timestamp — a changed amount would still verify"
  );
});

test("H8: a chain verifier must exist in the database", { skip }, async () => {
  const r = await client.query(
    "SELECT count(*) c FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'ledger' AND p.proname LIKE '%verify%'"
  );
  assert.ok(Number(r.rows[0].c) > 0, "there is no ledger-level chain verifier; /api/ingest/audit/verify covers only the document log");
});

// --- H9: a posted event cannot be extended --------------------------------
test("H9: no line may be inserted into a posted event", { skip }, async () => {
  const eventId = await newEvent("extend");
  await client.query(
    `INSERT INTO ledger.entries (event_id, account_id, debit_amount, credit_amount)
     SELECT $1, account_id, 10, 10 FROM ledger.accounts WHERE code = '1200'`,
    [eventId]
  );
  // A second, balanced pair added later. The event hash is unchanged by it.
  await assert.rejects(
    () =>
      client.query(
        `INSERT INTO ledger.entries (event_id, account_id, debit_amount, credit_amount)
         SELECT $1, account_id, 5, 5 FROM ledger.accounts WHERE code = '1200'`,
        [eventId]
      ),
    /immutable|posted|closed/i
  );
});

// --- H10: idempotency at the data layer -----------------------------------
test("H10: the same source reference must not post twice", { skip }, async () => {
  const ref = `dup-${Date.now()}`;
  await client.query(
    "INSERT INTO ledger.events (event_type, source_ref) VALUES ('dup', $1)",
    [ref]
  );
  await assert.rejects(
    () => client.query("INSERT INTO ledger.events (event_type, source_ref) VALUES ('dup', $1)", [ref]),
    /duplicate key|unique/i
  );
});

// --- K6: consumption must decrement stock, and over-issue must be refused --
// Today the weighted-average branch writes movement_batch_consumption rows without
// updating quantity_remaining, and nothing in the database notices.
test("K6: recording consumption must decrement the batch", { skip }, async () => {
  const r = await client.query(
    "SELECT count(*) c FROM pg_trigger t JOIN pg_class cl ON cl.oid = t.tgrelid WHERE cl.relname = 'movement_batch_consumption' AND NOT t.tgisinternal"
  );
  assert.ok(
    Number(r.rows[0].c) > 0,
    "nothing ties movement_batch_consumption to quantity_remaining: a consumption row can exist while stock stays put"
  );
});

test("K6: over-issue is refused by the database", { skip }, async () => {
  const item = await client.query(
    "INSERT INTO core.items (sku, description) VALUES ($1,'contract item') RETURNING item_id",
    [`CI-${Date.now()}`]
  );
  const itemId = item.rows[0].item_id;
  await client.query(
    "INSERT INTO core.batches (item_id, unit_cost, quantity_received, quantity_remaining) VALUES ($1, 10, 10, 10)",
    [itemId]
  );
  await assert.rejects(
    () => client.query("UPDATE core.batches SET quantity_remaining = quantity_remaining - 8 WHERE item_id = $1", [itemId]).then(() =>
      client.query("UPDATE core.batches SET quantity_remaining = quantity_remaining - 8 WHERE item_id = $1", [itemId])
    ),
    /check constraint|quantity_remaining/i
  );
});

// --- H13: stock must be per location -------------------------------------
test("H13: batches must carry the warehouse they are in", { skip }, async () => {
  const r = await client.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='core' AND table_name='batches' AND (column_name LIKE '%warehouse%' OR column_name LIKE '%location%')"
  );
  assert.ok(
    r.rows.length >= 1,
    "core.batches has no location: an issue against warehouse A can consume warehouse B's stock"
  );
});

// --- H14: no floats in the posting path (a guard, not a backlog item) -----
test("H14: ledger amounts are exact numeric with scale 2", { skip }, async () => {
  const t = await client.query(
    "SELECT data_type, numeric_scale FROM information_schema.columns WHERE table_schema='ledger' AND table_name='entries' AND column_name='debit_amount'"
  );
  assert.equal(t.rows[0].data_type, "numeric");
  assert.equal(Number(t.rows[0].numeric_scale), 2);
  const q = await client.query("SELECT (119.00::numeric - 19.00::numeric) = 100.00::numeric AS exact");
  assert.equal(q.rows[0].exact, true);
});
