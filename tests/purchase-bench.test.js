// ============================================================================
// The purchase bench (test_doc/purchase_test_doc/): PO → GRN → supplier invoice.
//
// Second round of real documents from an independent agent. It broke the same way
// the first did — the documents declared types the vocabulary didn't have — which
// is why the assertion order here is: what the document SAYS it is, then what that
// maps to, then the numbers.
//
//   purchase_order    -> XDOC.PO           posts nothing (a commitment)
//   goods_receipt     -> WRDOC.GRN         Dr 1200 / Cr 2100
//   supplier_invoice  -> ADOC.PUR.INVOICE  Dr 2100 / Cr 2000 (reverse charge, 0% VAT)
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");
const { heuristicV1 } = require("../documents/extract");
const { validateDocument } = require("../documents/validate");

const DIR = path.join(__dirname, "..", "test_doc", "purchase_test_doc");
const extractOf = (name) =>
  heuristicV1({ markdown: fs.readFileSync(path.join(DIR, `${name}.txt`), "utf8"), doclingJson: {}, filename: `${name}.pdf`, pageCount: 1 });

const pat = helpers.freshDb();
pat.pragma("foreign_keys = ON");
documents.configure({ pat });
documents.setup({ pat, migrate: true, watch: false });

pat.exec("CREATE TABLE IF NOT EXISTS objects (object_id TEXT PRIMARY KEY, name TEXT, object_type TEXT, sku TEXT, promotion_status TEXT)");
for (const [sku, id, name, type] of [
  ["SC-S1-100", "4695fa1b-4fc3-4785-bb86-adc513329fba", "PAT Scooter S1 — Complete Vehicle", "product"],
  ["SC-CHG-54", "c99b0a61-876f-4f2d-a769-c0f71f68d118", "Charger 54.6V 4A — EU plug", "part"],
]) {
  pat.prepare("INSERT OR IGNORE INTO objects (object_id, name, object_type, sku, promotion_status) VALUES (?,?,?,?,?)").run(id, name, type, sku, "hil_approved");
}

const DOCS = {
  PO: "PO-2026-0151_purchase-order",
  GRN: "GRN-2026-0088_goods-receipt",
  SINV: "SINV-2026-0417_supplier-invoice",
};

// --- the declared type is the type ------------------------------------------
test("each purchase document is classified by its own declaration", () => {
  assert.equal(extractOf(DOCS.PO).document_type, "purchase_order");
  assert.equal(extractOf(DOCS.GRN).document_type, "goods_receipt");
  assert.equal(extractOf(DOCS.SINV).document_type, "supplier_invoice");
  for (const name of Object.values(DOCS)) {
    assert.equal(extractOf(name).classification.confidence, 0.99, `${name} did not use its declared type`);
  }
});

test("a purchase order is a commitment, not a payable", () => {
  assert.deepEqual(documents.xdocs.classify({ document_type: "purchase_order" }), ["XDOC.PO"]);
  const po = documents.xdocs.get("XDOC.PO");
  assert.equal(po.requires_ledger, false, "an order posts nothing until goods and invoice arrive");
  assert.equal(po.approval_gate, "ceo");
  assert.equal(po.next_move_type, "WRDOC.GRN");
  assert.equal(po.next_move_trigger, "awaiting_external");
});

test("a goods receipt is a movement and a supplier invoice is a payable", () => {
  assert.deepEqual(documents.xdocs.classify({ document_type: "goods_receipt" }), ["WRDOC.GRN"]);
  assert.deepEqual(documents.xdocs.classify({ document_type: "supplier_invoice" }), ["ADOC.PUR.INVOICE"]);

  const grn = documents.xdocs.get("WRDOC.GRN");
  assert.equal(grn.requires_ledger, true);
  assert.equal(grn.movement_type, "receipt");
  assert.equal(grn.movement_context, "purchase");
  assert.equal(grn.next_move_type, "ADOC.PUR.INVOICE");
});

