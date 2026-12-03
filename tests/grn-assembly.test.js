// ============================================================================
// Goods receipts: a receipt is not one movement.
//
// A note with two lines received into stock is TWO WRDOC.GRNs — two batches, two
// quantities, two pairs of legs. Collapsing them would lose a line's cost, and
// asking the caller to split the note themselves would put the split back in a
// human's head, which is what the assembly module exists to prevent.
//
// The second idea tested here is that a movement has to point at a real warehouse.
// The paper says "Warehouse D"; only the master can say which UUID that is, and if
// it says nothing the movement is refused rather than invented.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");
const assemble = require("../documents/assemble");
const warehouses = require("../documents/warehouses");
const { heuristicV1 } = require("../documents/extract");

const DIR = path.join(__dirname, "..", "test_doc", "purchase_test_doc");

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

const WAREHOUSE_D = warehouses.add({ code: "D", name: "Warehouse D — Rotterdam", site: "Waalhaven Z.z. 21" });

function persist(name, { level = "full", mutate = null } = {}) {
  const text = fs.readFileSync(path.join(DIR, `${name}.txt`), "utf8");
  const extraction = heuristicV1({ markdown: text, doclingJson: {}, filename: `${name}.pdf`, pageCount: 1 });
  extraction.line_items = documents.resolve.resolveLines(extraction.line_items).lines;
  if (mutate) mutate(extraction);
  const documentId = `doc-${name}-${level}`;
  pat
    .prepare(
      `INSERT INTO documents (document_id, doc_type, status, original_filename, stored_name, mime_type, size_bytes, sha256, uploaded_by)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(document_id) DO UPDATE SET status = excluded.status`
    )
    .run(documentId, extraction.document_type, "validated", `${name}.pdf`, `${documentId}.pdf`, "application/pdf", 1000, `sha-${documentId}`, "test");
  pat
    .prepare(
      `INSERT INTO document_extractions (extraction_id, document_id, extractor, extractor_version, document_type, payload)
       VALUES (?,?,?,?,?,?)`
    )
    .run(`ex-${Math.random()}`, documentId, "heuristic-v1", "test", extraction.document_type, JSON.stringify(extraction));
  return { documentId, extraction };
}

const GRN = persist("GRN-2026-0088_goods-receipt");

// --- the warehouse master ---------------------------------------------------
test("a warehouse resolves by the code the paper prints, or not at all", () => {
  assert.equal(warehouses.resolve("D").warehouse_id, WAREHOUSE_D.warehouse_id);
  assert.equal(warehouses.resolve("Warehouse D").warehouse_id, WAREHOUSE_D.warehouse_id, "the label is stripped");
  assert.equal(warehouses.resolve("Warehouse D — Rotterdam").via, "name");
  assert.equal(warehouses.resolve("Q"), null, "no fuzzy match: stock in the wrong location is stock that does not exist");
});

test("warehouses deactivate, never delete", () => {
  const w = warehouses.add({ code: "TMP", name: "Temporary" });
  warehouses.deactivate("TMP");
  assert.equal(warehouses.resolve("TMP"), null, "inactive warehouses do not resolve");
  assert.ok(pat.prepare("SELECT 1 FROM warehouses WHERE warehouse_id = ?").get(w.warehouse_id), "the row survives: movements cite it");
  assert.equal(warehouses.list({ activeOnly: false }).length, 2);
});

// --- one receipt, N movements ----------------------------------------------
test("a two-line goods receipt assembles into two movements, not one", () => {
  const batch = assemble.assembleBatch(GRN.documentId, { docNumber: "GRN-2026-0088-1" });

  assert.equal(batch.per_line, true);
  assert.equal(batch.count, 2);
  for (const item of batch.items) assert.equal(item.ok, true, JSON.stringify(item.blockers));

  const [scooter, charger] = batch.items;
  assert.equal(scooter.payload.item_id, "4695fa1b-4fc3-4785-bb86-adc513329fba");
  assert.equal(scooter.payload.quantity, "200");
  assert.equal(scooter.payload.unit_cost, "1100.00");
  assert.equal(charger.payload.item_id, "c99b0a61-876f-4f2d-a769-c0f71f68d118");
  assert.equal(charger.payload.unit_cost, "61.00");
  assert.equal(scooter.payload.warehouse_id, WAREHOUSE_D.warehouse_id, "both point at the same shelf");
  assert.equal(scooter.payload.po_reference, "PO-2026-0151");
  assert.equal(scooter.payload.condition, "ok");
});

