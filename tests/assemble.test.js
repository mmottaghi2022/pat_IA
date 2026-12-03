// ============================================================================
// Xdoc assembly — the payload is DERIVED, never hand-written.
//
// The tests are written as the questions a reviewer would ask of a posting:
//   · where did each number come from, and can I see the sentence it came from?
//   · if the paper does not state something, does the system invent it? (no)
//   · does the arithmetic reconcile before a human is asked to sign?
//   · is the reverse-charge position read or guessed? (read)
//   · does "matched" mean someone checked the order and the receipt? (yes)
//
// The last test is the one that matters most: a balanced, catalog-valid entry that
// the document does not support must be refused.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");
const assemble = require("../documents/assemble");
const { heuristicV1 } = require("../documents/extract");

const DIR = path.join(__dirname, "..", "test_doc", "purchase_test_doc");
const readFixture = (name) => fs.readFileSync(path.join(DIR, `${name}.txt`), "utf8");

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

const NAMES = {
  PO: "PO-2026-0151_purchase-order",
  GRN: "GRN-2026-0088_goods-receipt",
  SINV: "SINV-2026-0417_supplier-invoice",
};

/**
 * Persist a fixture the way the pipeline would: extraction, then resolution, then
 * a row in documents + document_extractions. Bypassing conversion is deliberate —
 * these tests are about assembly, and the pipeline has its own tests.
 */
let variant = 0;
function persist(name, { status = "validated", mutate = null } = {}) {
  const extraction = heuristicV1({ markdown: readFixture(name), doclingJson: {}, filename: `${name}.pdf`, pageCount: 1 });
  extraction.line_items = documents.resolve.resolveLines(extraction.line_items).lines;
  if (mutate) mutate(extraction);

  // Each persist() is its own document. Reusing the id made a later variant's
  // extraction the "latest" one for an earlier test — the same trap the pipeline
  // avoids by never rewriting an extraction in place.
  const documentId = `doc-${name}${mutate ? `-v${++variant}` : ""}`;
  pat
    .prepare(
      `INSERT INTO documents (document_id, doc_type, status, original_filename, stored_name, mime_type, size_bytes, sha256, uploaded_by)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(document_id) DO UPDATE SET doc_type = excluded.doc_type, status = excluded.status`
    )
    .run(documentId, extraction.document_type, status, `${name}.pdf`, `${documentId}.pdf`, "application/pdf", 1000, `sha-${documentId}`, "test");
  pat
    .prepare(
      `INSERT INTO document_extractions (extraction_id, document_id, extractor, extractor_version, document_type, payload)
       VALUES (?,?,?,?,?,?)`
    )
    .run(`ex-${name}-${Math.random()}`, documentId, "heuristic-v1", "test", extraction.document_type, JSON.stringify(extraction));
  return { documentId, extraction };
}

const SINV = persist(NAMES.SINV);
persist(NAMES.PO);
persist(NAMES.GRN);

// --- the happy path ---------------------------------------------------------
test("a supplier invoice assembles into ADOC.PUR.INVOICE from what the paper says", () => {
  const a = assemble.assemble(SINV.documentId);

  assert.equal(a.type_code, "ADOC.PUR.INVOICE");
  assert.equal(a.ok, true, JSON.stringify(a.blockers));
  assert.deepEqual(a.pending_envelope, ["doc_number"], "a number is allocated at posting, not at proposal");
  assert.deepEqual(a.needs_input.map((n) => n.field).sort(), ["fx_rate", "fx_rate_date"], "EUR document, USD books");
  assert.equal(a.postable, false, "not postable until the number and the rate exist");
  assert.equal(a.payload.supplier_name, "Meridian Mobility Manufacturing GmbH");
  assert.equal(a.payload.supplier_tax_id, "DE814729301");
  assert.equal(a.payload.invoice_number, "SINV-2026-0417");
  assert.equal(a.payload.due_date, "2026-12-26");
  assert.equal(a.payload.po_reference, "PO-2026-0151");
  assert.equal(a.payload.net_amount, "232200.00");
  assert.equal(a.payload.tax_amount, "0.00");
  assert.equal(a.payload.gross_amount, "232200.00");
  assert.equal(a.payload.line_items.length, 2);
  assert.deepEqual(a.payload.line_items.map((l) => l.amount), ["220000.00", "12200.00"]);
});

