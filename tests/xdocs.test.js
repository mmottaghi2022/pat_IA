// ============================================================================
// Xdoc catalog: system defaults, catalog integrity, and double-entry templates.
//
// This is the layer that turns "a PDF arrived" into "an accounting document was
// created". These tests pin the accounting properties, not the plumbing:
//   · every system default exists and is bound to a real workflow
//   · every leg references an account that actually exists in seed.sql
//   · every next_move points at a real type
//   · validated payloads balance; invalid ones are refused, never repaired
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { setupEnv, freshDb } = require("./helpers");
setupEnv();

const documents = require("../documents");
const xdocs = documents.xdocs;
const { ACCOUNT_CODES } = require("../documents/xdoc-catalog");

const pat = freshDb();

// `skills` is created by server.js initDb, not by migrations. Mirror the real
// rows so the workflow binding is tested against the actual skills.
pat.exec(`CREATE TABLE IF NOT EXISTS skills (
  skill_id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT, version INTEGER DEFAULT 1,
  status TEXT DEFAULT 'proposed', steps TEXT DEFAULT '[]', tags TEXT, created_by TEXT,
  approved_by TEXT, created_at TEXT, updated_at TEXT
)`);
pat.prepare("INSERT INTO skills (skill_id, name, version, status, steps) VALUES (?,?,?,?,?)")
  .run("skill-purchase", "Purchase Procedure", 4, "approved", "[]");
pat.prepare("INSERT INTO skills (skill_id, name, version, status, steps) VALUES (?,?,?,?,?)")
  .run("skill-obj", "New Object Approval", 1, "proposed", "[]");
// The catalog declares these two as workflows (XDOC.SALES_ORDER, XDOC.STOCK_COUNT);
// a declared workflow that resolves to nothing is a dangling reference.
for (const [id, name] of [["skill-so", "Sales Order Procedure"], ["skill-count", "Stock Count Procedure"]]) {
  pat.prepare("INSERT INTO skills (skill_id, name, version, status, steps) VALUES (?,?,?,?,?)").run(id, name, 1, "proposed", "[]");
}
documents.configure({ pat });
xdocs.seed(pat);

// --- catalog integrity ------------------------------------------------------
test("the system defaults install idempotently", () => {
  const again = xdocs.seed(pat);
  assert.equal(again.created, 0);
  assert.ok(again.updated >= 95);
  assert.equal(xdocs.list().length, 95);
});

test("all four families are present, with Adoc proving transactions", () => {
  const types = xdocs.list();
  const byFamily = (f) => types.filter((t) => t.family === f);
  assert.equal(byFamily("accounting").length, 31, "28 + self-billed, summary and simplified invoices");
  assert.equal(byFamily("warehouse").length, 8);
  assert.equal(byFamily("operations").length, 12, "5 + sales order, count sheet, origin, payroll input, board resolution, SOA, audit package");
  assert.equal(byFamily("tax").length, 22, "14 + VAT refund, DAC7 and six US filings");
  assert.equal(byFamily("reporting").length, 22, "5 statements + 11 registers + consolidation + FS-06..10");
  // Only Adoc claims to prove a transaction.
  for (const t of byFamily("accounting")) assert.equal(t.proves_transaction, 1, t.type_code);
  for (const t of [...byFamily("warehouse"), ...byFamily("operations"), ...byFamily("tax"), ...byFamily("reporting")]) {
    assert.equal(t.proves_transaction, 0, t.type_code);
  }
});

test("ACCOUNT_CODES matches the chart of accounts exactly (both directions)", () => {
  const seedCodes = new Set();
  const re = /\(\s*'(\d{4})'\s*,/g;
  const seed = fs.readFileSync(path.join(__dirname, "..", "seed.sql"), "utf8");
  let m;
  while ((m = re.exec(seed))) seedCodes.add(m[1]);
  const allow = new Set(Object.keys(ACCOUNT_CODES));
  assert.deepEqual([...seedCodes].filter((c) => !allow.has(c)), [], "a seed account is missing from ACCOUNT_CODES");
  assert.deepEqual([...allow].filter((c) => !seedCodes.has(c)), [], "an allowlisted account does not exist in seed.sql");
});

test("every leg account exists in the chart of accounts (seed.sql)", () => {
  const seed = fs.readFileSync(path.join(__dirname, "..", "seed.sql"), "utf8");
  for (const type of xdocs.list()) {
    for (const leg of xdocs.get(type.type_code).legs) {
      assert.ok(ACCOUNT_CODES[leg.account_code], `${type.type_code} references unknown ${leg.account_code}`);
      assert.ok(seed.includes(`('${leg.account_code}'`), `account ${leg.account_code} is not inserted by seed.sql`);
    }
  }
});

test("every next_move points at a real Xdoc type", () => {
  for (const t of xdocs.list()) {
    if (!t.next_move_type) continue;
    assert.ok(xdocs.get(t.next_move_type), `${t.type_code}.next_move_type -> ${t.next_move_type} does not exist`);
  }
});

test("every declared workflow resolves to a real skill", () => {
  const bound = xdocs.list().filter((t) => t.workflow_skill_id);
  assert.ok(bound.length >= 5, "the purchase and approval skills must be bound");
  for (const t of bound) {
    const wf = xdocs.workflow(t.type_code);
    assert.ok(wf.skill_id, `${t.type_code} binds "${t.workflow_skill_id}" but no such skill exists`);
    assert.ok(wf.step, `${t.type_code} must name the step it fulfils`);
  }
});

// --- Adoc: purchase invoice ------------------------------------------------
const ENV = {
  doc_date: "2026-03-04",
  currency: "USD",
  tax_point_date: "2026-03-04",
  posting_period: "2026-03",
  doc_number: "DOC-2026-0001",
};

const invoicePayload = {
  ...ENV,
  doc_date: "2026-03-04",
  currency: "USD",
  supplier_name: "Acme Metals",
  supplier_tax_id: "US-84-1122334",
  invoice_number: "INV-1001",
  due_date: "2026-04-03",
  net_amount: "925.00",
  tax_amount: "75.00",
  gross_amount: "1000.00",
  po_reference: "PO-2026-0001",
  grn_reference: "GRN-2026-0001",
  line_items: [{ description: "Steel bracket 40mm", quantity: "100", unit_price: "4.00", amount: "400.00" }],
  reverse_charge: "none",
  match_result: "matched",
};

test("a conformant purchase invoice validates and balances", () => {
  const r = xdocs.validate("ADOC.PUR.INVOICE", invoicePayload);
  assert.equal(r.ok, true, JSON.stringify(r.failures));
  assert.equal(r.requires_ledger, true);

  const dr = r.legs.filter((l) => l.side === "debit").reduce((s, l) => s + Number(l.amount), 0);
  const cr = r.legs.filter((l) => l.side === "credit").reduce((s, l) => s + Number(l.amount), 0);
  assert.equal(dr.toFixed(2), "1000.00");
  assert.equal(cr.toFixed(2), "1000.00");
  // Inventory (GRN matched) + input tax → payable
  assert.deepEqual(r.legs.map((l) => `${l.side} ${l.account_code} ${l.amount}`).sort(), [
    "credit 2000 1000.00",
    "debit 2100 925.00",
    "debit 2200 75.00",
  ].sort());
});

test("the invoice chain says what happens next and which workflow it belongs to", () => {
  const r = xdocs.validate("ADOC.PUR.INVOICE", invoicePayload);
  assert.equal(r.next_move.type, "ADOC.PAY.OUT");
  assert.equal(r.next_move.trigger, "hil_required");
  assert.equal(r.workflow.skill_name, "Purchase Procedure");
  assert.match(r.workflow.step, /match invoice to PO and receipt/);
});

test("missing required data is refused, with the standard that requires it", () => {
  const r = xdocs.validate("ADOC.PUR.INVOICE", { ...invoicePayload, supplier_tax_id: undefined, gross_amount: undefined });
  assert.equal(r.ok, false);
  const fields = r.failures.filter((f) => f.field).map((f) => f.field).sort();
  assert.deepEqual(fields, ["gross_amount", "supplier_tax_id"]);
});

test("floats are rejected: money must be a decimal string", () => {
  const r = xdocs.validate("ADOC.PUR.INVOICE", { ...invoicePayload, net_amount: 925.0, tax_amount: 75.0, gross_amount: 1000.0 });
  assert.equal(r.ok, false);
  const amountFailures = r.failures.filter((f) => /decimal STRING/.test(f.message));
  assert.equal(amountFailures.length, 3, JSON.stringify(r.failures));
});

test("an unbalanced template is refused, never silently corrected", () => {
  const r = xdocs.validate("ADOC.PUR.INVOICE", { ...invoicePayload, gross_amount: "1100.00" });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "UNBALANCED_ENTRY"), JSON.stringify(r.failures));
});