// --- the numbers ------------------------------------------------------------
test("all three agree on the value: 232,200.00 EUR at 0% reverse charge", async () => {
  for (const [label, name] of Object.entries(DOCS)) {
    const r = extractOf(name);
    assert.equal(r.fields.currency.value, "EUR", label);
    if (label !== "GRN") {
      assert.equal(r.fields.subtotal.value, "232200.00", `${label} net`);
      assert.equal(r.fields.tax.value, "0.00", `${label} tax — reverse charge`);
      assert.equal(r.fields.total.value, "232200.00", `${label} total`);
    }
    const verdict = await validateDocument({ document_id: label, doc_type: r.document_type, page_count: 1 }, r);
    assert.equal(verdict.passed, true, `${label}: ${JSON.stringify(verdict.failures)}`);
  }
});

test("the purchase order and the invoice share a PO reference", () => {
  for (const name of Object.values(DOCS)) {
    assert.equal(extractOf(name).fields.po_number.value, "PO-2026-0151", name);
  }
});

test("the receipt is dated on delivery, the invoice a day later", () => {
  assert.equal(extractOf(DOCS.GRN).fields.invoice_date.value, "2026-11-25");
  assert.equal(extractOf(DOCS.SINV).fields.invoice_date.value, "2026-11-26");
  assert.equal(extractOf(DOCS.SINV).fields.due_date.value, "2026-12-26", "30 days net");
});

// --- line items -------------------------------------------------------------
test("line items carry quantity, unit price and resolve to the object master", () => {
  for (const [label, name] of Object.entries(DOCS)) {
    const r = extractOf(name);
    assert.equal(r.line_items.length, 2, label);
    const res = documents.resolve.resolveLines(r.line_items);
    assert.equal(res.resolved, 2, `${label}: ${JSON.stringify(res.unresolved)}`);
    assert.deepEqual(res.lines.map((l) => l.resolved.sku), ["SC-S1-100", "SC-CHG-54"], label);
    assert.deepEqual(res.lines.map((l) => l.quantity), ["200", "200"], `${label} quantity`);
    assert.deepEqual(res.lines.map((l) => l.unit_price), ["1100.00", "61.00"], `${label} unit price`);
    assert.deepEqual(res.lines.map((l) => l.amount), ["220000.00", "12200.00"], `${label} amount`);
  }
});

test("the description does not leak column headers, part numbers or UUIDs", () => {
  for (const [label, name] of Object.entries(DOCS)) {
    for (const item of extractOf(name).line_items) {
      const d = item.description || "";
      assert.match(d, /Scooter S1|Charger/, `${label}: description was ${JSON.stringify(d)}`);
      assert.doesNotMatch(d, /ID ORDERED|PRICE AMOUNT|vendor|MM-|^\d+\s/, `${label}: ${d}`);
      assert.doesNotMatch(d, /[0-9a-f]{8}-[0-9a-f]{4}/, `${label}: UUID in description`);
    }
  }
});

// --- the chain --------------------------------------------------------------
test("the three documents form the chain the Xdoc catalog describes", () => {
  const po = documents.xdocs.get("XDOC.PO");
  const grn = documents.xdocs.get("WRDOC.GRN");
  const inv = documents.xdocs.get("ADOC.PUR.INVOICE");
  assert.equal(po.next_move_type, grn.type_code);
  assert.equal(grn.next_move_type, inv.type_code);
  assert.equal(inv.next_move_type, "ADOC.PAY.OUT", "an invoice expects a payment");
});

test("a goods receipt without its purchase order reference is refused", async () => {
  const r = extractOf(DOCS.GRN);
  delete r.fields.po_number;
  const verdict = await validateDocument({ document_id: "grn", doc_type: r.document_type, page_count: 1 }, r);
  assert.equal(verdict.passed, false);
  assert.ok(verdict.failures.some((f) => f.field === "po_number"), JSON.stringify(verdict.failures));
});
