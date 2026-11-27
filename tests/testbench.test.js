// ============================================================================
// Regression tests for the scooter test bench (test_doc/).
//
// These run against the REAL extracted text of three documents produced by an
// independent agent, not against fixtures I wrote to match my own patterns. That
// is the point: every assertion below is a defect that shipped and was found by
// trying real documents.
//
//   F1  VAT ID parsed as the tax amount      -> 823456789.00 on every invoice
//   F2  net line items compared to gross     -> every correct VAT invoice failed
//   F3  no item-master resolution            -> object_ids read, never matched
//   F4  quantity / unit price always null    -> unusable line items
//   F5  po_number ate the hyphen             -> "2026-0142"
//   F6  no proforma / packing-list types     -> two receivables per shipment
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

const BENCH = path.join(__dirname, "..", "test_doc");
const text = (name) => fs.readFileSync(path.join(BENCH, `${name}.txt`), "utf8");
const extractOf = (name) => heuristicV1({ markdown: text(name), doclingJson: {}, filename: `${name}.pdf`, pageCount: 1 });

const pat = helpers.freshDb();
pat.pragma("foreign_keys = ON");
documents.configure({ pat });
documents.setup({ pat, migrate: true, watch: false });

// the bench's object master, as seeded by test_doc/seed-test-bench.sql
pat.exec("CREATE TABLE IF NOT EXISTS objects (object_id TEXT PRIMARY KEY, name TEXT, object_type TEXT, sku TEXT, promotion_status TEXT)");
for (const [sku, id, name, type] of [
  ["SC-S1-100", "4695fa1b-4fc3-4785-bb86-adc513329fba", "PAT Scooter S1 — Complete Vehicle", "product"],
  ["SC-BAT-48", "5781c103-fb42-4131-ad47-6fe30b10ecc9", "Battery Pack Li-Ion 48V 30Ah", "part"],
  ["SC-CHG-54", "c99b0a61-876f-4f2d-a769-c0f71f68d118", "Charger 54.6V 4A — EU plug", "part"],
]) {
  pat.prepare("INSERT OR IGNORE INTO objects (object_id, name, object_type, sku, promotion_status) VALUES (?,?,?,?,?)").run(id, name, type, sku, "hil_approved");
}

// --- F1 ---------------------------------------------------------------------
test("F1: the VAT registration number is not read as the tax amount", () => {
  const r = extractOf("INV-2026-0001_invoice");
  assert.equal(r.fields.tax.value, "30450.00", `tax was ${r.fields.tax.value}`);
  assert.equal(r.fields.subtotal.value, "145000.00");
  assert.equal(r.fields.total.value, "175450.00");
  assert.equal(r.fields.currency.value, "EUR");
});

test("F1: a number that is not a valid amount is rejected outright", () => {
  const { normalizeAmount } = require("../documents/extract");
  assert.equal(normalizeAmount("8234.567.89"), null, "VAT-ID-shaped token");
  assert.equal(normalizeAmount("NL8234.567.89.B01"), null);
  assert.equal(normalizeAmount("1.234.567"), "1234567.00", "genuine thousands grouping still works");
  assert.equal(normalizeAmount("1225.00"), "1225.00");
});

// --- F2 ---------------------------------------------------------------------
test("F2: a correct VAT invoice passes validation", async () => {
  const r = extractOf("INV-2026-0001_invoice");
  const verdict = await validateDocument({ document_id: "bench", doc_type: r.document_type, page_count: 1 }, r);
  assert.equal(verdict.passed, true, JSON.stringify(verdict.failures));
});

test("F2: line items are compared net, not against the gross total", async () => {
  // Remove the subtotal so the fallback path is exercised: 175450 - 30450 = 145000.
  const r = extractOf("INV-2026-0001_invoice");
  delete r.fields.subtotal;
  const verdict = await validateDocument({ document_id: "bench", doc_type: r.document_type, page_count: 1 }, r);
  assert.equal(verdict.passed, true, JSON.stringify(verdict.failures));
  assert.ok(verdict.checks.some((c) => c.code === "LINE_ITEM_SUM" && c.status === "pass" && /total minus tax/.test(c.detail)));
});

// --- F4 ---------------------------------------------------------------------
test("F4: line items carry quantity, unit price and a clean description", () => {
  const r = extractOf("INV-2026-0001_invoice");
  assert.equal(r.line_items.length, 3);
  const [scooter, battery, charger] = r.line_items;
  assert.equal(scooter.quantity, "100");
  assert.equal(scooter.uom, "EA");
  assert.equal(scooter.unit_price, "1225.00");
  assert.equal(scooter.amount, "122500.00");
  // The description block spans lines; the join keeps the model detail, which is
  // correct — the earlier single-line match truncated it.
  assert.match(scooter.description, /^PAT Scooter S1 — Complete Vehicle/);
  assert.equal(battery.unit_price, "180.00");
  assert.equal(charger.amount, "4500.00");
  // No UUID or HS code leaked into the description.
  for (const item of r.line_items) assert.doesNotMatch(item.description, /[0-9a-f]{8}-|[A-Z]{2}-\d/);
});

