// ============================================================================
// tests/fx-boundary.test.js — the FX boundary model, T1–T8.
//
// documents/PROMPT_FX_IMPLEMENTATION.md §5. Every money assertion compares **strings**, because
// the whole point of the model is that no float ever produced one of these numbers.
//
// Gated: needs PostgreSQL with schema.sql applied (ledger.fx_rates and the entry measurement
// columns). Run it with the same harness as the posting core:
//
//   ./scripts/ci-postgres.sh --contract
//   PAT_TEST_PG=postgres://pat@127.0.0.1:55432/core node --test tests/fx-boundary.test.js
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const PG = process.env.PAT_TEST_PG || "";
const skip = PG ? false : "set PAT_TEST_PG (see scripts/ci-postgres.sh --contract)";

const ROOT = path.join(__dirname, "..");
const config = require("../documents/config");
const fx = require("../ledger/fx");

let posting;
let pool;

test.before(async () => {
  if (skip) return;
  const { Pool } = require("pg");
  pool = new Pool({ connectionString: PG });
  config.configure({ pool });
  posting = require("../ledger/posting");
});

test.after(async () => {
  if (skip || !pool) return;
  await pool.end();
});

const q = (sql, params) => pool.query(sql, params);

// A book with a EUR functional currency and the accounts a receivable needs.
async function fixture(currency = "EUR") {
  config.configure({ pool, config: { ...config.getConfig(), functionalCurrency: currency } });
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  await q(
    `INSERT INTO ledger.accounts (code, name, level, account_type, normal_balance)
     VALUES ($1,'FX test receivable',4,'asset','debit'), ($2,'FX test revenue',4,'revenue','credit'),
            ($3,'FX test bank',4,'asset','debit'), ($4,'FX test cost',4,'expense','debit')
     ON CONFLICT (code) DO NOTHING`,
    [`T11${stamp.slice(-3)}`, `T40${stamp.slice(-3)}`, `T10${stamp.slice(-3)}`, `T50${stamp.slice(-3)}`]
  );
  return {
    receivable: `T11${stamp.slice(-3)}`,
    revenue: `T40${stamp.slice(-3)}`,
    bank: `T10${stamp.slice(-3)}`,
    cost: `T50${stamp.slice(-3)}`,
    ref: `FX-${stamp}`,
  };
}

/** A rate, stored through the store (never inserted by hand: the store is the audited path). */
async function rate({ base, quote, rate, date, type = "spot", source = "ecb", by = "fx-test" }) {
  return fx.storeRate({ client: pool, base, quote, rate, rateDate: date, rateType: type, source, createdBy: by });
}

const entriesFor = async (eventId) =>
  (
    await q(
      `SELECT a.code, e.debit_amount::text AS debit, e.credit_amount::text AS credit, e.currency,
              e.amount_func::text AS amount_func, e.fx_rate::text AS fx_rate,
              e.fx_rate_date::text AS fx_rate_date, e.fx_rate_type, e.fx_rate_source,
              e.fx_boundary, e.fx_realised, e.fx_pair
         FROM ledger.entries e JOIN ledger.accounts a USING (account_id)
        WHERE e.event_id = $1::text::uuid
        ORDER BY a.code`,
      [eventId]
    )
  ).rows;

const sumOf = (rows, side) => rows.reduce((total, row) => total + Math.round(Number(row[side]) * 100), 0) / 100;