// --- Adoc: payment (the user's example) ------------------------------------
test("an outgoing payment debits payables and credits the bank account used", () => {
  const payload = {
    ...ENV,
    doc_date: "2026-03-06",
    currency: "USD",
    payee_name: "Acme Metals",
    bank_account_code: "1002",
    amount: "1000.00",
    value_date: "2026-03-06",
    method: "bank_transfer",
    settles: [{ invoice_number: "INV-1001", amount: "1000.00" }],
  };
  const r = xdocs.validate("ADOC.PAY.OUT", payload);
  assert.equal(r.ok, true, JSON.stringify(r.failures));
  assert.deepEqual(r.legs.map((l) => `${l.side} ${l.account_code}`).sort(), ["credit 1002", "debit 2000"]);
});

test("a payment must say what it settles", () => {
  const r = xdocs.validate("ADOC.PAY.OUT", {
    ...ENV, doc_date: "2026-03-06", currency: "USD", payee_name: "Acme Metals",
    bank_account_code: "1002", amount: "1000.00", value_date: "2026-03-06", method: "bank_transfer",
  });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.field === "settles"));
});

// --- wrdoc: goods receipt ---------------------------------------------------
test("a goods receipt creates inventory and the GRNI liability, and expects an invoice", () => {
  const payload = {
    ...ENV,
    doc_date: "2026-03-02",
    currency: "USD",
    item_id: "11111111-2222-3333-4444-555555555555",
    quantity: "100",
    uom: "EA",
    warehouse_id: "66666666-7777-8888-9999-000000000000",
    received_date: "2026-03-02",
    po_reference: "PO-2026-0001",
    condition: "ok",
    unit_cost: "9.25",
  };
  const r = xdocs.validate("WRDOC.GRN", payload);
  assert.equal(r.ok, true, JSON.stringify(r.failures));
  assert.equal(r.legs.find((l) => l.side === "debit").amount, "925.00", "quantity × unit_cost");
  assert.deepEqual(r.legs.map((l) => `${l.side} ${l.account_code}`).sort(), ["credit 2100", "debit 1200"]);
  assert.equal(r.next_move.type, "ADOC.PUR.INVOICE");
  assert.equal(r.next_move.trigger, "awaiting_external");
});

// --- types that post nothing ------------------------------------------------
test("operations and non-value movements post nothing", () => {
  for (const code of ["XDOC.PO", "XDOC.OBJ.APPROVAL", "XDOC.CONTRACT", "WRDOC.TRANSFER", "ADOC.RECON.BANK"]) {
    const type = xdocs.get(code);
    assert.equal(type.requires_ledger, false, `${code} must not post`);
    assert.deepEqual(type.legs, []);
  }
});

test("a warehouse transfer validates without producing legs", () => {
  const r = xdocs.validate("WRDOC.TRANSFER", {
    ...ENV, doc_date: "2026-03-05",
    currency: "USD",
    item_id: "11111111-2222-3333-4444-555555555555",
    quantity: "10",
    from_warehouse_id: "66666666-7777-8888-9999-000000000000",
    to_warehouse_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    moved_date: "2026-03-05",
  });
  assert.equal(r.ok, true, JSON.stringify(r.failures));
  assert.deepEqual(r.legs, []);
});

test("a journal entry must balance or it is refused", () => {
  const base = { ...ENV, doc_date: "2026-03-31", currency: "USD", description: "FX revaluation", period: "2026-03", reason_code: "fx_revaluation" };
  const balanced = xdocs.validate("ADOC.JRNL.ADJ", { ...base, lines: [{ account_code: "1004", side: "debit", amount: "10.00" }, { account_code: "7100", side: "credit", amount: "10.00" }] });
  assert.equal(balanced.ok, true, JSON.stringify(balanced.failures));

  const unbalanced = xdocs.validate("ADOC.JRNL.ADJ", { ...base, lines: [{ account_code: "1004", side: "debit", amount: "10.00" }, { account_code: "7100", side: "credit", amount: "9.00" }] });
  assert.equal(unbalanced.ok, false);
  assert.ok(unbalanced.failures.some((f) => f.code === "UNBALANCED_JOURNAL"));
});

// --- classification ---------------------------------------------------------
test("a vendor invoice classifies to a purchase invoice, not a sales invoice", () => {
  const candidates = xdocs.classify({
    document_type: "invoice",
    fields: { vendor_name: { value: "Acme Metals" }, invoice_number: { value: "INV-1001" } },
  });
  assert.deepEqual(candidates, ["ADOC.PUR.INVOICE"]);
});

test("a customer invoice classifies to a sales invoice", () => {
  const candidates = xdocs.classify({
    document_type: "invoice",
    fields: { customer_name: { value: "Northwind Co" }, invoice_number: { value: "AR-1" } },
  });
  assert.deepEqual(candidates, ["ADOC.SAL.INVOICE"]);
});

test("a bank statement maps to reconciliation, not to a single ledger document", () => {
  const candidates = xdocs.classify({ document_type: "bank_statement" });
  assert.deepEqual(candidates, ["ADOC.RECON.BANK", "ADOC.PAY.IN", "ADOC.PAY.OUT"]);
});

// --- human edits are protected ---------------------------------------------
test("re-seeding never overwrites a type a human has taken over", () => {
  pat.prepare("UPDATE xdoc_types SET is_system_default = 0, short_name = 'Custom purchase invoice' WHERE type_code = 'ADOC.PUR.INVOICE'").run();
  xdocs.seed(pat);
  assert.equal(xdocs.get("ADOC.PUR.INVOICE").short_name, "Custom purchase invoice");
  pat.prepare("UPDATE xdoc_types SET is_system_default = 1, short_name = 'Purchase invoice' WHERE type_code = 'ADOC.PUR.INVOICE'").run();
  xdocs.seed(pat);
});


// ===========================================================================
// taxdoc family (registry part 10) — declarations, not transactions
// ===========================================================================
const vatReturn = (over = {}) => ({
  ...ENV,
  doc_date: "2026-04-15",
  currency: "USD",
  tax_jurisdiction: "IE",
  vat_id: "IE1234567X",
  period_key: "2026-03",
  period_start: "2026-03-01",
  period_end: "2026-03-31",
  return_type: "standard",
  output_tax_declared: "1000.00",
  input_tax_deductible: "400.00",
  vat_payable: "600.00",
  due_date: "2026-05-31",
  ledger_extract_hash: "extract-2026-03",
  population_count: 42,
  ...over,
});

