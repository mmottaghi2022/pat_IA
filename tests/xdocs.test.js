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
documents.configure({ pat });
xdocs.seed(pat);

// --- catalog integrity ------------------------------------------------------
test("the system defaults install idempotently", () => {
  const again = xdocs.seed(pat);
  assert.equal(again.created, 0);
  assert.ok(again.updated >= 18);
  assert.equal(xdocs.list().length, 18);
});

test("all three families are present, with Adoc proving transactions", () => {
  const types = xdocs.list();
  const byFamily = (f) => types.filter((t) => t.family === f);
  assert.equal(byFamily("accounting").length, 9);
  assert.equal(byFamily("warehouse").length, 6);
  assert.equal(byFamily("operations").length, 3);
  // Only Adoc claims to prove a transaction.
  for (const t of byFamily("accounting")) assert.equal(t.proves_transaction, 1, t.type_code);
  for (const t of [...byFamily("warehouse"), ...byFamily("operations")]) assert.equal(t.proves_transaction, 0, t.type_code);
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
const invoicePayload = {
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
    doc_date: "2026-03-06", currency: "USD", payee_name: "Acme Metals",
    bank_account_code: "1002", amount: "1000.00", value_date: "2026-03-06", method: "bank_transfer",
  });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.field === "settles"));
});

// --- wrdoc: goods receipt ---------------------------------------------------
test("a goods receipt creates inventory and the GRNI liability, and expects an invoice", () => {
  const payload = {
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
    doc_date: "2026-03-05",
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
  const base = { doc_date: "2026-03-31", currency: "USD", description: "FX revaluation", period: "2026-03" };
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