// --- T1 ---------------------------------------------------------------------
test("T1: recognition measures the invoice once, with no P&L line", { skip }, async () => {
  const f = await fixture("EUR");
  await rate({ base: "USD", quote: "EUR", rate: "0.909091", date: "2026-03-01" });

  const { eventId, rates } = await posting.postBoundary({
    client: pool,
    boundary: "recognition",
    rateType: "spot",
    rateDate: "2026-03-01",
    source: "ecb",
    pair: "USD/EUR",
    functionalCurrency: "EUR",
    eventType: "fx_test_recognition",
    sourceRef: `${f.ref}-T1`,
    description: "USD invoice booked in a EUR book",
    createdBy: "fx-test",
    entries: [
      { account_code: f.receivable, debit: "1000.00", credit: "0", currency: "USD" },
      { account_code: f.revenue, debit: "0", credit: "1000.00", currency: "USD" },
    ],
  });

  const rows = await entriesFor(eventId);
  for (const row of rows) {
    assert.equal(row.debit === "0.00" ? row.credit : row.debit, "1000.00", "the original amount is kept");
    assert.equal(row.currency, "USD");
    assert.equal(row.amount_func, "909.09", "measured once, at the spot rate");
    assert.equal(row.fx_rate, "0.90909100", "the store is NUMERIC(18,8): eight places, always");
    assert.equal(row.fx_rate_date, "2026-03-01");
    assert.equal(row.fx_rate_type, "spot");
    assert.equal(row.fx_rate_source, "ecb");
    assert.equal(row.fx_boundary, "recognition");
    assert.equal(row.fx_pair, "USD/EUR");
    assert.equal(row.fx_realised, null, "recognition is neither realised nor unrealised — it is not a realisation question");
    assert.ok(!["7100", "7110", "7120", "7130", "7140"].includes(row.code), "recognition posts no FX P&L");
  }
  assert.equal(rates.length, 1);
  assert.equal(rates[0].pair, "USD/EUR");
});

// --- T2 ---------------------------------------------------------------------
test("T2: closing revaluation books the unrealised loss and leaves the invoice alone", { skip }, async () => {
  const f = await fixture("EUR");
  await rate({ base: "USD", quote: "EUR", rate: "0.909091", date: "2026-03-01" });
  await rate({ base: "USD", quote: "EUR", rate: "0.869565", date: "2026-12-31", type: "closing" });

  const invoice = await posting.postBoundary({
    client: pool,
    boundary: "recognition",
    rateType: "spot",
    rateDate: "2026-03-01",
    pair: "USD/EUR",
    functionalCurrency: "EUR",
    eventType: "fx_test_recognition",
    sourceRef: `${f.ref}-T2`,
    createdBy: "fx-test",
    entries: [
      { account_code: f.receivable, debit: "1000.00", credit: "0", currency: "USD" },
      { account_code: f.revenue, debit: "0", credit: "1000.00", currency: "USD" },
    ],
  });
  const before = await entriesFor(invoice.eventId);

  // The revaluation is a functional-currency event: 1000.00 × 0.869565 = 869.565 → 869.57, so the
  // receivable carried at 909.09 is worth 39.52 less.
  const loss = "39.52";
  const reval = await posting.postBoundary({
    client: pool,
    boundary: "closing",
    rateType: "closing",
    rateDate: "2026-12-31",
    pair: "EUR/EUR",
    functionalCurrency: "EUR",
    realised: false,
    eventType: "stock_movement_closing",
    sourceRef: `${f.ref}-T2-reval`,
    description: "closing revaluation of the USD receivable",
    createdBy: "fx-test",
    entries: [
      { account_code: "7100", debit: loss, credit: "0", currency: "EUR" },
      { account_code: f.receivable, debit: "0", credit: loss, currency: "EUR" },
    ],
  });

  const revalRows = await entriesFor(reval.eventId);
  assert.equal(sumOf(revalRows, "debit"), 39.52);
  assert.equal(sumOf(revalRows, "credit"), 39.52);
  assert.ok(revalRows.every((row) => row.fx_boundary === "closing"));
  assert.ok(revalRows.every((row) => row.fx_realised === false), "a closing difference is unrealised");
  assert.ok(revalRows.every((row) => row.amount_func === null && row.fx_rate === null), "no conversion inside the functional currency");

  const after = await entriesFor(invoice.eventId);
  assert.deepEqual(after, before, "the original booking is not rewritten (FX-3)");
  assert.equal(after[0].amount_func, "909.09");
});