test("a VAT return nets output against input tax and establishes the payable", () => {
  const r = xdocs.validate("TAXDOC.VAT.RETURN", vatReturn());
  assert.equal(r.ok, true, JSON.stringify(r.failures));
  assert.deepEqual(
    r.legs.map((l) => `${l.side} ${l.account_code} ${l.amount}`).sort(),
    ["credit 2200 400.00", "credit 2400 600.00", "debit 2300 1000.00"].sort()
  );
  const dr = r.legs.filter((l) => l.side === "debit").reduce((s, l) => s + Number(l.amount), 0);
  const cr = r.legs.filter((l) => l.side === "credit").reduce((s, l) => s + Number(l.amount), 0);
  assert.equal(dr.toFixed(2), "1000.00");
  assert.equal(cr.toFixed(2), "1000.00");

  // A return is a declaration about a filed period; paying it is the next document.
  assert.equal(r.next_move.type, "ADOC.PAY.OUT");
  assert.equal(r.next_move.trigger, "hil_required");
});

test("a reclaimable VAT return debits the settlement account instead", () => {
  const r = xdocs.validate("TAXDOC.VAT.RETURN", vatReturn({
    output_tax_declared: "400.00",
    input_tax_deductible: "500.00",
    vat_payable: undefined,
    vat_receivable: "100.00",
  }));
  assert.equal(r.ok, true, JSON.stringify(r.failures));
  assert.deepEqual(
    r.legs.map((l) => `${l.side} ${l.account_code} ${l.amount}`).sort(),
    ["credit 2200 500.00", "debit 2300 400.00", "debit 2400 100.00"].sort()
  );
});

test("a nil return posts nothing and is not a NO_LEGS error", () => {
  const r = xdocs.validate("TAXDOC.VAT.RETURN", vatReturn({
    return_type: "nil",
    output_tax_declared: "0.00",
    input_tax_deductible: "0.00",
    vat_payable: undefined,
  }));
  assert.equal(r.ok, true, JSON.stringify(r.failures));
  assert.deepEqual(r.legs, []);
});

test("an amended return must name the document it corrects", () => {
  const r = xdocs.validate("TAXDOC.VAT.RETURN", vatReturn({ return_type: "amended" }));
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "AMENDED_WITHOUT_ORIGINAL"));
});

test("a return whose figures do not reconcile is refused", () => {
  const r = xdocs.validate("TAXDOC.VAT.RETURN", vatReturn({ vat_payable: "500.00" }));
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "RETURN_DOES_NOT_BALANCE"), JSON.stringify(r.failures));
});

test("a return cannot be payable and reclaimable at once", () => {
  const r = xdocs.validate("TAXDOC.VAT.RETURN", vatReturn({ vat_receivable: "10.00" }));
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "PAYABLE_AND_RECEIVABLE"));
});

test("INVARIANT TAX-1: a taxdoc may never post to a P&L account", () => {
  // Simulate a future catalog edit that breaks the invariant.
  pat.prepare("INSERT INTO xdoc_legs (type_code, leg_no, side, account_code, amount_expr) VALUES ('TAXDOC.VAT.OSS','9','debit','4000','output_tax_declared')").run();
  try {
    const r = xdocs.validate("TAXDOC.VAT.OSS", {
      ...ENV,
      doc_date: "2026-04-15",
      currency: "USD",
      scheme: "union",
      vat_id: "IE1234567X",
      member_state_of_identification: "IE",
      period_key: "2026-03",
      lines: [{ member_state_of_consumption: "FR", goods_value: "100.00", services_value: "0.00", vat_rate: "20.00", vat_due: "20.00" }],
      total_vat_due: "20.00",
      output_tax_declared: "20.00",
      due_date: "2026-05-31",
      ledger_extract_hash: "x",
      population_count: 1,
    });
    assert.equal(r.ok, false);
    assert.ok(r.failures.some((f) => f.code === "TAXDOC_PNL_LEG"), JSON.stringify(r.failures));
  } finally {
    pat.prepare("DELETE FROM xdoc_legs WHERE type_code='TAXDOC.VAT.OSS' AND account_code='4000'").run();
  }
});

test("a declaration that moves no tax balance posts nothing", () => {
  const esl = xdocs.get("TAXDOC.VAT.ESL");
  assert.equal(esl.requires_ledger, false);
  assert.deepEqual(esl.legs, []);

  const r = xdocs.validate("TAXDOC.VAT.ESL", {
    ...ENV,
    doc_date: "2026-04-15",
    currency: "USD",
    vat_id: "IE1234567X",
    period_key: "2026-03",
    lines: [{ customer_vat_id: "FR12345678901", customer_country: "FR", goods_value: "500.00", services_value: "0.00", transfer_value: "0.00", adjustment_amount: "0.00" }],
    total_goods_value: "500.00",
    total_services_value: "0.00",
    due_date: "2026-04-30",
    ledger_extract_hash: "extract-2026-03",
    population_count: 1,
  });
  assert.equal(r.ok, true, JSON.stringify(r.failures));
  assert.deepEqual(r.legs, []);
});

test("an ESL line without the customer's VAT id is refused", () => {
  const r = xdocs.validate("TAXDOC.VAT.ESL", {
    ...ENV,
    doc_date: "2026-04-15", currency: "USD", vat_id: "IE1234567X", period_key: "2026-03",
    lines: [{ customer_country: "FR", goods_value: "500.00", services_value: "0.00" }],
    total_goods_value: "500.00", total_services_value: "0.00",
    due_date: "2026-04-30", ledger_extract_hash: "x", population_count: 1,
  });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "ESL_LINE_WITHOUT_VAT_ID"));
});

test("an Intrastat commodity code must be CN8", () => {
  const base = {
    ...ENV, doc_date: "2026-04-15", currency: "USD", flow: "dispatches", period_key: "2026-03",
    vat_id: "IE1234567X", total_statistical_value: "500.00",
    due_date: "2026-04-30", ledger_extract_hash: "x", population_count: 1,
  };
  const ok = xdocs.validate("TAXDOC.INTRASTAT", { ...base, lines: [{ commodity_code: "73269098", partner_member_state: "FR", statistical_value: "500.00" }] });
  assert.equal(ok.ok, true, JSON.stringify(ok.failures));
  const bad = xdocs.validate("TAXDOC.INTRASTAT", { ...base, lines: [{ commodity_code: "7326", partner_member_state: "FR", statistical_value: "500.00" }] });
  assert.equal(bad.ok, false);
  assert.ok(bad.failures.some((f) => f.code === "INTRASTAT_CN_NOT_8"));
});

test("a taxdoc must be stated in the functional currency", () => {
  const r = xdocs.validate("TAXDOC.VAT.RETURN", vatReturn({ currency: "EUR" }));
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "TAXDOC_FX"));
});

// --- period locks -----------------------------------------------------------
test("filing requires a locked period whose extract hash matches", () => {
  assert.equal(xdocs.checkFilingGate("TAXDOC.VAT.RETURN", { period_key: "2026-02", ledger_extract_hash: "x" }).ok, false);
  assert.ok(xdocs.checkFilingGate("TAXDOC.VAT.RETURN", { period_key: "2026-02" }).failures.some((f) => f.code === "PERIOD_NOT_LOCKED"));

  xdocs.lockPeriod("2026-03", { lockedBy: "Priya Nair", extractHash: "extract-2026-03" });
  assert.equal(xdocs.checkFilingGate("TAXDOC.VAT.RETURN", { period_key: "2026-03", ledger_extract_hash: "extract-2026-03" }).ok, true);

  const mismatch = xdocs.checkFilingGate("TAXDOC.VAT.RETURN", { period_key: "2026-03", ledger_extract_hash: "stale" });
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.failures.some((f) => f.code === "EXTRACT_HASH_MISMATCH"));
  xdocs.unlockPeriod("2026-03");
});