// --- F5 ---------------------------------------------------------------------
test("F5: the PO number keeps its hyphen and 'posted' is not a PO", () => {
  assert.equal(extractOf("INV-2026-0001_invoice").fields.po_number.value, "PO-2026-0142");
  assert.equal(extractOf("PI-2026-0007_proforma").fields.po_number.value, "PO-2026-0142");
});

// --- F6 ---------------------------------------------------------------------
test("F6: a proforma is a proforma and a packing list is a packing list", () => {
  const proforma = extractOf("PI-2026-0007_proforma");
  assert.equal(proforma.document_type, "proforma_invoice");
  assert.equal(proforma.classification.confidence, 0.99, "the document declares its own type");

  const packing = extractOf("DSP-2026-0031_packing-list");
  assert.equal(packing.document_type, "packing_list");
  assert.equal(packing.classification.confidence, 0.99);

  const invoice = extractOf("INV-2026-0001_invoice");
  assert.equal(invoice.document_type, "invoice");
});

test("F6: a proforma never becomes a receivable", () => {
  const candidates = documents.xdocs.classify({ document_type: "proforma_invoice" });
  assert.deepEqual(candidates, ["XDOC.PROFORMA"]);
  const gate = documents.xdocs.validate("XDOC.PROFORMA", {
    doc_date: "2026-11-16", currency: "EUR", posting_period: "2026-11", doc_number: "PF-2026-0007",
    supplier_name: "Pat Manufacturing B.V.", customer_name: "Nordwind Mobility B.V.",
    proforma_number: "PI-2026-0007", total_value: "175450.00", currency: "EUR",
  });
  assert.equal(gate.ok, true, JSON.stringify(gate.failures));
  assert.deepEqual(gate.legs, [], "a proforma posts nothing");

  const packingCandidates = documents.xdocs.classify({ document_type: "packing_list" });
  assert.deepEqual(packingCandidates, ["WRDOC.PACKING"]);
});

test("F6: proforma and packing list validate as their own types", async () => {
  for (const [name, expected] of [["PI-2026-0007_proforma", "proforma_invoice"], ["DSP-2026-0031_packing-list", "packing_list"]]) {
    const r = extractOf(name);
    assert.equal(r.document_type, expected);
    const verdict = await validateDocument({ document_id: name, doc_type: r.document_type, page_count: 1 }, r);
    assert.equal(verdict.passed, true, `${name}: ${JSON.stringify(verdict.failures)}`);
  }
});

// --- F3 ---------------------------------------------------------------------
test("F3: line items resolve to the object master by object_id", () => {
  const r = extractOf("INV-2026-0001_invoice");
  const res = documents.resolve.resolveLines(r.line_items);
  assert.equal(res.resolved, 3);
  assert.deepEqual(res.lines.map((l) => l.resolved.sku), ["SC-S1-100", "SC-BAT-48", "SC-CHG-54"]);
  assert.equal(res.lines[0].resolved.via, "object_id");
  assert.equal(res.lines[0].resolved.object_id, "4695fa1b-4fc3-4785-bb86-adc513329fba");
  assert.equal(res.lines[0].resolved.name, "PAT Scooter S1 — Complete Vehicle");
  assert.deepEqual(res.warnings, []);
});

test("F3: an object_id that is not in the master is reported, not silently accepted", () => {
  const res = documents.resolve.resolveLines([
    { description: "Unknown widget", amount: "10.00", identifiers: { object_ids: ["00000000-0000-4000-8000-000000000000"], skus: ["SC-XXX-1"] } },
  ]);
  assert.equal(res.resolved, 0);
  assert.equal(res.lines[0].resolved.via, "unknown_object_id");
  assert.equal(res.warnings[0].code, "LINE_ITEM_UNRESOLVED");
  assert.match(res.warnings[0].message, /do not match the object master/);
});

test("F3: resolution degrades safely when the object master is absent", () => {
  const bare = helpers.freshDb();
  documents.configure({ pat: bare });
  try {
    const res = documents.resolve.resolveLines([{ description: "x", amount: "1.00", identifiers: { object_ids: [], skus: ["A-1"] } }]);
    assert.equal(res.warnings[0].code, "OBJECT_MASTER_UNAVAILABLE");
    assert.equal(res.resolved, 0);
  } finally {
    documents.configure({ pat });
  }
});