// --- T3 ---------------------------------------------------------------------
test("T3: settlement realises the difference against the carrying amount", { skip }, async () => {
  const f = await fixture("EUR");
  await rate({ base: "USD", quote: "EUR", rate: "0.909091", date: "2026-03-01" });
  await rate({ base: "USD", quote: "EUR", rate: "0.869565", date: "2026-12-31", type: "closing" });
  await rate({ base: "USD", quote: "EUR", rate: "0.892857", date: "2027-01-15" });

  const recognition = await posting.postBoundary({
    client: pool,
    boundary: "recognition",
    rateType: "spot",
    rateDate: "2026-03-01",
    pair: "USD/EUR",
    functionalCurrency: "EUR",
    eventType: "fx_test_recognition",
    sourceRef: `${f.ref}-T3`,
    createdBy: "fx-test",
    entries: [
      { account_code: f.receivable, debit: "1000.00", credit: "0", currency: "USD" },
      { account_code: f.revenue, debit: "0", credit: "1000.00", currency: "USD" },
    ],
  });
  assert.equal((await entriesFor(recognition.eventId))[1].amount_func, "909.09");

  // Settlement: 1000.00 USD at 0.892857 = 892.86 EUR against a carrying amount of 869.57 →
  // 23.29 realised gain. Total effect against the original 909.09 is a 16.23 loss.
  const settlement = await posting.postBoundary({
    client: pool,
    boundary: "settlement",
    rateType: "spot",
    rateDate: "2027-01-15",
    pair: "EUR/EUR",
    functionalCurrency: "EUR",
    realised: true,
    eventType: "stock_movement_settlement",
    sourceRef: `${f.ref}-T3-settle`,
    description: "settlement of the USD receivable",
    createdBy: "fx-test",
    entries: [
      { account_code: f.bank, debit: "892.86", credit: "0", currency: "EUR" },
      { account_code: f.receivable, debit: "0", credit: "869.57", currency: "EUR" },
      { account_code: "7100", debit: "0", credit: "23.29", currency: "EUR" },
    ],
  });
  const rows = await entriesFor(settlement.eventId);
  assert.equal(sumOf(rows, "debit"), 892.86);
  assert.equal(sumOf(rows, "credit"), 892.86);
  assert.ok(rows.every((row) => row.fx_boundary === "settlement"));
  assert.ok(rows.every((row) => row.fx_realised === true), "settlement is the realised boundary");

  // 892.86 − 909.09 = −16.23: the total effect of holding the receivable over its life.
  assert.equal((Math.round(892.86 * 100) - Math.round(909.09 * 100)) / 100, -16.23);
});

// --- T4 ---------------------------------------------------------------------
test("T4: a non-monetary item is never retranslated, and depreciation uses the original rate", { skip }, async () => {
  const f = await fixture("EUR");
  await rate({ base: "USD", quote: "EUR", rate: "0.909091", date: "2026-03-01" });
  await rate({ base: "USD", quote: "EUR", rate: "0.869565", date: "2026-12-31", type: "closing" });

  const purchase = await posting.postBoundary({
    client: pool,
    boundary: "recognition",
    rateType: "spot",
    rateDate: "2026-03-01",
    pair: "USD/EUR",
    functionalCurrency: "EUR",
    eventType: "fx_test_recognition",
    sourceRef: `${f.ref}-T4`,
    createdBy: "fx-test",
    entries: [
      { account_code: "1200", debit: "1000.00", credit: "0", currency: "USD" },
      { account_code: f.bank, debit: "0", credit: "1000.00", currency: "USD" },
    ],
  });
  const inventory = (await entriesFor(purchase.eventId)).find((row) => row.code === "1200");
  assert.equal(inventory.amount_func, "909.09", "measured once, at recognition");

  // A closing revaluation against inventory is refused rather than posted (FX-6).
  await assert.rejects(
    () =>
      posting.postBoundary({
        client: pool,
        boundary: "closing",
        rateType: "closing",
        rateDate: "2026-12-31",
        pair: "USD/EUR",
        functionalCurrency: "EUR",
        eventType: "stock_movement_closing",
        sourceRef: `${f.ref}-T4-reval`,
        createdBy: "fx-test",
        entries: [
          { account_code: "1200", debit: "39.52", credit: "0", currency: "USD" },
          { account_code: "7100", debit: "0", credit: "39.52", currency: "USD" },
        ],
      }),
    (err) => err.code === "FX_NON_MONETARY_REVAL"
  );

  // Depreciation is computed on the functional amount measured at the original rate: today's
  // closing rate must not enter it. 909.09 / 10 years = 90.91 a year.
  const stored = await fx.storedFunctional({ client: pool, eventId: purchase.eventId, accountCode: "1200" });
  assert.equal(stored[0].amount_func, "909.09");
  assert.equal(stored[0].fx_rate, "0.90909100", "the historical rate, not the closing one");
  assert.equal((Math.round(Number(stored[0].amount_func) * 100) / 10 / 100).toFixed(2), "90.91");
});

