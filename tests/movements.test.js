// ============================================================================
// The rest of the warehouse movement family: ISSUE, PROD_RCV, SHIP, TRANSFER,
// ADJUST.
//
// They share the receipt's shape (one movement per line, a location that must
// exist) and differ in DIRECTION — which decides the accounts. Direction is the
// thing worth testing, because a movement booked to the wrong pair of accounts
// balances perfectly and is invisible to every control downstream.
//
// The ADJUST cases are the sharpest: the type used to have a single leg template,
// so a count that found MORE stock than the books recorded booked a write-off.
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

const DIR = path.join(__dirname, "fixtures", "movements");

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
// A movement into production has to point at a work order that exists (M7).
pat
  .prepare("INSERT OR IGNORE INTO work_orders (work_order_id, item_id, quantity_planned, status) VALUES (?,?,?,?)")
  .run("WO-2026-0142", "4695fa1b-4fc3-4785-bb86-adc513329fba", "100", "open");
warehouses.add({ code: "A", name: "Warehouse A — assembly" });
warehouses.add({ code: "B", name: "Warehouse B — dispatch" });
warehouses.add({ code: "D", name: "Warehouse D — Rotterdam" });

let seq = 0;
function persist(file, { mutate = null } = {}) {
  const text = fs.readFileSync(path.join(DIR, file), "utf8");
  const extraction = heuristicV1({ markdown: text, doclingJson: {}, filename: file, pageCount: 1 });
  extraction.line_items = documents.resolve.resolveLines(extraction.line_items).lines;
  if (mutate) mutate(extraction);
  const documentId = `mv-${file.replace(/\W/g, "-")}-${++seq}`;
  pat
    .prepare(
      `INSERT INTO documents (document_id, doc_type, status, original_filename, stored_name, mime_type, size_bytes, sha256, uploaded_by)
       VALUES (?,?,?,?,?,?,?,?,?)`
    )
    .run(documentId, extraction.document_type, "validated", file, `${documentId}.txt`, "text/plain", 1000, `sha-${documentId}`, "test");
  pat
    .prepare(
      `INSERT INTO document_extractions (extraction_id, document_id, extractor, extractor_version, document_type, payload)
       VALUES (?,?,?,?,?,?)`
    )
    .run(`ex-${documentId}`, documentId, "heuristic-v1", "test", extraction.document_type, JSON.stringify(extraction));
  return { documentId, extraction };
}

const legsOf = (item) => (item.verdict.legs || []).map((l) => `${l.side} ${l.account_code} ${l.amount}`);

// --- the direction of each movement ----------------------------------------
test("a material issue takes stock out of inventory into WIP", () => {
  const { documentId } = persist("material-issue.txt");
  const batch = assemble.assembleBatch(documentId, { docNumber: "MIN-2026-0311", overrides: { fx_rate: "1.00", fx_rate_date: "2026-11-27", fx_rate_type: "spot", fx_rate_source: "contract" } });

  assert.equal(batch.count, 2, "two lines issued");
  const [scooter, charger] = batch.items;
  assert.equal(scooter.ok, true, JSON.stringify(scooter.blockers));
  // Issued for production: the cost moves to work-in-progress, it does not leave.
  assert.deepEqual(legsOf(scooter), ["debit 1210 44000.00", "credit 1200 44000.00"]);
  assert.deepEqual(legsOf(charger), ["debit 1210 2440.00", "credit 1200 2440.00"]);
});

test("a shipment takes finished goods to cost of sales", () => {
  const { documentId } = persist("shipping-note.txt");
  const [item] = assemble.assembleBatch(documentId, { docNumber: "DSP-2026-0031", overrides: { fx_rate: "1.00", fx_rate_date: "2026-11-28", fx_rate_type: "spot", fx_rate_source: "contract" } }).items;

  assert.equal(item.ok, true, JSON.stringify(item.blockers));
  assert.deepEqual(legsOf(item), ["debit 5000 27500.00", "credit 1220 27500.00"]);
  assert.equal(item.payload.customer_name, "Acme Retail BV");
  assert.equal(item.payload.shipped_date, "2026-11-28", "the dispatch date, not the document date");
});

test("a transfer names two locations, and they are not the same one", () => {
  const { documentId } = persist("transfer-note.txt");
  const [item] = assemble.assembleBatch(documentId, { docNumber: "TRN-2026-0042" }).items;

  assert.equal(item.ok, true, JSON.stringify(item.blockers));
  const from = warehouses.resolve("A").warehouse_id;
  const to = warehouses.resolve("B").warehouse_id;
  assert.equal(item.payload.from_warehouse_id, from);
  assert.equal(item.payload.to_warehouse_id, to);
  assert.notEqual(item.payload.from_warehouse_id, item.payload.to_warehouse_id);
  // A transfer moves stock between locations: nothing posts, so there are no legs.
  assert.equal(item.verdict.requires_ledger, false);
  assert.deepEqual(item.verdict.legs, []);
});

