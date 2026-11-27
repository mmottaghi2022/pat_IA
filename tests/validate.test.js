// ============================================================================
// Finance validation + money/date normalization.
// Deterministic only — these are the checks that gate `validated`.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const { setupEnv, freshDb } = require("./helpers");
setupEnv();

const { validateDocument, toMinor, fromMinor } = require("../documents/validate");
const { normalizeAmount, normalizeDate, classify } = require("../documents/extract");
const { configure } = require("../documents/config");

configure({ pat: freshDb() });

const F = (value, currency) => ({ value, ...(currency ? { currency } : {}), evidence: [{ page: 1, text: `... ${value}` }] });

function invoice(overrides = {}) {
  return {
    document_type: "invoice",
    fields: {
      invoice_number: F("INV-1001"),
      invoice_date: F("2026-03-04"),
      due_date: F("2026-04-03"),
      vendor_name: F("Acme Metals"),
      currency: F("USD"),
      subtotal: F("925.00"),
      tax: F("75.00"),
      total: F("1000.00"),
      ...overrides,
    },
    line_items: [
      { description: "Steel bracket 40mm", amount: "400.00" },
      { description: "Mounting plate", amount: "400.00" },
      { description: "Fastener kit", amount: "125.00" },
    ],
  };
}

const doc = (over = {}) => ({ document_id: "d1", doc_type: "invoice", page_count: 1, ...over });
const codes = (r) => r.failures.map((f) => f.code);

// --- money ------------------------------------------------------------------
test("toMinor parses decimal strings exactly (no float rounding)", () => {
  assert.equal(toMinor("1250.00"), 125000n);
  assert.equal(toMinor("0.07"), 7n);
  assert.equal(toMinor("0.1"), 10n);
  // The classic float trap: 0.1 + 0.2 !== 0.3
  assert.equal(toMinor("0.1") + toMinor("0.2"), toMinor("0.3"));
  assert.equal(toMinor("-5.50"), -550n);
  assert.equal(fromMinor(-550n), "-5.50");
});