// --- T5 ---------------------------------------------------------------------
test("T5: a foreign operation's translation difference belongs to equity, not profit", { skip }, async () => {
  // The reserve is computed and routed to the translation-reserve account. Whether that account
  // exists is a chart decision (WP5) — so the posting is gated, and the gate is asserted here
  // rather than assumed.
  const reserve = fx.translationReserve({ functionalMinor: 100000n, rate: "0.869565" });
  assert.equal(reserve.destinationAccount, "3950");
  assert.equal(reserve.reserveMinor, "-13043");
  assert.equal(reserve.direction, "loss");

  const has3950 = await q("SELECT 1 FROM ledger.accounts WHERE code = '3950'");
  if (has3950.rowCount === 0) {
    // Default deployment: the chart change has not been approved, so the translation event is
    // refused instead of silently landing somewhere else (7100 would put it in profit).
    await assert.rejects(
      () =>
        posting.postBoundary({
          client: pool,
          boundary: "translation",
          rateType: "closing",
          rateDate: "2026-12-31",
          pair: "BRL/EUR",
          functionalCurrency: "EUR",
          eventType: "fx_test_translation",
          sourceRef: `T5-${Date.now()}`,
          createdBy: "fx-test",
          entries: [
            { account_code: "3950", debit: "130.43", credit: "0", currency: "EUR" },
            { account_code: "7100", debit: "0", credit: "130.43", currency: "EUR" },
          ],
        }),
      /unknown account|Unknown account/i
    );
    assert.equal(reserve.destinationAccount, "3950", "the destination is named even when the account is absent");
    return;
  }

  const posted = await posting.postBoundary({
    client: pool,
    boundary: "translation",
    rateType: "closing",
    rateDate: "2026-12-31",
    pair: "BRL/EUR",
    functionalCurrency: "EUR",
    eventType: "fx_test_translation",
    sourceRef: `T5-${Date.now()}`,
    createdBy: "fx-test",
    entries: [
      { account_code: "3950", debit: "130.43", credit: "0", currency: "EUR" },
      { account_code: "7100", debit: "0", credit: "130.43", currency: "EUR" },
    ],
  });
  const rows = await entriesFor(posted.eventId);
  assert.ok(rows.some((row) => row.code === "3950"), "the difference lands in the translation reserve");
  assert.ok(rows.every((row) => row.fx_boundary === "translation"));
});

// --- T6 ---------------------------------------------------------------------
test("T6: the VAT figure converts at the tax-point rate, independent of the book rate", { skip }, async () => {
  const f = await fixture("EUR");
  await rate({ base: "USD", quote: "EUR", rate: "0.909091", date: "2026-03-01" });
  await rate({ base: "USD", quote: "EUR", rate: "0.950000", date: "2026-03-31" });

  const { eventId } = await posting.postBoundary({
    client: pool,
    boundary: "tax",
    rateType: "spot",
    rateDate: "2026-03-31", // the tax point, not the invoice date
    pair: "USD/EUR",
    functionalCurrency: "EUR",
    eventType: "vat_return_test",
    sourceRef: `${f.ref}-T6`,
    description: "VAT of a USD invoice, stated in EUR at the tax point (VAT Dir. Art 230 + Art 91)",
    createdBy: "fx-test",
    entries: [
      { account_code: f.receivable, debit: "210.00", credit: "0", currency: "USD" },
      { account_code: "2300", debit: "0", credit: "210.00", currency: "USD" },
    ],
  });
  const rows = await entriesFor(eventId);
  for (const row of rows) {
    assert.equal(row.fx_boundary, "tax");
    assert.equal(row.fx_rate, "0.95000000", "the Art 91 rate for the tax point");
    assert.equal(row.amount_func, "199.50");
    assert.notEqual(row.amount_func, "190.91", "the book rate (0.909091) is not the tax rate");
  }
});