test("a transfer with no destination is refused, not booked into the same bin", () => {
  const { documentId } = persist("transfer-note.txt", {
    mutate: (e) => {
      delete e.fields.to_warehouse_code;
      delete e.fields.warehouse_code;
    },
  });
  const [item] = assemble.assembleBatch(documentId, { docNumber: "TRN-X" }).items;
  assert.equal(item.ok, false);
  assert.ok(item.blockers.some((b) => b.code === "WAREHOUSE_TO_NOT_STATED"), JSON.stringify(item.blockers));
});

// --- the adjustment, where the sign is the entry ---------------------------
test("a shrinkage books Dr 5100 / Cr 1200 at the absolute value", () => {
  const { documentId } = persist("stock-adjustment.txt");
  const [item] = assemble.assembleBatch(documentId, { docNumber: "ADJ-2026-0077", overrides: { fx_rate: "1.00", fx_rate_date: "2026-11-28", fx_rate_type: "spot", fx_rate_source: "contract" } }).items;

  assert.equal(item.ok, true, JSON.stringify(item.blockers));
  assert.equal(item.payload.quantity_delta, "-3", "the signed delta is kept as evidence");
  assert.equal(item.payload.extended_cost, "183.00", "a leg amount is a magnitude");
  assert.equal(item.payload.no_overage, 1);
  assert.equal(item.payload.overage, 0);
  assert.equal(item.payload.reason, "damage");
  assert.deepEqual(legsOf(item), ["debit 5100 183.00", "credit 1200 183.00"]);
});

test("an overage books the opposite entry — the bug this replaces", () => {
  // Same document, inverted quantity: stock found that the books did not have.
  const { documentId } = persist("stock-adjustment.txt", {
    mutate: (e) => {
      e.line_items[0].quantity = "3";
    },
  });
  const [item] = assemble.assembleBatch(documentId, { docNumber: "ADJ-2026-0078", overrides: { fx_rate: "1.00", fx_rate_date: "2026-11-28", fx_rate_type: "spot", fx_rate_source: "contract" } }).items;

  assert.equal(item.ok, true, JSON.stringify(item.blockers));
  assert.equal(item.payload.extended_cost, "183.00");
  assert.equal(item.payload.overage, 1);
  assert.equal(item.payload.no_overage, 0);
  // Before the fix this was Dr 5100 / Cr 1200 — a write-off of stock that appeared.
  assert.deepEqual(legsOf(item), ["debit 1200 183.00", "credit 5100 183.00"]);
  assert.match(item.provenance.extended_cost.note, /overage/);
});

test("an adjustment with no recognisable reason is refused", () => {
  const { documentId } = persist("stock-adjustment.txt", {
    mutate: (e) => {
      e.fields.adjustment_reason = { value: "because", evidence: [] };
    },
  });
  const [item] = assemble.assembleBatch(documentId, { docNumber: "ADJ-X" }).items;
  assert.equal(item.ok, false);
  const blocker = item.blockers.find((b) => b.code === "ADJUSTMENT_REASON_UNDETERMINED");
  assert.ok(blocker, JSON.stringify(item.blockers));
  assert.match(blocker.message, /allowed: count_variance, damage, scrap, expiry, theft/);
});

test("a zero adjustment is a no-op, not a document", () => {
  const { documentId } = persist("stock-adjustment.txt", {
    mutate: (e) => {
      e.line_items[0].quantity = "0";
    },
  });
  const [item] = assemble.assembleBatch(documentId, { docNumber: "ADJ-0" }).items;
  assert.ok(item.blockers.some((b) => b.code === "ADJUSTMENT_IS_A_NO_OP"), JSON.stringify(item.blockers));
});

