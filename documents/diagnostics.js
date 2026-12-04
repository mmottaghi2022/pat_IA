// ============================================================================
// Document-understanding failure records, HIL diagnosis and the analyst boundary.
//
// The pipeline loses information at several distinct places (conversion, extraction, claims, indexing,
// candidate generation, ranking, sufficiency, requirement interpretation). Recording a failure without saying
// *which* of those it was produces a number that looks like a diagnosis and is not one. So every failure here
// carries one of twelve classes, a classifier (`system` | `hil` | `analyst`), and an append-only history:
// a HIL correction never overwrites what the system originally saw.
//
// The analyst (see failure-analyst.js) may *propose*; it cannot write a classification as `hil`, cannot touch
// the index, and cannot change an extraction rule.
// ============================================================================

const CLASSES = Object.freeze({
  SOURCE_MISSING: "source_information_absent",
  CONVERSION: "docling_conversion_failure",
  OCR: "ocr_failure",
  TABLE_LAYOUT: "table_or_layout_failure",
  EXTRACTION: "extraction_failure",
  CLAIM_PROVENANCE: "claim_normalisation_or_provenance_failure",
  INDEXING: "indexing_failure",
  CANDIDATE_GENERATION: "candidate_generation_failure",
  RANKING: "ranking_failure",
  SUFFICIENCY: "evidence_sufficiency_failure",
  REQUIREMENT: "requirement_interpretation_failure",
  AMBIGUITY: "genuine_ambiguity",
});

const VALID = new Set(Object.values(CLASSES));

/** Default classification from observed evidence. Deliberately conservative: unknown evidence is ambiguity. */
function classify(input) {
  const evidence = input || {};
  if (evidence.source_absent) return CLASSES.SOURCE_MISSING;
  if (evidence.conversion_failed) return CLASSES.CONVERSION;
  if (evidence.ocr_failed) return CLASSES.OCR;
  if (evidence.table_broken) return CLASSES.TABLE_LAYOUT;
  if (evidence.extraction_missing_field) return CLASSES.EXTRACTION;
  if (evidence.claim_missing_provenance) return CLASSES.CLAIM_PROVENANCE;
  if (evidence.not_indexed) return CLASSES.INDEXING;
  if (evidence.candidates_empty) return CLASSES.CANDIDATE_GENERATION;
  if (evidence.candidate_present_not_top5) return CLASSES.RANKING;
  if (evidence.sufficiency_partial) return CLASSES.SUFFICIENCY;
  if (evidence.requirement_ambiguous) return CLASSES.REQUIREMENT;
  return CLASSES.AMBIGUITY;
}

function ensure(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS document_failures (
      failure_id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL DEFAULT (datetime('now')),
      document_id TEXT NOT NULL, revision TEXT, organisation_id TEXT, requirement_id TEXT,
      query TEXT, query_lang TEXT, candidates TEXT, sufficiency TEXT, match_result TEXT,
      classification TEXT NOT NULL, classified_by TEXT NOT NULL, evidence_refs TEXT,
      processing_version TEXT, notes TEXT);
    CREATE TABLE IF NOT EXISTS document_failure_history (
      history_id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL DEFAULT (datetime('now')),
      failure_id INTEGER NOT NULL REFERENCES document_failures(failure_id), actor TEXT NOT NULL,
      action TEXT NOT NULL, classification TEXT, diagnosis TEXT, correction TEXT, note TEXT);
  `);
}

function record(db, failure) {
  ensure(db);
  const cls = failure.classification || classify(failure.evidence || {});
  if (!VALID.has(cls)) throw new Error(`unknown failure classification: ${cls}`);
  if (!failure.document_id) throw new Error("document_id is required: a failure with no document is not evidence");
  const info = db.prepare(`INSERT INTO document_failures
      (document_id, revision, organisation_id, requirement_id, query, query_lang, candidates,
       sufficiency, match_result, classification, classified_by, evidence_refs, processing_version, notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    failure.document_id, failure.revision || null, failure.organisation_id || null,
    failure.requirement_id || null, failure.query || null, failure.query_lang || null,
    failure.candidates ? JSON.stringify(failure.candidates) : null,
    failure.sufficiency || null, failure.match_result || null,
    cls, failure.classified_by || "system",
    failure.evidence_refs ? JSON.stringify(failure.evidence_refs) : null,
    failure.processing_version || null, failure.notes || null,
  );
  return { failure_id: Number(info.lastInsertRowid), classification: cls };
}

/** Append a HIL review. The original row is never updated; the history carries the correction. */
function review(db, { failure_id, actor, action = "review", classification, diagnosis, correction, note }) {
  ensure(db);
  if (!failure_id) throw new Error("failure_id is required");
  if (!actor) throw new Error("a HIL review must name its reviewer");
  if (classification && !VALID.has(classification)) throw new Error(`unknown classification: ${classification}`);
  db.prepare(`INSERT INTO document_failure_history
      (failure_id, actor, action, classification, diagnosis, correction, note)
      VALUES (?,?,?,?,?,?,?)`).run(failure_id, actor, action, classification || null,
      diagnosis || null, correction || null, note || null);
  return { failure_id, action, actor };
}

/**
 * Current view of a failure: the system's original record plus the latest HIL state. Never a rewrite — the
 * `original` object is returned untouched so a caller cannot accidentally "correct" history in place.
 */
function view(db, failureId) {
  ensure(db);
  const original = db.prepare("SELECT * FROM document_failures WHERE failure_id = ?").get(failureId);
  if (!original) return null;
  const history = db.prepare("SELECT * FROM document_failure_history WHERE failure_id = ? ORDER BY history_id").all(failureId);
  const last = history.filter((h) => h.classification).slice(-1)[0];
  return {
    original,
    history,
    effective_classification: last ? last.classification : original.classification,
    reviewed: history.length > 0,
    diagnosis: history.filter((h) => h.diagnosis).slice(-1)[0]?.diagnosis || null,
    correction: history.filter((h) => h.correction).slice(-1)[0]?.correction || null,
  };
}

/** Distribution and recurring patterns. Counts only — no document contents. */
function patterns(db, { minCount = 2 } = {}) {
  ensure(db);
  const byClass = db.prepare(`SELECT classification, count(*) AS n FROM document_failures GROUP BY 1 ORDER BY n DESC`).all();
  const pending = db.prepare(`SELECT count(*) AS n FROM document_failures f
      WHERE NOT EXISTS (SELECT 1 FROM document_failure_history h WHERE h.failure_id = f.failure_id)`).get().n;
  return { by_class: byClass, pending_review: pending, recurring: byClass.filter((r) => r.n >= minCount) };
}

module.exports = { CLASSES, VALID, classify, record, review, view, patterns, ensure };
