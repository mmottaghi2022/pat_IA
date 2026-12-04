// ============================================================================
// tests/document-extraction-v2.test.js — the two audit defects, fixed in a new extractor version.
// v1 stays the default: v2 is selected explicitly until an independent evaluation says otherwise.
// ============================================================================
const test = require("node:test");
const assert = require("node:assert");
const ex = require("../documents/extract.js");

const doc = (texts) => ({ texts: texts.map(([page, text]) => ({ text, prov: [{ page_no: page }] })) });

test("v1 still captures across the label boundary — that is the baseline being measured", async () => {
  const markdown = ["Vendor: Acme Metals Bill To: Pat Industries"].join("\n");
  const out = await ex.extract({ markdown, doclingJson: doc([[1, markdown]]), filename: "a.pdf", pageCount: 1 },
    { extractor: "heuristic-v1" });
  assert.equal(out.fields.vendor_name.value, "Acme Metals Bill To: Pat Industries");
});

test("v2 stops the vendor value at the next field label", async () => {
  const markdown = "Vendor: Acme Metals Bill To: Pat Industries";
  const out = await ex.extract({ markdown, doclingJson: doc([[1, markdown]]), filename: "a.pdf", pageCount: 1 },
    { extractor: "heuristic-v2" });
  assert.equal(out.fields.vendor_name.value, "Acme Metals");
  assert.equal(out.fields.vendor_name.trimmed_from, "Acme Metals Bill To: Pat Industries",
    "the original observation is kept, not discarded");
});

test("boundary handling covers other labels and line breaks", () => {
  assert.equal(ex.cutAtBoundary("Northwind Supplies Invoice Date: 2026-01-01"), "Northwind Supplies");
  assert.equal(ex.cutAtBoundary("Bosch Inc\nDue Date 2026-02-01"), "Bosch Inc");
  assert.equal(ex.cutAtBoundary("Acme Metals"), "Acme Metals");
  assert.equal(ex.cutAtBoundary(""), "");
});

test("v2 segments Docling's merged item block into rows with exact decimals and pages", () => {
  const merged = "Description Qty Unit Amount Steel bracket 40mm 100 4.00 400.00 Mounting plate 50 8.00 400.00 Fastener kit 50 2.50 125.00";
  const units = [{ page: 1, text: merged }];
  const { items, ambiguous } = ex.segmentMergedRows(merged, units);
  assert.equal(items.length, 3);
  assert.deepEqual(items.map((i) => [i.description, i.quantity, i.unit_price, i.line_total]),
    [["Steel bracket 40mm", 100, "4.00", "400.00"],
     ["Mounting plate", 50, "8.00", "400.00"],
     ["Fastener kit", 50, "2.50", "125.00"]]);
  assert.equal(ambiguous.length, 0);
});

test("a row whose arithmetic does not hold is ambiguous, not invented", () => {
  const merged = "Description Qty Unit Amount Broken row 10 5.00 999.00";
  const { items, ambiguous } = ex.segmentMergedRows(merged, [{ page: 1, text: merged }]);
  assert.equal(items.length, 0, "qty x unit != total must not become a line item");
  assert.equal(ambiguous.length, 1);
  assert.match(ambiguous[0].reason, /qty x unit_price/);
});

test("no item header means no line items — v2 does not guess", () => {
  const text = "Some narrative about an amount of 500.00 and another 300.00";
  const { items } = ex.segmentMergedRows(text, [{ page: 1, text }]);
  assert.equal(items.length, 0);
});

test("wrapped descriptions stay attached to their row", () => {
  const merged = "Description Qty Unit Amount Steel bracket 40mm with reinforcing flange 100 4.00 400.00";
  const { items } = ex.segmentMergedRows(merged, [{ page: 2, text: merged }]);
  assert.equal(items.length, 1);
  assert.equal(items[0].description, "Steel bracket 40mm with reinforcing flange");
  assert.equal(items[0].page, 2);
});

test("multipage rows keep their own page", () => {
  const p1 = "Description Qty Unit Amount Steel bracket 60mm 120 5.25 630.00";
  const p2 = "Powder coat finish 160 1.75 280.00 Assembly labour 8 45.00 360.00";
  const units = [{ page: 1, text: p1 }, { page: 2, text: p2 }];
  const { items } = ex.segmentMergedRows(p1 + " " + p2, units);
  assert.deepEqual(items.map((i) => i.page), [1, 2, 2]);
});
