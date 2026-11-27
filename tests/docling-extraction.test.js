// ============================================================================
// Docling-specific extraction.
//
// These encode what running the REAL Docling Serve (1.40.0) taught us. Every
// assertion below is a defect that the text-layer corpus could not have found,
// because Docling's markdown has different line structure from the PDF text layer:
//
//   1. tables arrive as cells with row/column indices — column meaning comes from
//      the header, not from guessing which number is a unit price;
//   2. totals arrive as LABEL blocks followed by VALUE blocks ("VAT" / "EUR 0.00"),
//      so a pattern that allows \s across lines pairs the VAT label with the NET
//      value (145,000.00 read as tax on a 175,450.00 invoice);
//   3. the machine-readable footer collapses into ONE paragraph, which destroys
//      every line-anchored pattern — Docling's `texts[]` keeps block boundaries;
//   4. markdown escapes underscores: "Document type: supplier\_invoice".
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");
const { heuristicV1, scanDoclingTables } = require("../documents/extract");

documents.configure({ pat: helpers.freshDb() });

/** A Docling table: header row + data rows + totals rows, as the real service emits. */
function table(cells) {
  return {
    self_ref: "#/tables/0",
    label: "table",
    prov: [{ page_no: 1, bbox: { l: 72, t: 500, r: 540, b: 200 } }],
    data: { table_cells: cells },
  };
}

function cell(text, row, col) {
  return { text, start_row_offset_idx: row, end_row_offset_idx: row + 1, start_col_offset_idx: col, end_col_offset_idx: col + 1, row_span: 1, col_span: 1 };
}

// --- 1. columns come from the header ---------------------------------------
const PURCHASE_TABLE = table([
  cell("POS", 0, 0), cell("ITEM", 0, 1), cell("DESCRIPTION", 0, 2), cell("BUYER OBJECT ID", 0, 3),
  cell("QTY", 0, 4), cell("UOM", 0, 5), cell("UNIT PRICE", 0, 6), cell("AMOUNT", 0, 7),
  cell("1", 1, 0), cell("SC-S1-100 vendor", 1, 1), cell("PAT Scooter S1 - Complete Vehicle", 1, 2),
  cell("4695fa1b-4fc3-4785-bb86-adc513329fba", 1, 3), cell("200", 1, 4), cell("EA", 1, 5), cell("1100.00", 1, 6), cell("220000.00", 1, 7),
  cell("2", 2, 0), cell("SC-CHG-54 vendor", 2, 1), cell("Charger 54.6V 4A - EU plug", 2, 2),
  cell("c99b0a61-876f-4f2d-a769-c0f71f68d118", 2, 3), cell("200", 2, 4), cell("EA", 2, 5), cell("61.00", 2, 6), cell("12200.00", 2, 7),
  // totals rows: a label in a column, a value elsewhere
  cell("Net Amount", 3, 3), cell("EUR 232,200.00", 3, 6),
  cell("VAT", 4, 3), cell("EUR 0.00 (0.00%, reverse charge)", 4, 5),
  cell("Total Due", 5, 3), cell("EUR 232,200.00", 5, 6),
]);

test("table columns are read from the header, not guessed", () => {
  const { items, totals } = scanDoclingTables({ tables: [PURCHASE_TABLE] });
  assert.equal(items.length, 2, "the two data rows; totals rows are not line items");
  assert.deepEqual(items.map((i) => [i.quantity, i.uom, i.unit_price, i.amount]), [
    ["200", "EA", "1100.00", "220000.00"],
    ["200", "EA", "61.00", "12200.00"],
  ]);
  assert.equal(items[0].identifiers.object_ids[0], "4695fa1b-4fc3-4785-bb86-adc513329fba");
  assert.equal(items[0].identifiers.skus[0], "SC-S1-100");
  assert.equal(items[0].description, "PAT Scooter S1 - Complete Vehicle", "supplier part marker stripped");
  assert.equal(items[0].source, "docling_table");
  assert.deepEqual(totals, { subtotal: "232200.00", tax: "0.00", total: "232200.00" });
});

test("a warehouse table uses RECEIVED quantity when ORDERED is also printed", () => {
  const warehouse = table([
    cell("ITEM", 0, 0), cell("DESCRIPTION", 0, 1), cell("ORDERED", 0, 2), cell("RECEIVED", 0, 3),
    cell("UNIT COST", 0, 4), cell("AMOUNT", 0, 5),
    cell("SC-S1-100", 1, 0), cell("PAT Scooter S1", 1, 1), cell("200", 1, 2), cell("198", 1, 3), cell("1100.00", 1, 4), cell("217800.00", 1, 5),
  ]);
  const { items } = scanDoclingTables({ tables: [warehouse] });
  assert.equal(items.length, 1);
  assert.equal(items[0].quantity, "198", "received, not ordered");
});

test("a table with no recognisable header yields nothing rather than nonsense", () => {
  const blind = table([cell("alpha", 0, 0), cell("beta", 0, 1), cell("12.00", 0, 2)]);
  const { items } = scanDoclingTables({ tables: [blind] });
  assert.equal(items.length, 0);
});