test("each movement carries its own legs at its own value", () => {
  const batch = assemble.assembleBatch(GRN.documentId, { docNumber: "GRN-2026-0088-1" });
  const [scooter, charger] = batch.items;

  const legs = (it) => (it.verdict.legs || []).map((l) => `${l.side} ${l.account_code} ${l.amount}`);
  assert.deepEqual(legs(scooter), ["debit 1200 220000.00", "credit 2100 220000.00"]);
  assert.deepEqual(legs(charger), ["debit 1200 12200.00", "credit 2100 12200.00"]);
  // Two movements, one document: the receipt's value is their sum, and no single
  // WRDOC.GRN claims it.
  assert.equal(scooter.payload.quantity !== charger.payload.quantity || scooter.verdict.legs[0].amount !== charger.verdict.legs[0].amount, true);
});

test("the receipt's own provenance is carried per line", () => {
  const batch = assemble.assembleBatch(GRN.documentId, { docNumber: "GRN-2026-0088-1" });
  const first = batch.items[0];
  assert.match(first.provenance.item_id.source, /^line_items\[0\]\.object_id/);
  assert.match(first.provenance.quantity.source, /^line_items\[0\]\.quantity/);
  assert.equal(first.provenance.warehouse_id.source, "warehouses.code");
  assert.equal(first.provenance.po_reference.source, "fields.po_number");
});