// --- migration 004 upgrade path --------------------------------------------
test("migration 004 preserves a human-owned type's fields and legs", () => {
  const fs = require("fs");
  const path = require("path");
  const Database = require("better-sqlite3");
  const { runMigrations } = require("../migrations");

  const db2 = new Database(":memory:");
  db2.pragma("foreign_keys = ON"); // the trap the registry warns about
  for (const f of ["001_documents.sql", "002_document_search.sql", "003_xdocs.sql"]) {
    db2.exec(fs.readFileSync(path.join(__dirname, "..", "migrations", f), "utf8"));
  }
  db2.pragma("user_version = 3");

  documents.configure({ pat: db2 });
  // Pre-004 the CHECK only allows three families, so seed those only.
  xdocs.seed(db2, { families: ["accounting", "warehouse", "operations"] });

  // A type a human took over, with a field the catalog does not know about.
  db2.prepare("UPDATE xdoc_types SET is_system_default = 0 WHERE type_code = 'ADOC.PUR.INVOICE'").run();
  db2.prepare("INSERT INTO xdoc_fields (type_code, field, data_type, required) VALUES ('ADOC.PUR.INVOICE','custom_field','string',1)").run();

  const before = {
    fields: db2.prepare("SELECT count(*) c FROM xdoc_fields").get().c,
    legs: db2.prepare("SELECT count(*) c FROM xdoc_legs").get().c,
  };

  try {
    const result = runMigrations(db2);
    assert.equal(result.applied[0], "004_taxdocs.sql", "004 must be the next migration after 003");
    assert.ok(result.applied.includes("004_taxdocs.sql"));

    const after = {
      fields: db2.prepare("SELECT count(*) c FROM xdoc_fields").get().c,
      legs: db2.prepare("SELECT count(*) c FROM xdoc_legs").get().c,
    };
    assert.deepEqual(after, before, "the table rebuild must not cascade-delete children");
    assert.ok(db2.prepare("SELECT 1 FROM xdoc_fields WHERE type_code='ADOC.PUR.INVOICE' AND field='custom_field'").get());

    // The new family is accepted by the rebuilt CHECK, and seeding works.
    // (`reporting` arrives in 006, so it is excluded here on purpose.)
    const seeded = xdocs.seed(db2, { families: ["accounting", "warehouse", "operations", "tax"] });
    // Every tax-family type in the catalog is new at 004, however many that is:
    // the assertion is that seeding adds them all and the CHECK accepted them.
    const taxTypes = Object.values(require("../documents/xdoc-catalog").CATALOG).filter((t) => t.family === "tax").length;
    assert.equal(seeded.created, taxTypes, "all tax-family types are new at this migration");
    assert.equal(db2.prepare("SELECT count(*) c FROM xdoc_types WHERE family='tax'").get().c, taxTypes);
  } finally {
    // Always restore the shared handle: a failed assertion must not leave the
    // rest of the file validating against this throwaway database.
    documents.configure({ pat });
  }
});

// ===========================================================================
// M2 — envelope integrity (registry §7 field-level defects)
// ===========================================================================

test("REGRESSION: every type inherits the COMMON envelope", () => {
  // The TYPE() helper used to compose fields before spreading the type, so the
  // whole envelope was silently dropped for every type that declared fields —
  // i.e. all of them. doc_date and currency were never actually required.
  const required = ["doc_date", "currency", "doc_number", "posting_period", "tax_point_date", "fx_rate", "fx_rate_date", "document_hash", "reverses_id", "approved_by"];
  for (const t of xdocs.list()) {
    const names = xdocs.get(t.type_code).fields.map((f) => f.field);
    for (const f of required) assert.ok(names.includes(f), `${t.type_code} lost envelope field ${f}`);
  }
});

test("an Adoc without its tax point is refused", () => {
  const { tax_point_date, ...withoutTaxPoint } = invoicePayload;
  void tax_point_date;
  const r = xdocs.validate("ADOC.PUR.INVOICE", withoutTaxPoint);
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((x) => x.code === "MISSING_ENVELOPE_FIELD" && x.field === "tax_point_date"), JSON.stringify(r.failures));
});

test("a warehouse movement needs a posting period and a number, not a tax point", () => {
  const grn = {
    doc_date: "2026-03-02", currency: "USD", posting_period: "2026-03", doc_number: "GRN-2026-0001",
    item_id: "11111111-2222-3333-4444-555555555555", quantity: "1", uom: "EA",
    warehouse_id: "66666666-7777-8888-9999-000000000000", received_date: "2026-03-02",
    po_reference: "PO-1", condition: "ok", unit_cost: "9.25",
  };
  const r = xdocs.validate("WRDOC.GRN", grn);
  assert.equal(r.ok, true, JSON.stringify(r.failures));
});

test("a foreign-currency document without a rate and rate date is unverifiable", () => {
  const r = xdocs.validate("ADOC.PUR.INVOICE", { ...invoicePayload, currency: "EUR" });
  assert.equal(r.ok, false);
  const codes = r.failures.filter((f) => f.code === "FX_RATE_MISSING").map((f) => f.field).sort();
  assert.deepEqual(codes, ["fx_rate", "fx_rate_date"]);

  // A rate alone is no longer enough: FX-3 requires the type and the source, and FX-1 requires
  // the pair to name the document's currency against the functional one.
  const unlabelled = xdocs.validate("ADOC.PUR.INVOICE", { ...invoicePayload, currency: "EUR", fx_rate: "1.0850", fx_rate_date: "2026-03-04" });
  assert.equal(unlabelled.ok, false);
  assert.deepEqual(
    unlabelled.failures.map((f) => f.code).sort(),
    ["FX_RATE_SOURCE_MISSING", "FX_RATE_TYPE_MISSING"],
    JSON.stringify(unlabelled.failures)
  );

  const labelled = xdocs.validate("ADOC.PUR.INVOICE", {
    ...invoicePayload, currency: "EUR", fx_rate: "1.0850", fx_rate_date: "2026-03-04",
    fx_rate_type: "spot", fx_rate_source: "ecb", fx_pair: "EUR/USD",
  });
  assert.equal(labelled.ok, true, JSON.stringify(labelled.failures));
});

test("a pair that names a third currency is triangulation, and is refused", () => {
  const r = xdocs.validate("ADOC.PUR.INVOICE", {
    ...invoicePayload, currency: "EUR", fx_rate: "1.0850", fx_rate_date: "2026-03-04",
    fx_rate_type: "spot", fx_rate_source: "manual", fx_pair: "USD/IRR",
  });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "FX_TRIANGULATION"), JSON.stringify(r.failures));
});

test("the tax point must fall inside the posting period", () => {
  const r = xdocs.validate("ADOC.PUR.INVOICE", { ...invoicePayload, posting_period: "2026-04" });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "TAX_POINT_OUTSIDE_PERIOD"), JSON.stringify(r.failures));
});

test("a document hash must be a SHA-256 digest, and is computed canonically", () => {
  const bad = xdocs.validate("ADOC.PUR.INVOICE", { ...invoicePayload, document_hash: "not-a-hash" });
  assert.equal(bad.ok, false);
  assert.ok(bad.failures.some((f) => f.code === "HASH_FORMAT"));

  const h1 = xdocs.computeDocumentHash({ a: 1, b: 2 });
  const h2 = xdocs.computeDocumentHash({ b: 2, a: 1 });
  assert.equal(h1, h2, "key order must not change the hash");
  assert.equal(h1.length, 64);
  assert.notEqual(h1, xdocs.computeDocumentHash({ a: 1, b: 3 }));
  // Excluded from its own hash, so setting it cannot change it.
  assert.equal(xdocs.computeDocumentHash({ a: 1, b: 2, document_hash: "x" }), h1);

  const ok = xdocs.validate("ADOC.PUR.INVOICE", { ...invoicePayload, document_hash: h1 });
  assert.equal(ok.ok, true, JSON.stringify(ok.failures));
});