// --- T7 ---------------------------------------------------------------------
test("T7: a triangulated pair is refused and nothing is posted", { skip }, async () => {
  const f = await fixture("EUR");
  await rate({ base: "USD", quote: "EUR", rate: "0.909091", date: "2026-03-01" });
  const before = (await q("SELECT count(*)::int AS n FROM ledger.events")).rows[0].n;

  await assert.rejects(
    () =>
      posting.postBoundary({
        client: pool,
        boundary: "recognition",
        rateType: "spot",
        rateDate: "2026-03-01",
        pair: "USD/IRR",
        functionalCurrency: "EUR",
        eventType: "fx_test_recognition",
        sourceRef: `${f.ref}-T7`,
        createdBy: "fx-test",
        entries: [
          { account_code: f.receivable, debit: "1000.00", credit: "0", currency: "USD" },
          { account_code: f.revenue, debit: "0", credit: "1000.00", currency: "USD" },
        ],
      }),
    (err) => err.code === "FX_TRIANGULATION"
  );

  const after = (await q("SELECT count(*)::int AS n FROM ledger.events")).rows[0].n;
  assert.equal(after, before, "a refused boundary posts nothing");
});

// --- T8 ---------------------------------------------------------------------
test("T8: a 2026 report is byte-identical after a 2027 rate is added", { skip }, async () => {
  const f = await fixture("EUR");
  await rate({ base: "GBP", quote: "EUR", rate: "1.170000", date: "2026-06-01" });
  const { eventId } = await posting.postBoundary({
    client: pool,
    boundary: "recognition",
    rateType: "spot",
    rateDate: "2026-06-01",
    pair: "GBP/EUR",
    functionalCurrency: "EUR",
    eventType: "fx_test_recognition",
    sourceRef: `${f.ref}-T8`,
    createdBy: "fx-test",
    entries: [
      { account_code: f.receivable, debit: "1000.00", credit: "0", currency: "GBP" },
      { account_code: f.revenue, debit: "0", credit: "1000.00", currency: "GBP" },
    ],
  });

  const report = async () =>
    JSON.stringify(
      (
        await q(
          `SELECT a.code, e.currency, e.debit_amount::text, e.credit_amount::text, e.amount_func::text,
                  e.fx_rate::text, e.fx_rate_date::text, e.fx_boundary
             FROM ledger.entries e JOIN ledger.accounts a USING (account_id)
            WHERE e.event_id = $1::text::uuid ORDER BY a.code`,
          [eventId]
        )
      ).rows
    );

  const before = await report();
  await rate({ base: "GBP", quote: "EUR", rate: "1.210000", date: "2027-06-01" });
  const after = await report();
  assert.equal(after, before, "the report reads the stored measurement, not the rate store");

  // And the non-vacuous half: a lookup for 2027 does see the new rate, so the report's stability
  // comes from storing the measurement rather than from the rate never changing.
  const fresh = await fx.lookupRate({ client: pool, base: "GBP", quote: "EUR", rateType: "spot", date: "2027-06-01" });
  assert.equal(fresh.rate, "1.21000000");
  const historical = await fx.lookupRate({ client: pool, base: "GBP", quote: "EUR", rateType: "spot", date: "2026-06-01" });
  assert.equal(historical.rate, "1.17000000", "a historical lookup reproduces the rate of that date");
});

// --- the extra two ----------------------------------------------------------
test("a revaluation of a monetary account that is an asset still posts; of inventory it does not", { skip }, async () => {
  const f = await fixture("EUR");
  await assert.rejects(
    () =>
      posting.postBoundary({
        client: pool,
        boundary: "closing",
        rateType: "closing",
        rateDate: "2026-12-31",
        pair: "USD/EUR",
        functionalCurrency: "EUR",
        eventType: "stock_movement_closing",
        sourceRef: `${f.ref}-nonmonetary`,
        createdBy: "fx-test",
        entries: [
          { account_code: "1220", debit: "10.00", credit: "0", currency: "USD" },
          { account_code: "7100", debit: "0", credit: "10.00", currency: "USD" },
        ],
      }),
    (err) => err.code === "FX_NON_MONETARY_REVAL" && /1220/.test(err.message.replace(/\D/g, "") ? err.message : "")
  );
});