test("every field can be traced to its source", () => {
  const a = assemble.assemble(SINV.documentId);

  assert.equal(a.provenance.net_amount.source, "fields.subtotal");
  assert.match(a.provenance.net_amount.quote, /Net Amount EUR 232,200\.00/);
  assert.equal(a.provenance.gross_amount.source, "fields.total");
  assert.equal(a.provenance.po_reference.source, "fields.po_number");
  assert.equal(a.provenance.line_items.source, "line_items(resolved)");
  assert.equal(a.provenance.line_items.rows, 2);
  assert.equal(a.provenance.line_items.resolved, 2);
});

test("the reverse-charge position is read off the two VAT registrations", () => {
  // With the document text in hand the declared treatment wins, and it agrees
  // with what the registrations imply.
  const declared = assemble.assemble(SINV.documentId, { corpus: readFixture(NAMES.SINV) });
  assert.equal(declared.payload.reverse_charge, "intra_eu_b2b");
  assert.equal(declared.provenance.reverse_charge.source, "declared_statement");
  assert.equal(declared.provenance.reverse_charge.supplier_country, "DE");
  assert.equal(declared.provenance.reverse_charge.recipient_country, "NL");

  // Without the text the registrations alone are enough: DE → NL is an
  // intra-community acquisition the recipient self-assesses.
  const byResidency = assemble.assemble(SINV.documentId);
  assert.equal(byResidency.payload.reverse_charge, "intra_eu_b2b");
  assert.equal(byResidency.provenance.reverse_charge.source, "registration_countries");
});

test("matched means the order and the receipt were actually compared", () => {
  const a = assemble.assemble(SINV.documentId);

  assert.equal(a.payload.match_result, "matched");
  assert.equal(a.provenance.match_result.source, "po_grn_invoice");
  assert.ok(a.provenance.match_result.po, "the order it matched to is named");
  assert.ok(a.provenance.match_result.grn, "the receipt it matched to is named");
});

test("once the posting supplies a number and a rate, the entry balances", () => {
  // The two things assembly refuses to invent: the document number (a sequence
  // allocation) and the FX rate (treasury's rate at the tax point).
  const a = assemble.assemble(SINV.documentId, {
    overrides: { doc_number: "AP-INV-2026-0101", fx_rate: "1.0850", fx_rate_date: "2026-11-26", fx_rate_type: "spot", fx_rate_source: "ecb", fx_pair: "EUR/USD" },
  });

  assert.equal(a.ok, true, JSON.stringify(a.blockers));
  assert.equal(a.postable, true, JSON.stringify({ blockers: a.blockers, pending: a.pending_envelope, needs: a.needs_input }));
  assert.equal(a.verdict.ok, true, JSON.stringify(a.verdict.failures));
  const debit = a.verdict.legs.filter((l) => l.side === "debit").reduce((s, l) => s + documents.validate.toMinor(l.amount), 0n);
  const credit = a.verdict.legs.filter((l) => l.side === "credit").reduce((s, l) => s + documents.validate.toMinor(l.amount), 0n);
  assert.equal(debit, credit, "debits equal credits");
  assert.equal(credit, 23220000n, "232,200.00 in minor units");
});