test("a correction without the document it corrects is refused", () => {
  const creditNote = {
    ...ENV, doc_date: "2026-03-10", currency: "USD",
    customer_name: "Northwind Co", original_invoice_number: "AR-1",
    reason: "return", net_amount: "100.00", tax_amount: "8.00", gross_amount: "108.00",
  };
  const missing = xdocs.validate("ADOC.SAL.CREDIT_NOTE", creditNote);
  assert.equal(missing.ok, false);
  assert.ok(missing.failures.some((f) => f.field === "corrects_invoice_id"), JSON.stringify(missing.failures));

  const fixed = xdocs.validate("ADOC.SAL.CREDIT_NOTE", { ...creditNote, corrects_invoice_id: "ADOC.SAL.INVOICE:AR-1" });
  assert.equal(fixed.ok, true, JSON.stringify(fixed.failures));
});

test("a journal must state why it exists", () => {
  const { reason_code, ...withoutReason } = { ...ENV, doc_date: "2026-03-31", currency: "USD", description: "x", period: "2026-03", reason_code: "accrual", lines: [] };
  void reason_code;
  const r = xdocs.validate("ADOC.JRNL.ADJ", { ...withoutReason, lines: [{ account_code: "1004", side: "debit", amount: "1.00" }, { account_code: "7100", side: "credit", amount: "1.00" }] });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.field === "reason_code"), JSON.stringify(r.failures));
});

test("a sales invoice carries the Art 226 / ViDA category and buyer reference", () => {
  const fields = xdocs.get("ADOC.SAL.INVOICE").fields.map((f) => f.field);
  for (const f of ["vat_category_code", "buyer_reference", "exemption_reason"]) assert.ok(fields.includes(f), f);
  const required = xdocs.get("ADOC.SAL.INVOICE").fields.filter((f) => f.required).map((f) => f.field);
  assert.ok(required.includes("vat_category_code"));
  assert.ok(required.includes("buyer_reference"));
});


// ===========================================================================
// M3 — the statutory types (payroll, fixed assets, IFRS 15/16, WHT,
// intercompany, valuation, reconciliations) and their arithmetic rules
// ===========================================================================
const E3 = { ...ENV };

const M3_CASES = {
  "ADOC.PAY.ROLL": {
    ...E3, gross_wages: "5000.00", employer_contributions: "800.00", income_tax_withheld: "900.00",
    social_total: "700.00", net_pay: "4200.00", employee_count: 12, pay_date: "2026-03-28",
  },
  "ADOC.FA.CAPITALISE": {
    ...E3, asset_id: "FA-1", description: "Forklift", cost: "12000.00",
    capitalisation_date: "2026-03-01", settlement: "cash", useful_life_months: 60,
  },
  "ADOC.FA.DEPRECIATION": {
    ...ENV, tax_point_date: undefined, asset_id: "FA-1", depreciation_amount: "200.00",
    method: "straight_line", useful_life_months: 60, accumulated_after: "200.00",
  },
  "ADOC.FA.DISPOSAL": {
    ...E3, asset_id: "FA-1", cost: "12000.00", accumulated_depreciation: "9000.00",
    proceeds: "3500.00", result: "gain", result_amount: "500.00", settlement: "cash", disposal_date: "2026-03-20",
  },
  "ADOC.REV.CONTRACT": {
    ...E3, contract_id: "C-1", performance_obligation: "delivery", scenario: "recognise",
    amount: "1000.00", contract_balance_after: "4000.00",
  },
  "ADOC.LEASE.RECOGNITION": {
    ...ENV, tax_point_date: undefined, lease_id: "L-1", commencement_date: "2026-03-01",
    term_months: 36, rou_asset_value: "30000.00", lease_liability_value: "30000.00", discount_rate: "6.00",
  },
  "ADOC.LEASE.PAYMENT": {
    ...E3, lease_id: "L-1", payment_amount: "1000.00", interest_component: "250.00",
    principal_component: "750.00", payment_date: "2026-03-31",
  },
  "ADOC.WHT": {
    ...ENV, tax_point_date: undefined, payee_name: "Acme Metals", tax_jurisdiction: "US",
    regime: "domestic", gross_amount: "1000.00", wht_rate: "15.00", wht_amount: "150.00", payment_ref: "PAY-1",
  },
  "ADOC.INTERCO.INVOICE": {
    ...E3, direction: "outgoing", counterparty_entity: "Pat EU", net_amount: "2000.00",
    tax_amount: "400.00", gross_amount: "2400.00", interco_agreement_ref: "ICA-1",
  },
  "ADOC.STOCK.VALUATION": {
    ...ENV, tax_point_date: undefined, item_id: "11111111-2222-3333-4444-555555555555", quantity: "10",
    carrying_value: "1500.00", nrv_value: "1000.00", write_down_amount: "500.00",
    valuation_method: "fifo", inventory_account_code: "1220",
  },
  "ADOC.RECON.SUBLEDGER": {
    ...ENV, tax_point_date: undefined, subledger: "AP", control_account_code: "2000",
    subledger_balance: "10000.00", control_balance: "10000.00", difference: "0.00",
    reconciliation_date: "2026-03-31",
  },
  "ADOC.RECON.VAT": {
    ...ENV, tax_point_date: undefined, vat_return_amount: "600.00", gl_2300_movement: "1000.00",
    gl_2200_movement: "400.00", difference: "0.00",
  },
  "ADOC.CUSTOMS.IMPORT": {
    ...E3, customs_declaration_ref: "MRN123", customs_office: "Rotterdam",
    declaration_date: "2026-03-10", goods_value: "10000.00", duty_amount: "350.00",
    import_vat_amount: "2000.00", import_vat_settlement: "postponed", purchase_invoice_ref: "AP-INV-1",
  },
  "ADOC.FX.REVAL": {
    ...ENV, tax_point_date: undefined, monetary_account_code: "1004", foreign_currency: "EUR",
    foreign_amount: "25000.00", closing_rate: "1.1500", carrying_amount: "27500.00",
    revalued_amount: "28750.00", direction: "gain", gain_loss: "1250.00",
    // A closing revaluation is measured at the closing rate and is unrealised by construction.
    fx_rate_type: "closing", fx_realised: 0,
  },
};

for (const [type, payload] of Object.entries(M3_CASES)) {
  test(`${type} posts a balanced entry`, () => {
    const r = xdocs.validate(type, payload);
    assert.equal(r.ok, true, JSON.stringify(r.failures));
    const dr = r.legs.filter((l) => l.side === "debit").reduce((s, l) => s + Number(l.amount), 0);
    const cr = r.legs.filter((l) => l.side === "credit").reduce((s, l) => s + Number(l.amount), 0);
    assert.equal(dr.toFixed(2), cr.toFixed(2), `${type} does not balance: ${JSON.stringify(r.legs)}`);
  });
}

test("payroll that does not add up is refused", () => {
  const r = xdocs.validate("ADOC.PAY.ROLL", { ...M3_CASES["ADOC.PAY.ROLL"], net_pay: "4300.00" });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "PAYROLL_DOES_NOT_BALANCE"), JSON.stringify(r.failures));
});