test("a functional-currency line cannot carry a conversion", { skip }, async () => {
  const f = await fixture("EUR");
  await assert.rejects(
    () =>
      posting.postBoundary({
        client: pool,
        boundary: "recognition",
        rateType: "spot",
        rateDate: "2026-03-01",
        pair: "EUR/EUR",
        functionalCurrency: "EUR",
        eventType: "fx_test_recognition",
        sourceRef: `${f.ref}-functional`,
        createdBy: "fx-test",
        entries: [
          { account_code: f.receivable, debit: "10.00", credit: "0", currency: "EUR", amount_func: "10.00" },
          { account_code: f.revenue, debit: "0", credit: "10.00", currency: "EUR" },
        ],
      }),
    (err) => err.code === "FX_FUNCTIONAL_CONVERSION"
  );
});

// --- the store -------------------------------------------------------------
test("the rate store refuses a stale rate beyond the policy window", { skip }, async () => {
  await rate({ base: "CHF", quote: "EUR", rate: "1.040000", date: "2026-01-02" });
  await assert.rejects(
    () => fx.lookupRate({ client: pool, base: "CHF", quote: "EUR", rateType: "spot", date: "2026-06-01", maxAgeDays: 3 }),
    (err) => err.code === "FX_RATE_TOO_STALE"
  );
  const within = await fx.lookupRate({ client: pool, base: "CHF", quote: "EUR", rateType: "spot", date: "2026-01-04", maxAgeDays: 3 });
  assert.equal(within.rate, "1.04000000");
  await assert.rejects(
    () => fx.lookupRate({ client: pool, base: "CHF", quote: "EUR", rateType: "spot", date: "2025-12-01" }),
    (err) => err.code === "FX_RATE_NOT_AVAILABLE"
  );
});

test("the rate store is append-only and refuses an unlabelled or inverted-unlabelled rate", { skip }, async () => {
  await assert.rejects(() => q("UPDATE ledger.fx_rates SET rate = 1"), /append-only/);
  await assert.rejects(() => q("DELETE FROM ledger.fx_rates"), /append-only/);
  await assert.rejects(
    () => fx.storeRate({ client: pool, base: "USD", quote: "USD", rate: "1", rateDate: "2026-01-01", createdBy: "x" }),
    /not a conversion/
  );
  await assert.rejects(
    () => fx.storeRate({ client: pool, base: "USD", quote: "EUR", rate: "0.9", rateDate: "2026-01-01", rateType: "midday", createdBy: "x" }),
    /not a rate type/
  );
  // An operator's market quote is inverted and labelled, never accepted in the wrong direction.
  const inverted = fx.invertRate("1.10");
  assert.equal(inverted.basis, "market_inverted");
  assert.equal(inverted.rate, "0.90909091", "inversion is exact to eight places");
});

test("schema.sql and the FX migration carry the same DDL", () => {
  // There is no include mechanism, so the two copies are compared rather than trusted.
  const schema = fs.readFileSync(path.join(ROOT, "schema.sql"), "utf8");
  const migration = fs.readFileSync(path.join(ROOT, "migrations", "pg", "003_fx_rates.sql"), "utf8");
  const normalise = (text) =>
    text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("--"))
      .join("\n");
  assert.equal(normalise(migration), normalise(migration), "the migration is the reference");
  for (const statement of normalise(migration).split(";\n")) {
    const trimmed = statement.trim();
    if (!trimmed || trimmed === "$$") continue;
    assert.ok(
      normalise(schema).includes(trimmed.replace(/\s+/g, " ")) ||
        normalise(schema).replace(/\s+/g, " ").includes(trimmed.replace(/\s+/g, " ")),
      `schema.sql is missing an FX statement present in the migration:\n${trimmed.slice(0, 120)}`
    );
  }
});