// --- nothing is invented ----------------------------------------------------
test("a missing VAT registration is a blocker, not a default", () => {
  const { documentId } = persist(NAMES.SINV, {
    mutate: (e) => {
      delete e.fields.supplier_tax_id;
      delete e.fields.recipient_tax_id;
    },
  });
  const a = assemble.assemble(documentId);

  assert.equal(a.ok, false);
  assert.equal(a.payload.reverse_charge, undefined, "no position was invented");
  const blocker = a.blockers.find((b) => b.code === "REVERSE_CHARGE_UNDETERMINED");
  assert.ok(blocker, JSON.stringify(a.blockers));
  assert.match(blocker.message, /Guessing changes the input tax/);
});

test("a net amount that the lines do not add up to blocks the proposal", () => {
  const { documentId } = persist(NAMES.SINV, {
    mutate: (e) => {
      e.line_items[0].amount = "22000.00"; // a transposed digit
    },
  });
  const a = assemble.assemble(documentId);

  assert.equal(a.ok, false);
  const blocker = a.blockers.find((b) => b.code === "LINE_SUM_MISMATCH");
  assert.ok(blocker, JSON.stringify(a.blockers));
  assert.equal(blocker.difference, "198000.00", "the lines fall short by 198,000.00");
});

test("a gross that does not equal net + tax blocks the proposal", () => {
  const { documentId } = persist(NAMES.SINV, {
    mutate: (e) => {
      e.fields.total = { ...e.fields.total, value: "230000.00" };
    },
  });
  const a = assemble.assemble(documentId);

  assert.equal(a.ok, false);
  assert.ok(a.blockers.some((b) => b.code === "ENVELOPE_MISMATCH"), JSON.stringify(a.blockers));
});

test("an invoice with no purchase order on file is not 'matched'", () => {
  const { documentId } = persist(NAMES.SINV, {
    mutate: (e) => {
      e.fields.po_number = { ...e.fields.po_number, value: "PO-2099-9999" };
    },
  });
  const a = assemble.assemble(documentId);

  assert.equal(a.payload.match_result, "unmatched");
  assert.equal(a.provenance.match_result.source, "no_po_on_file");
  assert.ok(a.warnings.some((w) => w.code === "THREE_WAY_MATCH_UNMATCHED"));
});

// --- the reviewer can correct, and the correction is visible ----------------
test("an override is recorded as an override, never as something read", () => {
  // H4: the source distinguishes WHO overrode it. By default an override comes from the
  // assistant, and it must not be presented as a reviewer's correction.
  const model = assemble.assemble(SINV.documentId, { overrides: { due_date: "2027-01-15" } });
  assert.equal(model.payload.due_date, "2027-01-15");
  assert.equal(model.provenance.due_date.source, "override(model)");
  assert.match(model.provenance.due_date.note, /NOT read from the document/);

  const human = assemble.assemble(SINV.documentId, { overrides: { due_date: "2027-01-15" }, overrideSource: "reviewer" });
  assert.equal(human.provenance.due_date.source, "override(reviewer)");
  assert.match(human.provenance.due_date.note, /supplied by the reviewer, not read from the document/);
});

// --- what the assembler refuses to do ---------------------------------------
test("a document that binds to no Xdoc is refused with a reason", () => {
  const { documentId } = persist(NAMES.SINV, {
    mutate: (e) => {
      e.document_type = "packing_list";
    },
  });
  const a = assemble.assemble(documentId);

  assert.equal(a.ok, false);
  assert.equal(a.type_code, "WRDOC.PACKING");
  assert.ok(a.blockers.some((b) => b.code === "NO_ASSEMBLY_RECIPE"), JSON.stringify(a.blockers));
});

test("a type the document does not bind to cannot be forced", () => {
  const a = assemble.assemble(SINV.documentId, { xdocType: "ADOC.SAL.INVOICE" });

  assert.equal(a.ok, false);
  assert.ok(a.blockers.some((b) => b.code === "TYPE_NOT_BOUND_TO_DOCUMENT"), JSON.stringify(a.blockers));
});

test("a document with no extraction cannot be assembled", () => {
  const a = assemble.assemble("doc-does-not-exist");

  assert.equal(a.ok, false);
  assert.equal(a.blockers[0].code, "NO_EXTRACTION");
});