// --- the catalog rules behind all of that ----------------------------------
test("the catalog refuses an adjustment whose direction flag lies", () => {
  const xdocs = documents.xdocs;
  const base = {
    doc_date: "2026-11-28",
    currency: "USD",
    doc_number: "ADJ-2026-0077",
    posting_period: "2026-11",
    item_id: "c99b0a61-876f-4f2d-a769-c0f71f68d118",
    warehouse_id: warehouses.resolve("D").warehouse_id,
    reason: "count_variance",
    unit_cost: "61.00",
  };
  const codes = (over) => xdocs.validate("WRDOC.ADJUST", { ...base, ...over }).failures.map((f) => f.code);

  const overage = xdocs.validate("WRDOC.ADJUST", { ...base, quantity_delta: "3", extended_cost: "183.00", overage: 1 });
  assert.equal(overage.ok, true, JSON.stringify(overage.failures));
  assert.deepEqual(overage.legs.map((l) => `${l.side} ${l.account_code} ${l.amount}`), ["debit 1200 183.00", "credit 5100 183.00"]);

  const shrinkage = xdocs.validate("WRDOC.ADJUST", { ...base, quantity_delta: "-3", extended_cost: "183.00", no_overage: 1 });
  assert.equal(shrinkage.ok, true, JSON.stringify(shrinkage.failures));
  assert.deepEqual(shrinkage.legs.map((l) => `${l.side} ${l.account_code} ${l.amount}`), ["debit 5100 183.00", "credit 1200 183.00"]);

  // A positive delta with the shrinkage flag is the original bug, now caught.
  assert.ok(codes({ quantity_delta: "3", extended_cost: "183.00", no_overage: 1 }).includes("ADJUSTMENT_DIRECTION_MISSING"));
  assert.ok(codes({ quantity_delta: "-3", extended_cost: "183.00", overage: 1, no_overage: 1 }).includes("ADJUSTMENT_DIRECTION_AMBIGUOUS"));
  assert.ok(codes({ quantity_delta: "-3", extended_cost: "100.00", no_overage: 1 }).includes("ADJUSTMENT_AMOUNT_MISSTATED"));
  assert.ok(codes({ quantity_delta: "0", extended_cost: "0.00", no_overage: 1 }).includes("ADJUSTMENT_IS_A_NO_OP"));
});

// --- the classifier has a slot for each movement --------------------------
test("each movement document is classified by its own declaration", () => {
  for (const [file, type] of [
    ["material-issue.txt", "material_issue"],
    ["shipping-note.txt", "shipping_note"],
    ["transfer-note.txt", "transfer_note"],
    ["stock-adjustment.txt", "stock_adjustment"],
  ]) {
    const { extraction } = persist(file);
    assert.equal(extraction.document_type, type, file);
    assert.equal(extraction.classification.confidence, 0.99, `${file} did not use its declared type`);
  }
});

test("every movement type now has an assembly recipe", () => {
  const assembled = assemble.RECIPE_TYPES();
  for (const type of ["WRDOC.GRN", "WRDOC.ISSUE", "WRDOC.PROD_RCV", "WRDOC.SHIP", "WRDOC.TRANSFER", "WRDOC.ADJUST"]) {
    assert.ok(assembled.includes(type), `${type} has no recipe`);
  }
  // PACKING and PROD.REPORT post nothing and carry no cost per line; they are not
  // movement recipes and saying they were assembled would be an overclaim.
  assert.ok(!assembled.includes("WRDOC.PACKING"));
});

// --- the layout Docling actually produces -----------------------------------
test("a paragraph-collapsed table is still read as several movements", () => {
  // Docling renders a text table as ONE paragraph carrying every row. Line-based
  // scanning read the first SKU, the last money pair, and lost the rest — on this
  // note that was two items issued and one booked, which the live preview caught.
  const merged = [
    "MATERIAL ISSUE NOTE",
    "Material Issue No MIN-2026-0311 Issue date 2026-11-27 Production order WO-2026-0142 Warehouse D",
    "ITEM DESCRIPTION QTY UOM UNIT PRICE AMOUNT SC-S1-100 PAT Scooter S1 - Complete Vehicle 40 EA 1100.00 44000.00 SC-CHG-54 Charger 54.6V 4A - EU plug 40 EA 61.00 2440.00",
    "Document date: 2026-11-27 Currency: EUR Document type: material_issue",
  ].join("\n");

  const r = heuristicV1({ markdown: merged, doclingJson: {}, filename: "m.txt", pageCount: 1 });
  assert.equal(r.line_items.length, 2, "both rows survive the paragraph collapse");
  assert.deepEqual(r.line_items.map((l) => l.quantity), ["40", "40"]);
  assert.deepEqual(r.line_items.map((l) => l.amount), ["44000.00", "2440.00"]);
  assert.deepEqual(r.line_items.map((l) => l.identifiers.skus[0]), ["SC-S1-100", "SC-CHG-54"]);
});

test("a single line mentioning two parts is not split", () => {
  // The split requires two money columns per SKU; a description that names two
  // parts must stay one row.
  const one = "SC-S1-100 / SC-CHG-54 bundle PAT Scooter S1 with charger 5 EA 1100.00 5500.00";
  const r = heuristicV1({ markdown: one, doclingJson: {}, filename: "b.txt", pageCount: 1 });
  assert.equal(r.line_items.length, 1);
  assert.equal(r.line_items[0].amount, "5500.00");
});
