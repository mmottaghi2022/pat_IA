// ============================================================================
// tests/document-diagnostics.test.js — failure capture, classification, HIL history, analyst boundary.
// Pure SQLite (`:memory:`): no network, no model, no database cluster.
// ============================================================================
const test = require("node:test");
const assert = require("node:assert");
const Database = require("better-sqlite3");

const diag = require("../documents/diagnostics.js");
const analyst = require("../documents/failure-analyst.js");

function db() {
  const d = new Database(":memory:");
  diag.ensure(d);
  return d;
}

test("every evidentiary signal maps to its own class", () => {
  const cases = {
    source_absent: diag.CLASSES.SOURCE_MISSING,
    conversion_failed: diag.CLASSES.CONVERSION,
    ocr_failed: diag.CLASSES.OCR,
    table_broken: diag.CLASSES.TABLE_LAYOUT,
    extraction_missing_field: diag.CLASSES.EXTRACTION,
    claim_missing_provenance: diag.CLASSES.CLAIM_PROVENANCE,
    not_indexed: diag.CLASSES.INDEXING,
    candidates_empty: diag.CLASSES.CANDIDATE_GENERATION,
    candidate_present_not_top5: diag.CLASSES.RANKING,
    sufficiency_partial: diag.CLASSES.SUFFICIENCY,
    requirement_ambiguous: diag.CLASSES.REQUIREMENT,
  };
  for (const [flag, expected] of Object.entries(cases)) {
    assert.equal(diag.classify({ [flag]: true }), expected, flag);
  }
  // No evidence is not a verdict: it is genuine ambiguity, never "retrieval failure".
  assert.equal(diag.classify({}), diag.CLASSES.AMBIGUITY);
});

test("a failure with no document is refused", () => {
  const d = db();
  assert.throws(() => diag.record(d, { requirement_id: "r1", classification: diag.CLASSES.EXTRACTION }), /document_id/);
});

test("an unknown classification is refused rather than stored", () => {
  const d = db();
  assert.throws(() => diag.record(d, { document_id: "d1", classification: "looks_like_a_bug" }), /unknown failure classification/);
  assert.equal(diag.patterns(d).by_class.length, 0, "nothing was written");
});

test("the original record survives a HIL correction", () => {
  const d = db();
  const { failure_id, classification } = diag.record(d, {
    document_id: "acme-inv-1001.pdf", requirement_id: "xdoc:vendor", query: "vendor name",
    query_lang: "en", evidence: { extraction_missing_field: true }, classified_by: "system",
  });
  assert.equal(classification, diag.CLASSES.EXTRACTION);

  diag.review(d, {
    failure_id, actor: "Marta Ruiz", action: "reclassify",
    classification: diag.CLASSES.TABLE_LAYOUT,
    diagnosis: "the vendor cell absorbed the customer label", correction: "stop the capture at the label boundary",
  });
  const v = diag.view(d, failure_id);
  assert.equal(v.original.classification, diag.CLASSES.EXTRACTION, "history must not rewrite the observation");
  assert.equal(v.effective_classification, diag.CLASSES.TABLE_LAYOUT);
  assert.equal(v.history.length, 1);
  assert.match(v.diagnosis, /absorbed/);

  diag.review(d, { failure_id, actor: "Priya Nair", action: "confirm" });
  const v2 = diag.view(d, failure_id);
  assert.equal(v2.history.length, 2);
  assert.equal(v2.effective_classification, diag.CLASSES.TABLE_LAYOUT, "confirming does not lose the last classification");
});

test("a review must name a reviewer and a valid class", () => {
  const d = db();
  const { failure_id } = diag.record(d, { document_id: "d", classification: diag.CLASSES.AMBIGUITY });
  assert.throws(() => diag.review(d, { failure_id, action: "review" }), /name its reviewer/);
  assert.throws(() => diag.review(d, { failure_id, actor: "a", classification: "nope" }), /unknown classification/);
});

test("patterns count classes and pending reviews without exposing contents", () => {
  const d = db();
  diag.record(d, { document_id: "a", classification: diag.CLASSES.EXTRACTION });
  diag.record(d, { document_id: "b", classification: diag.CLASSES.EXTRACTION });
  const third = diag.record(d, { document_id: "c", classification: diag.CLASSES.RANKING });
  diag.review(d, { failure_id: third.failure_id, actor: "x", action: "confirm" });
  const p = diag.patterns(d);
  assert.equal(p.by_class.find((r) => r.classification === diag.CLASSES.EXTRACTION).n, 2);
  assert.equal(p.pending_review, 2);
  assert.deepEqual(p.recurring.map((r) => r.classification), [diag.CLASSES.EXTRACTION]);
});

test("the analyst is unavailable without a provider, and never pretends otherwise", async () => {
  const a = analyst.available({});
  assert.equal(a.configured, false);
  await assert.rejects(() => analyst.analyse({ failure: { document_id: "d" } }), /analyst unavailable/);
});

test("an analyst proposal is structured, hypothesis-labelled and non-applying", async () => {
  const ask = async () => JSON.stringify({
    observed: ["vendor_name value is 'Acme Metals Bill To: Pat Industries'"],
    hypotheses: ["the capture rule runs past the Vendor: label"],
    probable_stage: diag.CLASSES.EXTRACTION,
    explanation: "value boundary",
    isolated_or_recurring: "recurring",
    proposed_correction: "stop at the next label",
    expected_impact: "vendor exact-match should rise on invoices with Bill To on the same line",
    verification_cases: ["acme-inv-1001", "bosch-inv-77120"],
    uncertainties: ["cannot tell whether other suppliers share the layout"],
  });
  const p = await analyst.analyse({ failure: { document_id: "acme-inv-1001.pdf" }, ask });
  assert.equal(p.probable_stage, diag.CLASSES.EXTRACTION);
  assert.equal(p.isolated_or_recurring, "recurring");
  assert.equal(p.awaiting_human_confirmation, true);
  assert.equal(p.applies_automatically, false, "the analyst may never apply a change");
  assert.equal(p.classified_by, "analyst");
  assert.ok(p.observed.length && p.hypotheses.length, "facts and hypotheses are separate");
});

test("an analyst proposing a stage outside the closed list is refused", async () => {
  const ask = async () => JSON.stringify({ probable_stage: "model_is_stupid", observed: [], hypotheses: [] });
  await assert.rejects(() => analyst.analyse({ failure: { document_id: "d" }, ask }), /unknown stage/);
});