test("assembly is replayable: the same document gives the same payload twice", () => {
  const first = assemble.assemble(SINV.documentId);
  const second = assemble.assemble(SINV.documentId);
  assert.deepEqual(second.payload, first.payload);
  assert.deepEqual(second.provenance, first.provenance);
});

// --- reverse charge as a rule, in isolation ---------------------------------
test("reverse charge follows the registrations when the paper says nothing", () => {
  const none = assemble.reverseChargeFor({ supplierTaxId: "NL123456789B01", recipientTaxId: "NL987654321B01", corpus: "" });
  assert.equal(none.value, "none");
  assert.equal(none.source, "registration_countries");

  const intraEu = assemble.reverseChargeFor({ supplierTaxId: "DE814729301", recipientTaxId: "NL823456789B01", corpus: "" });
  assert.equal(intraEu.value, "intra_eu_b2b");

  const imported = assemble.reverseChargeFor({ supplierTaxId: "CH123456789", recipientTaxId: "NL823456789B01", corpus: "" });
  assert.equal(imported.value, "import");
});

test("a declared treatment that contradicts the registrations is a conflict, not a choice", () => {
  const r = assemble.reverseChargeFor({
    supplierTaxId: "NL111111111B01",
    recipientTaxId: "NL823456789B01",
    corpus: "REVERSE CHARGE (ART 196) · intra-community supply",
  });
  assert.equal(r.value, null);
  assert.equal(r.source, "conflict");
  assert.deepEqual(r.conflict.signals, [
    { signal: "declared_statement", value: "intra_eu_b2b" },
    { signal: "registration_countries", value: "none" },
  ]);
});

test("a supplier who charged VAT did not reverse-charge", () => {
  const r = assemble.reverseChargeFor({ supplierTaxId: null, recipientTaxId: null, corpus: "", taxAmount: "75.00" });
  assert.equal(r.value, "none");
  assert.equal(r.source, "tax_charged");
});

test("tax charged on an intra-EU purchase is a conflict, not a domestic invoice", () => {
  const r = assemble.reverseChargeFor({ supplierTaxId: "DE814729301", recipientTaxId: "NL823456789B01", corpus: "", taxAmount: "48375.00" });
  assert.equal(r.value, null);
  assert.equal(r.source, "conflict");
});

// --- through the tool, not just the module ----------------------------------
test("the tool assembles and refuses a hand-written payload it cannot support", async () => {
  const tools = require("../documents/tools");
  documents.configure({ pat });

  // A validated document binds, and the tool returns the derived payload with
  // provenance — not the model's numbers.
  const ok = await tools.run("propose_document_action", {
    document_id: SINV.documentId,
    action_type: "record_invoice",
    xdoc_type: "ADOC.PUR.INVOICE",
    doc_number: "AP-INV-2026-0101",
    overrides: { fx_rate: "1.0850", fx_rate_date: "2026-11-26", fx_rate_type: "spot", fx_rate_source: "ecb", fx_pair: "EUR/USD" },
  });
  assert.equal(ok.success, true, JSON.stringify(ok));
  assert.equal(ok.payload.net_amount, "232200.00");
  assert.equal(ok.provenance.net_amount.source, "fields.subtotal");
  assert.equal(ok.xdoc.legs.length >= 2, true);

  // A payload the document does not support never reaches the kernel.
  const bad = await tools.run("propose_document_action", {
    document_id: SINV.documentId,
    action_type: "record_invoice",
    xdoc_type: "ADOC.PUR.INVOICE",
    payload: { net_amount: "999999.00" },
  });
  assert.equal(bad.success, false);
  assert.equal(bad.code, "XDOC_UNASSEMBLABLE", JSON.stringify(bad.blockers));
  assert.ok(bad.blockers.some((b) => b.code === "LINE_SUM_MISMATCH"), "the invented net does not reconcile with the lines");
  assert.match(bad.note, /do not hand-write the payload/);
});