// --- refusals ---------------------------------------------------------------
test("an unresolvable warehouse blocks every movement in the batch", async () => {
  const unknown = persist("GRN-2026-0088_goods-receipt", {
    level: "unknown-wh",
    mutate: (e) => {
      e.fields.warehouse_code = { value: "ZZ", evidence: [{ page: 1, text: "Warehouse ZZ" }] };
    },
  });
  const batch = assemble.assembleBatch(unknown.documentId, { docNumber: "GRN-X-1" });
  const blocker = batch.items[0].blockers.find((b) => b.code === "WAREHOUSE_UNRESOLVED");
  assert.ok(blocker, JSON.stringify(batch.items[0].blockers));
  assert.match(blocker.message, /not in the warehouse master \(provisioned: D/);

  // Through the tool: one bad line is not booked, and nothing is recorded.
  const tools = documents.tools;
  const before = (await tools.run("get_document_summary", { document_id: unknown.documentId })).actions?.length ?? 0;
  const refused = await tools.run("propose_document_action", {
    document_id: unknown.documentId,
    action_type: "record_goods_receipt",
    xdoc_type: "WRDOC.GRN",
    doc_number: "GRN-X-1",
  });
  assert.equal(refused.success, false);
  assert.equal(refused.code, "XDOC_UNASSEMBLABLE");
  assert.match(refused.note, /half-received shipment is worse/);
  const doc = (await tools.run("get_document_summary", { document_id: unknown.documentId })).document;
  const after = pat.prepare("SELECT count(*) c FROM document_actions WHERE document_id = ?").get(unknown.documentId).c;
  assert.equal(after, 0, "nothing may be recorded when a movement cannot be assembled");
  void before;
  void doc;
});

test("a receipt that mentions damage is not booked as clean stock", () => {
  const damaged = persist("GRN-2026-0088_goods-receipt", {
    level: "damaged",
    mutate: (e) => {
      e.fields.document_number = e.fields.document_number || { value: "GRN-2026-0088" };
    },
  });
  // The condition is derived from the document text, so the corpus is what changes.
  const batch = assemble.assembleBatch(damaged.documentId, {
    docNumber: "GRN-2026-0088-2",
    corpus: "Goods receipt. Two pallets crushed; contents damaged on arrival.",
  });
  assert.equal(batch.items[0].payload.condition, "damaged");
  assert.ok(batch.items[0].warnings.some((w) => w.code === "RECEIPT_NOT_CLEAN"));
  assert.match(batch.items[0].provenance.condition.note, /mentions damage/);
});

test("a foreign-currency receipt needs the rate at the receipt date", () => {
  const batch = assemble.assembleBatch(GRN.documentId, { docNumber: "GRN-2026-0088-1" });
  const item = batch.items[0];
  // The note is in EUR and the books are in USD, so the posting needs a rate. The
  // document cannot supply one and assembly will not invent it.
  assert.equal(item.ok, true, "the document itself is complete");
  assert.equal(item.postable, false);
  assert.deepEqual(item.needs_input.map((n) => n.field).sort(), ["fx_rate", "fx_rate_date"]);

  const withRate = assemble.assembleBatch(GRN.documentId, {
    docNumber: "GRN-2026-0088-1",
    overrides: { fx_rate: "1.0850", fx_rate_date: "2026-11-25", fx_rate_type: "spot", fx_rate_source: "ecb", fx_pair: "EUR/USD" },
  });
  assert.equal(withRate.items[0].postable, true, JSON.stringify(withRate.items[0].verdict.failures));
});

// --- through the tool -------------------------------------------------------
test("the tool records one proposal per movement", async () => {
  const tools = documents.tools;
  const res = await tools.run("propose_document_action", {
    document_id: GRN.documentId,
    action_type: "record_goods_receipt",
    xdoc_type: "WRDOC.GRN",
    doc_number: "GRN-2026-0088-1",
    overrides: { fx_rate: "1.0850", fx_rate_date: "2026-11-25", fx_rate_type: "spot", fx_rate_source: "ecb", fx_pair: "EUR/USD" },
    rationale: "goods received against PO-2026-0151",
  });

  assert.equal(res.success, true, JSON.stringify(res));
  assert.equal(res.count, 2, "two lines, two movements");
  assert.equal(res.proposals.length, 2);
  assert.match(res.note, /Nothing posted/);
  for (const p of res.proposals) {
    assert.equal(p.xdoc_type, "WRDOC.GRN");
    assert.equal(p.legs.length, 2);
  }
  assert.deepEqual(res.proposals.map((p) => p.quantity), ["200", "200"]);

  const recorded = pat.prepare("SELECT count(*) c FROM document_actions WHERE document_id = ?").get(GRN.documentId).c;
  assert.equal(recorded, 2, "both proposals are recorded, neither is posted");
});

// --- the extraction bugs the live document found ---------------------------
//
// Both of these produced plausible values, which is why they survived until a real
// Docling conversion was run through the preview.
test("a column-header row does not become a reference or a warehouse", () => {
  // Docling collapses the header row into one paragraph: "Purchase Order" is
  // followed by the NEXT LABEL, so the old single-shot regex captured "Delivery"
  // as the PO number and the three-way match compared an invoice against a
  // purchase order called "Delivery".
  const headerRow = [
    "Goods Receipt No Receipt date Purchase Order Delivery note Warehouse GRN-2026-0088",
    "2026-11-25",
    "PO-2026-0151",
    "DNOTE-88421",
    "RECEIVED INTO",
    "Pat Manufacturing B.V. - Warehouse D",
    "Warehouse copy · accounting copy · supplier copy (signed on request).",
  ].join("\n");

  const onlyHeader = heuristicV1({ markdown: headerRow, doclingJson: {}, filename: "grn.pdf", pageCount: 1 });
  // Absent is the correct answer: there is no PO reference on this page, and the
  // old code invented one out of the next column label.
  assert.equal(onlyHeader.fields.po_number, undefined, "no reference must not become 'Delivery'");
  assert.equal(onlyHeader.fields.warehouse_code.value, "D", "not the GRN number that follows the header");

  const withFooter = heuristicV1({
    markdown: `${headerRow}\nPurchase order: PO-2026-0151`,
    doclingJson: {},
    filename: "grn.pdf",
    pageCount: 1,
  });
  assert.equal(withFooter.fields.po_number.value, "PO-2026-0151", "the reference is read where it is actually printed");
});

test("a distribution note is not a warehouse code", () => {
  const r = heuristicV1({ markdown: "No location stated.\nWarehouse copy · accounting copy.", doclingJson: {}, filename: "g.pdf", pageCount: 1 });
  assert.equal(r.fields.warehouse_code, undefined, "the code class is case-sensitive: 'copy' is not a location");
});