test("a disposal whose gain disagrees with its proceeds is refused", () => {
  const r = xdocs.validate("ADOC.FA.DISPOSAL", { ...M3_CASES["ADOC.FA.DISPOSAL"], result_amount: "900.00" });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "FA_DISPOSAL_DOES_NOT_BALANCE"));
});

test("a lease whose ROU asset and liability differ is refused", () => {
  const r = xdocs.validate("ADOC.LEASE.RECOGNITION", { ...M3_CASES["ADOC.LEASE.RECOGNITION"], lease_liability_value: "29000.00" });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "LEASE_DOES_NOT_BALANCE"));
});

test("a lease payment split that does not add to the payment is refused", () => {
  const r = xdocs.validate("ADOC.LEASE.PAYMENT", { ...M3_CASES["ADOC.LEASE.PAYMENT"], principal_component: "700.00" });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "LEASE_PAYMENT_DOES_NOT_SPLIT"));
});

test("a sub-ledger that does not reconcile cannot be recorded as reconciled", () => {
  const r = xdocs.validate("ADOC.RECON.SUBLEDGER", {
    ...M3_CASES["ADOC.RECON.SUBLEDGER"], subledger_balance: "10250.00", difference: "250.00",
  });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "SUBLEDGER_NOT_RECONCILED"));

  // A misstated difference is a different failure again.
  const mis = xdocs.validate("ADOC.RECON.SUBLEDGER", { ...M3_CASES["ADOC.RECON.SUBLEDGER"], difference: "10.00" });
  assert.ok(mis.failures.some((f) => f.code === "SUBLEDGER_DIFFERENCE_MISSTATED"));
});

test("a VAT reconciliation that disagrees with the GL blocks the return", () => {
  const r = xdocs.validate("ADOC.RECON.VAT", {
    ...M3_CASES["ADOC.RECON.VAT"], vat_return_amount: "650.00", difference: "50.00",
  });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "VAT_RECON_MISMATCH"));
});

test("an intercompany invoice balances in both directions", () => {
  const out = xdocs.validate("ADOC.INTERCO.INVOICE", M3_CASES["ADOC.INTERCO.INVOICE"]);
  assert.equal(out.ok, true, JSON.stringify(out.failures));
  assert.deepEqual(out.legs.map((l) => `${l.side} ${l.account_code}`).sort(), ["credit 2300", "credit 4000", "debit 1310"]);

  const inc = xdocs.validate("ADOC.INTERCO.INVOICE", { ...M3_CASES["ADOC.INTERCO.INVOICE"], direction: "incoming" });
  assert.equal(inc.ok, true, JSON.stringify(inc.failures));
  assert.deepEqual(inc.legs.map((l) => `${l.side} ${l.account_code}`).sort(), ["credit 2060", "debit 1200", "debit 2200"]);
});

test("customs capitalises duty into inventory and never double-counts the goods", () => {
  const postponed = xdocs.validate("ADOC.CUSTOMS.IMPORT", M3_CASES["ADOC.CUSTOMS.IMPORT"]);
  assert.equal(postponed.ok, true, JSON.stringify(postponed.failures));
  // duty -> inventory, import VAT -> receivable, self-assessed to output tax, duty -> payable
  assert.deepEqual(postponed.legs.map((l) => `${l.side} ${l.account_code} ${l.amount}`).sort(), [
    "credit 2000 350.00", "credit 2300 2000.00", "debit 1200 350.00", "debit 2200 2000.00",
  ].sort());
  const inventoryLegs = postponed.legs.filter((l) => l.account_code === "1200");
  assert.equal(inventoryLegs.length, 1, "goods themselves come from the purchase invoice, not here");

  const paid = xdocs.validate("ADOC.CUSTOMS.IMPORT", { ...M3_CASES["ADOC.CUSTOMS.IMPORT"], import_vat_settlement: "paid_at_import" });
  assert.equal(paid.ok, true, JSON.stringify(paid.failures));
  assert.equal(paid.legs.find((l) => l.account_code === "2000").amount, "2350.00", "duty + VAT settled with the broker");
});

test("an FX revaluation books the gain or loss against 7100 in both directions", () => {
  const gain = xdocs.validate("ADOC.FX.REVAL", M3_CASES["ADOC.FX.REVAL"]);
  assert.equal(gain.ok, true, JSON.stringify(gain.failures));
  assert.deepEqual(gain.legs.map((l) => `${l.side} ${l.account_code}`).sort(), ["credit 7100", "debit 1004"]);

  const loss = xdocs.validate("ADOC.FX.REVAL", { ...M3_CASES["ADOC.FX.REVAL"], direction: "loss" });
  assert.equal(loss.ok, true, JSON.stringify(loss.failures));
  assert.deepEqual(loss.legs.map((l) => `${l.side} ${l.account_code}`).sort(), ["credit 1004", "debit 7100"]);
});

test("wht on a payment reclassifies the withheld tax to its liability", () => {
  const r = xdocs.validate("ADOC.WHT", M3_CASES["ADOC.WHT"]);
  assert.deepEqual(r.legs.map((l) => `${l.side} ${l.account_code}`).sort(), ["credit 2420", "debit 2000"]);
  assert.equal(r.next_move.type, "TAXDOC.WHT.DECLARATION");
});


// ===========================================================================
// The last Layer-2 gaps and the provision documents (BE-05, BE-15, GL-10, GL-11)
// ===========================================================================
const VAT_LINE = (over = {}) => ({
  reference: "CN-1", original_invoice_ref: "AR-INV-1", tax_point_date: "2026-03-20",
  customer: "Northwind Co", vat_category_code: "S", rate: "20.00",
  base_amount: "100.00", tax_amount: "20.00", ...over,
});

test("the sales returns register refuses a credit note that names no invoice", () => {
  const base = {
    ...ENV, entity: "Pat Industries", vat_id: "IE1",
    lines: [VAT_LINE()], totals: { base_amount: "100.00", tax_amount: "20.00" },
    gl_tax_account_code: "2300", gl_tax_movement: "20.00",
  };
  assert.equal(xdocs.validate("REG.SALES.RETURNS", base).ok, true);

  const orphan = xdocs.validate("REG.SALES.RETURNS", { ...base, lines: [VAT_LINE({ original_invoice_ref: undefined })] });
  assert.equal(orphan.ok, false);
  assert.ok(orphan.failures.some((f) => f.code === "RETURNS_WITHOUT_ORIGINAL"), JSON.stringify(orphan.failures));
});

test("the tax register ties current tax to taxable profit and the ETR to the total", () => {
  const base = {
    ...ENV, entity: "Pat Industries", jurisdiction: "IE",
    profit_before_tax: "10000.00", taxable_profit: "9000.00", statutory_rate: "12.50",
    current_tax_expense: "1125.00", deferred_tax_expense: "100.00", total_tax_expense: "1225.00",
    effective_tax_rate: "12.25",
  };
  const ok = xdocs.validate("REG.TAX", base);
  assert.equal(ok.ok, true, JSON.stringify(ok.failures));

  const badCurrent = xdocs.validate("REG.TAX", { ...base, current_tax_expense: "1000.00", total_tax_expense: "1100.00" });
  assert.ok(badCurrent.failures.some((f) => f.code === "CURRENT_TAX_MISMATCH"), JSON.stringify(badCurrent.failures));

  const badTotal = xdocs.validate("REG.TAX", { ...base, total_tax_expense: "1200.00" });
  assert.ok(badTotal.failures.some((f) => f.code === "TOTAL_TAX_MISMATCH"), JSON.stringify(badTotal.failures));

  const badEtr = xdocs.validate("REG.TAX", { ...base, effective_tax_rate: "15.00" });
  assert.ok(badEtr.failures.some((f) => f.code === "ETR_MISMATCH"), JSON.stringify(badEtr.failures));
});