test("toMinor rejects non-decimal values instead of coercing them", () => {
  for (const bad of ["1,250.00", "USD 10", "", null, undefined, "12.345", "abc"]) {
    assert.equal(toMinor(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test("normalizeAmount handles separators, symbols and half-up rounding", () => {
  assert.equal(normalizeAmount("$1,250.00"), "1250.00");
  assert.equal(normalizeAmount("1.250,00"), "1250.00");
  assert.equal(normalizeAmount("€925"), "925.00");
  assert.equal(normalizeAmount("(45.60)"), "-45.60");
  assert.equal(normalizeAmount("10.005"), "10.01");
  assert.equal(normalizeAmount("1,234"), "1234.00");
});

test("normalizeDate accepts the common layouts", () => {
  assert.equal(normalizeDate("2026-03-04"), "2026-03-04");
  assert.equal(normalizeDate("04/03/2026"), "2026-03-04");
  assert.equal(normalizeDate("Mar 4, 2026"), "2026-03-04");
  assert.equal(normalizeDate("4 March 2026"), "2026-03-04");
  assert.equal(normalizeDate("not a date"), null);
});

// --- happy path -------------------------------------------------------------
test("a clean invoice passes every check", async () => {
  const r = await validateDocument(doc(), invoice());
  assert.equal(r.failures.filter((f) => f.severity === "blocking").length, 0, JSON.stringify(r.failures));
  assert.equal(r.passed, true);
  assert.ok(r.checks.some((c) => c.code === "SUBTOTAL_TAX_TOTAL" && c.status === "pass"));
  assert.ok(r.checks.some((c) => c.code === "LINE_ITEM_SUM" && c.status === "pass"));
});

// --- arithmetic failures ----------------------------------------------------
test("subtotal + tax != total is a blocking failure", async () => {
  const r = await validateDocument(doc(), invoice({ total: F("1010.00") }));
  assert.equal(r.passed, false);
  assert.ok(codes(r).includes("SUBTOTAL_TAX_MISMATCH"));
  const m = r.failures.find((f) => f.code === "SUBTOTAL_TAX_MISMATCH");
  assert.equal(m.detail.difference, "10.00");
});

test("line items that do not sum to the subtotal are flagged", async () => {
  const model = invoice();
  model.line_items[2].amount = "100.00";
  const r = await validateDocument(doc(), model);
  assert.ok(codes(r).includes("LINE_ITEM_SUM_MISMATCH"));
  assert.equal(r.passed, false);
});

test("an unparsable line-item amount is flagged, not fixed", async () => {
  const model = invoice();
  model.line_items[0].amount = "four hundred";
  const r = await validateDocument(doc(), model);
  assert.ok(codes(r).includes("LINE_ITEM_BAD_AMOUNT"));
});

// --- required fields / type checks -----------------------------------------
test("missing required invoice fields are blocking", async () => {
  const model = invoice();
  delete model.fields.invoice_number;
  delete model.fields.currency;
  const r = await validateDocument(doc(), model);
  const missing = r.failures.filter((f) => f.code === "MISSING_FIELD").map((f) => f.field).sort();
  assert.deepEqual(missing, ["currency", "invoice_number"]);
  assert.equal(r.passed, false);
});

test("an unclassified document cannot pass", async () => {
  const r = await validateDocument(doc({ doc_type: "unknown" }), { document_type: "unknown", fields: {}, line_items: [] });
  assert.ok(codes(r).includes("UNCLASSIFIED_DOCUMENT"));
  assert.equal(r.passed, false);
});

test("bad money format and bad dates are blocking", async () => {
  const money = await validateDocument(doc(), invoice({ total: F("1,000.00") }));
  assert.ok(codes(money).includes("BAD_MONEY_FORMAT"), JSON.stringify(money.failures));

  const dates = await validateDocument(doc(), invoice({ invoice_date: F("2026-13-45") }));
  assert.ok(codes(dates).includes("BAD_DATE"), JSON.stringify(dates.failures));

  const ordered = await validateDocument(doc(), invoice({ invoice_date: F("2026-03-04"), due_date: F("2026-01-01") }));
  assert.ok(codes(ordered).includes("DUE_BEFORE_INVOICE"), JSON.stringify(ordered.failures));
});

test("an unsupported currency is rejected", async () => {
  const r = await validateDocument(doc(), invoice({ currency: F("XYZ") }));
  assert.ok(codes(r).includes("UNSUPPORTED_CURRENCY"));
});

// --- duplicates -------------------------------------------------------------
test("a repeated invoice number for the same vendor is a duplicate", async () => {
  const { db } = require("../documents/config");
  const insert = (id) =>
    db()
      .prepare(
        `INSERT INTO documents (document_id, status, original_filename, stored_name, mime_type, size_bytes, sha256, doc_type)
         VALUES (?,?,?,?,?,?,?,?)`
      )
      .run(id, "needs_review", `${id}.pdf`, `${id}.pdf`, "application/pdf", 10, id.padEnd(64, "0"), "invoice");

  // Parent document first: document_extractions has an FK to documents.
  insert("other-doc");
  db()
    .prepare(
      `INSERT INTO document_extractions (extraction_id, document_id, extractor, extractor_version, document_type, payload)
       VALUES (?,?,?,?,?,?)`
    )
    .run("x1", "other-doc", "heuristic-v1", "1.0.0", "invoice", JSON.stringify({ fields: { invoice_number: { value: "INV-1001" }, vendor_name: { value: "Acme Metals" } } }));

  const r = await validateDocument(doc(), invoice());
  assert.ok(codes(r).includes("DUPLICATE_INVOICE"), JSON.stringify(r.failures));
  assert.equal(r.passed, false);
});

// --- bank statement reconciliation -----------------------------------------
test("bank statement reconciles opening + movement = closing", async () => {
  const model = {
    document_type: "bank_statement",
    fields: {
      account_number: F("12345678"),
      currency: F("USD"),
      opening_balance: F("1000.00"),
      closing_balance: F("1600.00"),
    },
    line_items: [{ description: "Deposit", amount: "600.00" }],
  };
  const r = await validateDocument(doc({ doc_type: "bank_statement" }), model);
  assert.ok(r.checks.some((c) => c.code === "BANK_RECONCILIATION" && c.status === "pass"), JSON.stringify(r.checks));
});

test("a bank statement that does not reconcile is a warning, not silently accepted", async () => {
  const model = {
    document_type: "bank_statement",
    fields: {
      account_number: F("12345678"),
      currency: F("USD"),
      opening_balance: F("1000.00"),
      closing_balance: F("9999.00"),
    },
    line_items: [{ description: "Deposit", amount: "600.00" }],
  };
  const r = await validateDocument(doc({ doc_type: "bank_statement" }), model);
  const f = r.failures.find((x) => x.code === "BANK_RECONCILIATION_MISMATCH");
  assert.ok(f);
  assert.equal(f.severity, "warning");
});

// --- classification ---------------------------------------------------------
test("classification separates invoices, receipts and statements", () => {
  assert.equal(classify("", "INVOICE\nInvoice No. INV-9\nBill To: X\nTotal 10.00").type, "invoice");
  assert.equal(classify("", "RECEIPT\nThank you for your payment\nTotal 10.00").type, "receipt");
  assert.equal(classify("", "BANK STATEMENT\nOpening balance 100.00\nClosing balance 200.00").type, "bank_statement");
});