// --- 2. totals are label blocks followed by value blocks --------------------
test("a totals label does not reach across a line break to the next value", () => {
  // This is exactly what Docling emits: the labels as one group of blocks, the
  // values as another. "\s*" in the amount pattern crossed the newline and read
  // the NET value as the tax on a 175,450.00 invoice.
  const doclingJson = {
    texts: [
      { text: "Net Amount", prov: [{ page_no: 1 }] },
      { text: "VAT", prov: [{ page_no: 1 }] },
      { text: "Total Due", prov: [{ page_no: 1 }] },
      { text: "EUR 145,000.00", prov: [{ page_no: 1 }] },
      { text: "EUR 30,450.00 (21.00%)", prov: [{ page_no: 1 }] },
      { text: "EUR 175,450.00", prov: [{ page_no: 1 }] },
    ],
    tables: [],
  };
  const r = heuristicV1({ markdown: "", doclingJson, filename: "inv.pdf", pageCount: 1 });
  assert.equal(r.fields.tax, undefined, "the VAT label must not borrow the net value");
});

test("a one-line footer carrying several keyed amounts is read correctly", () => {
  // Docling collapses the machine-readable footer into a single paragraph.
  const footer =
    "Document type: invoice Document number: INV-2026-0001 Currency: EUR Net amount: 145,000.00 VAT amount: 30,450.00 Amount payable: 175,450.00 Total due: 175,450.00 PO number: PO-2026-0142";
  const r = heuristicV1({ markdown: footer, doclingJson: {}, filename: "inv.pdf", pageCount: 1 });
  assert.equal(r.fields.subtotal.value, "145000.00");
  assert.equal(r.fields.tax.value, "30450.00", '"VAT amount" needs the qualifier to match');
  assert.equal(r.fields.total.value, "175450.00");
});

// --- 3. escaped declared types ---------------------------------------------
test("markdown-escaped document types still classify from the declaration", () => {
  for (const [declared, expected] of [
    ["supplier\\_invoice", "supplier_invoice"],
    ["purchase\\_order", "purchase_order"],
    ["goods\\_receipt", "goods_receipt"],
    ["proforma\\_invoice", "proforma_invoice"],
    ["packing_list", "packing_list"],
    ["invoice", "invoice"],
  ]) {
    const r = heuristicV1({ markdown: `Document type: ${declared}\nDocument number: X-1`, doclingJson: {}, filename: "d.pdf", pageCount: 1 });
    assert.equal(r.document_type, expected, `"${declared}" did not classify`);
    assert.equal(r.classification.confidence, 0.99);
  }
});

// --- 4. a reference is not a type -----------------------------------------
test("mentioning a purchase order does not make a document a purchase order", () => {
  // A GRN and an invoice both print "Purchase Order PO-2026-0151" as a reference.
  const grn = "GOODS RECEIPT NOTE\nPurchase Order PO-2026-0151\nDelivery note DNOTE-88421\nReceived 200";
  assert.notEqual(heuristicV1({ markdown: grn, doclingJson: {}, filename: "grn.pdf", pageCount: 1 }).document_type, "purchase_order");

  const po = "PURCHASE ORDER\nCOMMITMENT TO BUY · POSTS NO LEDGER ENTRY\nPurchase Order No PO-2026-0151";
  assert.equal(heuristicV1({ markdown: po, doclingJson: {}, filename: "po.pdf", pageCount: 1 }).document_type, "purchase_order");
});

// --- 5. blocks beat markdown ----------------------------------------------
test("structured blocks are preferred over markdown when both are present", () => {
  const doclingJson = {
    texts: [
      { text: "Net Amount: 100.00", prov: [{ page_no: 1 }] },
      { text: "VAT amount: 20.00", prov: [{ page_no: 1 }] },
      { text: "Total due: 120.00", prov: [{ page_no: 1 }] },
    ],
    tables: [],
  };
  // The markdown is a deliberately collapsed, misleading single paragraph.
  const markdown = "Net Amount: 999.00 VAT amount: 999.00 Total due: 999.00";
  const r = heuristicV1({ markdown, doclingJson, filename: "x.pdf", pageCount: 1 });
  assert.equal(r.fields.subtotal.value, "100.00", "blocks win over markdown");
  assert.equal(r.fields.tax.value, "20.00");
});

test("table totals win over a regex hit, because they are column-aligned", () => {
  const totalsTable = table([
    cell("ITEM", 0, 0), cell("DESCRIPTION", 0, 1), cell("QTY", 0, 2), cell("AMOUNT", 0, 3),
    cell("SC-S1-100", 1, 0), cell("Scooter", 1, 1), cell("100", 1, 2), cell("122500.00", 1, 3),
    cell("Net Amount", 2, 1), cell("EUR 122,500.00", 2, 3),
    cell("VAT", 3, 1), cell("EUR 25,725.00", 3, 3),
  ]);
  const r = heuristicV1({
    markdown: "Net Amount: 1.00\nVAT: 1.00",
    doclingJson: { texts: [{ text: "Net Amount: 1.00", prov: [{ page_no: 1 }] }], tables: [totalsTable] },
    filename: "x.pdf",
    pageCount: 1,
  });
  assert.equal(r.fields.subtotal.value, "122500.00");
  assert.equal(r.fields.tax.value, "25725.00");
});