test("a loss year does not get a meaningless ETR assertion", () => {
  const r = xdocs.validate("REG.TAX", {
    ...ENV, entity: "Pat", jurisdiction: "IE",
    profit_before_tax: "-5000.00", taxable_profit: "0.00", statutory_rate: "12.50",
    current_tax_expense: "0.00", deferred_tax_expense: "0.00", total_tax_expense: "0.00",
    effective_tax_rate: "0.00",
  });
  assert.equal(r.ok, true, JSON.stringify(r.failures));
});

test("the ECL allowance must roll from opening to closing", () => {
  const base = {
    ...ENV, tax_point_date: undefined, as_of_date: "2026-03-31", method: "simplified_matrix",
    receivables_total: "100000.00", allowance_opening: "1000.00", direction: "charge",
    amount: "250.00", allowance_closing: "1250.00",
  };
  const charge = xdocs.validate("ADOC.ECL.PROVISION", base);
  assert.equal(charge.ok, true, JSON.stringify(charge.failures));
  assert.deepEqual(charge.legs.map((l) => `${l.side} ${l.account_code}`).sort(), ["credit 1130", "debit 6400"]);

  const release = xdocs.validate("ADOC.ECL.PROVISION", { ...base, direction: "release", allowance_closing: "750.00" });
  assert.equal(release.ok, true, JSON.stringify(release.failures));
  assert.deepEqual(release.legs.map((l) => `${l.side} ${l.account_code}`).sort(), ["credit 6400", "debit 1130"]);

  const broken = xdocs.validate("ADOC.ECL.PROVISION", { ...base, allowance_closing: "9000.00" });
  assert.equal(broken.ok, false);
  assert.ok(broken.failures.some((f) => f.code === "ECL_ALLOWANCE_DOES_NOT_ROLL"));
});

test("a provision must roll forward, and utilisation pays cash not the P&L", () => {
  const base = {
    ...ENV, tax_point_date: undefined, provision_type: "warranty",
    opening_balance: "5000.00", charge_for_period: "1200.00", unwinding_of_discount: "50.00",
    utilised: "800.00", released: "100.00", closing_balance: "5350.00", due_within_12_months: "2000.00",
  };
  const ok = xdocs.validate("ADOC.PROVISION", base);
  assert.equal(ok.ok, true, JSON.stringify(ok.failures));
  const accounts = ok.legs.map((l) => `${l.side} ${l.account_code}`);
  assert.ok(accounts.includes("debit 2450"), "utilisation reduces the liability");
  assert.ok(accounts.includes("credit 1002"), "utilisation settles in cash, it does not hit the P&L again");

  const broken = xdocs.validate("ADOC.PROVISION", { ...base, closing_balance: "9999.00" });
  assert.equal(broken.ok, false);
  const f = broken.failures.find((x) => x.code === "PROVISION_DOES_NOT_ROLL");
  assert.ok(f, JSON.stringify(broken.failures));
  assert.match(f.message, /opening 5000\.00 \+ charge 1200\.00/);
});


// ===========================================================================
// GL-09 impairment and GL-13 period close
// ===========================================================================
const IMPAIR = {
  ...ENV, asset_id: "FA-1", asset_description: "Forklift", asset_class: "ppe",
  carrying_amount: "12000.00", recoverable_amount: "9000.00", method: "value_in_use",
  discount_rate: "8.00", direction: "impairment", impairment_loss: "3000.00",
};

test("an impairment writes the asset down by exactly the shortfall", () => {
  const r = xdocs.validate("ADOC.IMPAIRMENT", IMPAIR);
  assert.equal(r.ok, true, JSON.stringify(r.failures));
  assert.deepEqual(r.legs.map((l) => `${l.side} ${l.account_code}`).sort(), ["credit 1690", "debit 6600"]);

  const wrong = xdocs.validate("ADOC.IMPAIRMENT", { ...IMPAIR, impairment_loss: "2500.00" });
  assert.equal(wrong.ok, false);
  assert.ok(wrong.failures.some((f) => f.code === "IMPAIRMENT_DOES_NOT_ARISE"));
});

test("you cannot impair an asset that is worth more than its carrying amount", () => {
  const r = xdocs.validate("ADOC.IMPAIRMENT", { ...IMPAIR, recoverable_amount: "15000.00" });
  assert.equal(r.ok, false);
  assert.match(r.failures.find((f) => f.code === "IMPAIRMENT_DOES_NOT_ARISE").message, /nothing to impair/);
});

test("goodwill impairment can never be reversed (IAS 36.124)", () => {
  const reversal = {
    ...IMPAIR, asset_class: "goodwill", direction: "reversal", impairment_loss: "1000.00", prior_impairment: "3000.00",
  };
  const r = xdocs.validate("ADOC.IMPAIRMENT", reversal);
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "GOODWILL_REVERSAL_PROHIBITED"), JSON.stringify(r.failures));

  // The same reversal on a normal asset is allowed, and reverses the legs.
  const ppe = xdocs.validate("ADOC.IMPAIRMENT", { ...reversal, asset_class: "ppe" });
  assert.equal(ppe.ok, true, JSON.stringify(ppe.failures));
  assert.deepEqual(ppe.legs.map((l) => `${l.side} ${l.account_code}`).sort(), ["credit 6600", "debit 1690"]);
});

test("a reversal cannot exceed the cumulative prior impairment", () => {
  const r = xdocs.validate("ADOC.IMPAIRMENT", {
    ...IMPAIR, direction: "reversal", impairment_loss: "5000.00", prior_impairment: "3000.00",
  });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "REVERSAL_EXCEEDS_PRIOR_IMPAIRMENT"));

  const none = xdocs.validate("ADOC.IMPAIRMENT", { ...IMPAIR, direction: "reversal", impairment_loss: "100.00" });
  assert.ok(none.failures.some((f) => f.code === "REVERSAL_WITHOUT_PRIOR_IMPAIRMENT"));
});

// --- period close -----------------------------------------------------------
const checklist = (open = 0) => [
  { item: "Bank reconciliations signed off", owner: "Priya Nair", status: "done" },
  { item: "Sub-ledger to control reconciled", owner: "Priya Nair", status: "done" },
  ...Array.from({ length: open }, (_, i) => ({ item: `Open item ${i + 1}`, owner: "Priya Nair", status: "open" })),
];

const closeDoc = (over = {}) => ({
  doc_date: "2026-04-01", currency: "USD", posting_period: "2026-03", doc_number: "CLOSE-2026-03",
  entity: "Pat Industries", checklist: checklist(), open_items: 0, waived_items: 0,
  trial_balance_hash: "a".repeat(64), ...over,
});

test("a clean checklist closes the period", () => {
  const r = xdocs.validate("XDOC.PERIOD.CLOSE", closeDoc());
  assert.equal(r.ok, true, JSON.stringify(r.failures));
});

test("a period cannot be closed with items still open", () => {
  const r = xdocs.validate("XDOC.PERIOD.CLOSE", closeDoc({ checklist: checklist(2), open_items: 2 }));
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "CLOSE_WITH_OPEN_ITEMS"));
});

test("a close must name the extract it was performed against", () => {
  const r = xdocs.validate("XDOC.PERIOD.CLOSE", closeDoc({ trial_balance_hash: undefined }));
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "CLOSE_WITHOUT_TRIAL_BALANCE"));
});

