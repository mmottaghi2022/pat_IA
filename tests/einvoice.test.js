// ============================================================================
// Structured e-invoices: the one invoice format that arrives as data.
//
// The point of these tests is that a UBL file is NOT converted. Running OCR over a
// file that already states its amounts, its VAT categories and its identifiers
// would invent uncertainty the file does not have — and would throw away the one
// thing a PDF never carries: the per-line VAT category.
//
// So the assertions are about what survived, not what was read: the SKU, the
// category, the two registration numbers, and the fact that the same extractor,
// the same catalog and the same assembly handle a UBL invoice and a scanned one.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");
const einvoice = require("../documents/einvoice");

const FIXTURE = path.join(__dirname, "fixtures", "peppol-invoice.xml");
const xml = () => fs.readFileSync(FIXTURE);

const pat = helpers.freshDb();
pat.pragma("foreign_keys = ON");
documents.setup({ pat, migrate: true, watch: false });

pat.exec("CREATE TABLE IF NOT EXISTS objects (object_id TEXT PRIMARY KEY, name TEXT, object_type TEXT, sku TEXT, promotion_status TEXT)");
for (const [sku, id, name, type] of [
  ["SC-S1-100", "4695fa1b-4fc3-4785-bb86-adc513329fba", "PAT Scooter S1 — Complete Vehicle", "product"],
  ["SC-CHG-54", "c99b0a61-876f-4f2d-a769-c0f71f68d118", "Charger 54.6V 4A — EU plug", "part"],
]) {
  pat.prepare("INSERT OR IGNORE INTO objects (object_id, name, object_type, sku, promotion_status) VALUES (?,?,?,?,?)").run(id, name, type, sku, "hil_approved");
}

// --- identification ---------------------------------------------------------
test("a Peppol UBL invoice is recognised by its root and profile", () => {
  const meta = einvoice.detect(xml());
  assert.equal(meta.format, "ubl_invoice");
  assert.match(meta.profile, /peppol.*billing:3\.0/);
});

test("a credit note is not mistaken for an invoice", () => {
  const credit = Buffer.from(xml().toString("utf8").replace(/<(\/?)Invoice\b/g, "<$1CreditNote"));
  assert.equal(einvoice.detect(credit).format, "ubl_creditnote");
  assert.equal(einvoice.toConversion(credit, "cn.xml").parsed.document_type, "credit_note");
});

test("XML that is not an invoice is refused, not guessed at", () => {
  const notInvoice = Buffer.from(`<?xml version="1.0"?><PurchaseOrder xmlns="urn:oasis:names:specification:ubl"><ID>PO-1</ID></PurchaseOrder>`);
  assert.equal(einvoice.detect(notInvoice), null);
  assert.equal(einvoice.isStructured(notInvoice, "po.xml"), false);
  assert.equal(einvoice.toConversion(notInvoice, "po.xml").error.code, "NOT_A_STRUCTURED_INVOICE");
});

// --- what the file states, read as data -------------------------------------
test("the parties, the amounts and the references come straight from the XML", () => {
  const { conversion, parsed } = einvoice.toConversion(xml(), "peppol-invoice.xml");
  assert.equal(parsed.facts.invoice_number, "SINV-2026-0417");
  assert.equal(parsed.facts.supplier_name, "Meridian Mobility Manufacturing GmbH");
  assert.equal(parsed.facts.supplier_tax_id, "DE814729301");
  assert.equal(parsed.facts.customer_tax_id, "NL823456789B01");
  assert.equal(parsed.facts.order_reference, "PO-2026-0151");
  assert.equal(parsed.facts.net_amount, "232200.00");
  assert.equal(parsed.facts.tax_amount, "0.00");
  assert.equal(parsed.facts.gross_amount, "232200.00");
  assert.equal(parsed.facts.currency, "EUR");

  assert.equal(conversion.provenance.converter, "einvoice-ubl");
  assert.match(conversion.provenance.parser_version, /ubl_invoice/);
});

test("the per-line VAT category survives — a PDF would have lost it", () => {
  const { parsed } = einvoice.toConversion(xml());
  assert.equal(parsed.facts.lines.length, 2);
  for (const line of parsed.facts.lines) {
    assert.equal(line.vat_category, "K", "intra-community supply");
    assert.equal(line.vat_rate, "0.00");
    assert.ok(line.sku, "the seller's item id is the resolution key");
  }
  assert.deepEqual(parsed.facts.lines.map((l) => l.sku), ["SC-S1-100", "SC-CHG-54"]);
});

test("the rendered text uses the labels the extractor already knows", () => {
  const { conversion } = einvoice.toConversion(xml());
  assert.match(conversion.markdown, /Invoice No SINV-2026-0417/);
  assert.match(conversion.markdown, /Supplier: Meridian Mobility/);
  assert.match(conversion.markdown, /Supplier VAT ID DE814729301/);
  assert.match(conversion.markdown, /Net Amount EUR 232200\.00/);
  assert.match(conversion.markdown, /INTRA-COMMUNITY SUPPLY/);
  assert.match(conversion.markdown, /REVERSE CHARGE/);
});

// --- end to end through the pipeline ----------------------------------------
test("a UBL invoice is ingested, extracted and resolved without a converter", async () => {
  const { document } = await documents.pipeline.accept(xml(), { filename: "peppol-invoice.xml", mime: "application/xml" }, { uploadedBy: "test", channel: "api" });
  await documents.pipeline.processDocument(document.document_id);

  const row = pat.prepare("SELECT status, doc_type, converter FROM documents WHERE document_id = ?").get(document.document_id);
  assert.equal(row.converter, "einvoice-ubl", "no OCR was involved");

  const extraction = JSON.parse(pat.prepare("SELECT payload FROM document_extractions WHERE document_id = ? ORDER BY created_at DESC LIMIT 1").get(document.document_id).payload);
  assert.equal(extraction.document_type, "supplier_invoice");
  assert.equal(extraction.fields.subtotal.value, "232200.00");
  assert.equal(extraction.fields.supplier_tax_id.value, "DE814729301");
  assert.deepEqual(extraction.line_items.map((l) => l.resolved?.sku), ["SC-S1-100", "SC-CHG-54"]);
  assert.deepEqual(extraction.line_items.map((l) => l.amount), ["220000.00", "12200.00"]);

  // The same assembly the scanned path uses, and the VAT position comes out right.
  const assemble = require("../documents/assemble");
  const a = assemble.assemble(document.document_id);
  assert.equal(a.type_code, "ADOC.PUR.INVOICE");
  assert.equal(a.ok, true, JSON.stringify(a.blockers));
  assert.equal(a.payload.reverse_charge, "intra_eu_b2b");
  assert.equal(a.payload.supplier_tax_id, "DE814729301");
  assert.deepEqual(a.pending_envelope, ["doc_number"]);
});

test("the rendered file is indexed for retrieval like any other document", async () => {
  const { document } = await documents.pipeline.accept(xml(), { filename: "peppol-invoice.xml", mime: "application/xml" }, { uploadedBy: "test", channel: "api" });
  await documents.pipeline.processDocument(document.document_id);
  const { hits } = documents.search.search("Meridian Mobility", { limit: 5 });
  assert.ok(hits.some((h) => h.document_id === document.document_id), "the supplier name is searchable");
});