test("a waiver needs a named approver, and the count must match the rows", () => {
  const waived = [{ item: "Accrual not booked", owner: "Priya Nair", status: "waived" }];
  const noApprover = xdocs.validate("XDOC.PERIOD.CLOSE", closeDoc({ checklist: waived, waived_items: 1 }));
  assert.equal(noApprover.ok, false);
  assert.ok(noApprover.failures.some((f) => f.code === "CLOSE_WAIVED_WITHOUT_APPROVAL"));

  const ok = xdocs.validate("XDOC.PERIOD.CLOSE", closeDoc({ checklist: waived, waived_items: 1, approved_by: "Alex Morgan" }));
  assert.equal(ok.ok, true, JSON.stringify(ok.failures));

  const miscounted = xdocs.validate("XDOC.PERIOD.CLOSE", closeDoc({ checklist: checklist(1), open_items: 0 }));
  assert.equal(miscounted.ok, false);
  assert.ok(miscounted.failures.some((f) => f.code === "CLOSE_ITEM_COUNT_MISMATCH" || f.code === "CLOSE_WITH_OPEN_ITEMS"));
});

test("close_period refuses while items are open, then locks the period", async () => {
  const tools = documents.tools;
  const hash = "b".repeat(64);

  const refused = await tools.run("close_period", {
    period_key: "2026-05", checklist: checklist(1), trial_balance_hash: hash,
  });
  assert.equal(refused.success, false);
  assert.equal(refused.code, "CLOSE_REFUSED");
  assert.equal(refused.locked, false);
  assert.ok(refused.failures.some((f) => f.code === "CLOSE_WITH_OPEN_ITEMS"));
  assert.equal(xdocs.getPeriodLock("2026-05"), null, "a refused close must not lock anything");

  const ok = await tools.run("close_period", {
    period_key: "2026-05", checklist: checklist(), trial_balance_hash: hash, approved_by: "Priya Nair",
  });
  assert.equal(ok.success, true, JSON.stringify(ok));
  assert.equal(ok.locked, true);
  assert.equal(xdocs.getPeriodLock("2026-05").extract_hash, hash);

  // The lock is what makes a filing checkable.
  assert.equal(xdocs.checkFilingGate("TAXDOC.VAT.RETURN", { period_key: "2026-05", ledger_extract_hash: hash }).ok, true);
  const stale = xdocs.checkFilingGate("TAXDOC.VAT.RETURN", { period_key: "2026-05", ledger_extract_hash: "c".repeat(64) });
  assert.ok(stale.failures.some((f) => f.code === "EXTRACT_HASH_MISMATCH"));

  // Re-closing against a different extract is refused rather than silently relocked.
  const relock = await tools.run("close_period", {
    period_key: "2026-05", checklist: checklist(), trial_balance_hash: "c".repeat(64),
  });
  assert.equal(relock.success, false);
  assert.equal(relock.code, "PERIOD_ALREADY_LOCKED");

  xdocs.unlockPeriod("2026-05");
});


// ===========================================================================
// The two filings that are INPUTS to other filings (TX-US-01, TX-US-13)
// ===========================================================================
const PAYEE = {
  ...ENV, tax_point_date: undefined, doc_number: "PAYEE-2026-001",
  payee_name: "Acme Metals", payee_type: "us_business", form_code: "W9",
  tin: "84-1122334", tin_type: "ein", tax_residence_country: "US", chapter: "na",
  backup_withholding: "no", withholding_required: "no",
  certified_at: "2026-01-10", expires_at: "2029-01-10",
};

test("a clean W-9 records a payee that does not need withholding", () => {
  const r = xdocs.validate("TAXDOC.PAYEE.STATUS", PAYEE);
  assert.equal(r.ok, true, JSON.stringify(r.failures));
  assert.deepEqual(r.legs, []);
});

test("a W-9 without a TIN forces the backup-withholding flag", () => {
  const r = xdocs.validate("TAXDOC.PAYEE.STATUS", { ...PAYEE, tin: undefined, tin_type: "none" });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "BACKUP_WITHHOLDING_NOT_FLAGGED"), JSON.stringify(r.failures));

  // Declaring it is enough — the point is the decision, not the absence.
  const ok = xdocs.validate("TAXDOC.PAYEE.STATUS", { ...PAYEE, tin: undefined, tin_type: "none", backup_withholding: "yes", withholding_required: "yes" });
  assert.equal(ok.ok, true, JSON.stringify(ok.failures));
});

test("a W-8 must determine its chapter", () => {
  const w8 = { ...PAYEE, form_code: "W8BEN", payee_type: "foreign_individual", tax_residence_country: "IE", chapter: "3", tin: "IE1234567X", tin_type: "foreign_tin", expires_at: "2029-12-31" };
  assert.equal(xdocs.validate("TAXDOC.PAYEE.STATUS", w8).ok, true);

  const undecided = xdocs.validate("TAXDOC.PAYEE.STATUS", { ...w8, chapter: "na" });
  assert.equal(undecided.ok, false);
  assert.ok(undecided.failures.some((f) => f.code === "CHAPTER_NOT_DETERMINED"));
});

test("a treaty rate needs a treaty country and cannot exceed 30%", () => {
  const w8 = { ...PAYEE, form_code: "W8BEN", payee_type: "foreign_entity", tax_residence_country: "IE", chapter: "3", tin: "IE1", tin_type: "foreign_tin", treaty_rate: "15.00" };

  const noCountry = xdocs.validate("TAXDOC.PAYEE.STATUS", w8);
  assert.ok(noCountry.failures.some((f) => f.code === "TREATY_RATE_WITHOUT_COUNTRY"));

  const tooHigh = xdocs.validate("TAXDOC.PAYEE.STATUS", { ...w8, treaty_country: "IE", treaty_rate: "35.00" });
  assert.ok(tooHigh.failures.some((f) => f.code === "TREATY_RATE_ABOVE_STATUTORY"));

  const good = xdocs.validate("TAXDOC.PAYEE.STATUS", { ...w8, treaty_country: "IE", treaty_rate: "15.00" });
  assert.equal(good.ok, true, JSON.stringify(good.failures));
});

test("a certificate that expires before it was signed is refused", () => {
  const r = xdocs.validate("TAXDOC.PAYEE.STATUS", { ...PAYEE, certified_at: "2026-01-10", expires_at: "2026-01-10" });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "CERTIFICATE_EXPIRES_BEFORE_ISSUE"));
});

test("a residency certificate's validity window must make sense", () => {
  const base = {
    ...ENV, tax_point_date: undefined, doc_number: "RES-2026-001",
    entity: "Pat Industries", form_code: "6166", tax_year: 2025, treaty_country: "DE",
    issued_date: "2026-02-01", valid_from: "2026-01-01", valid_to: "2026-12-31", certificate_ref: "IRS-6166-1",
  };
  const ok = xdocs.validate("XDOC.TAX.RESIDENCY", base);
  assert.equal(ok.ok, true, JSON.stringify(ok.failures));

  const inverted = xdocs.validate("XDOC.TAX.RESIDENCY", { ...base, valid_to: "2025-12-31" });
  assert.ok(inverted.failures.some((f) => f.code === "RESIDENCY_WINDOW_INVALID"));

  // Issued mid-year is normal for a 6166 covering that year.
  const midYear = xdocs.validate("XDOC.TAX.RESIDENCY", { ...base, issued_date: "2026-06-01" });
  assert.equal(midYear.ok, true, JSON.stringify(midYear.failures));

  // Issued after the window closed is not.
  const late = xdocs.validate("XDOC.TAX.RESIDENCY", { ...base, issued_date: "2027-03-01" });
  assert.ok(late.failures.some((f) => f.code === "RESIDENCY_ISSUED_AFTER_VALIDITY"));
});
