-- ============================================================================
-- 025 — document-understanding failure records and HIL diagnosis.
--
-- Two tables, both append-only in practice:
--   document_failures          the original failure evidence, written once and never updated
--   document_failure_history   every review, correction and reclassification, in order
--
-- Why a separate history table rather than columns on the failure: a HIL reviewer's correction must not erase
-- what the system originally observed. The audit is about the *difference* between the two, so overwriting it
-- would destroy the very evidence the mechanism exists to collect.
-- ============================================================================

CREATE TABLE IF NOT EXISTS document_failures (
    failure_id        INTEGER PRIMARY KEY AUTOINCREMENT,
    at                TEXT NOT NULL DEFAULT (datetime('now')),
    document_id       TEXT NOT NULL,
    revision          TEXT,
    organisation_id   TEXT,
    requirement_id    TEXT,                       -- Xdocs requirement, when the failure is a match failure
    query             TEXT,
    query_lang        TEXT,                       -- 'en' | 'es' (Persian is out of scope for this stage)
    candidates        TEXT,                       -- JSON: {lexical:[], semantic:[], hybrid:[]}
    sufficiency       TEXT,
    match_result      TEXT,
    classification    TEXT NOT NULL,              -- one of the twelve classes, see documents/diagnostics.js
    classified_by     TEXT NOT NULL,              -- 'system' | 'hil' | 'analyst'
    evidence_refs     TEXT,                       -- JSON: docling artifacts, extraction spans, claims
    processing_version TEXT,
    notes             TEXT
);

CREATE INDEX IF NOT EXISTS idx_document_failures_doc ON document_failures (document_id);
CREATE INDEX IF NOT EXISTS idx_document_failures_class ON document_failures (classification);
CREATE INDEX IF NOT EXISTS idx_document_failures_requirement ON document_failures (requirement_id);

CREATE TABLE IF NOT EXISTS document_failure_history (
    history_id     INTEGER PRIMARY KEY AUTOINCREMENT,
    at             TEXT NOT NULL DEFAULT (datetime('now')),
    failure_id     INTEGER NOT NULL REFERENCES document_failures(failure_id),
    actor          TEXT NOT NULL,
    action         TEXT NOT NULL,                 -- 'review' | 'reclassify' | 'correct' | 'confirm'
    classification TEXT,
    diagnosis      TEXT,
    correction     TEXT,
    note           TEXT
);

CREATE INDEX IF NOT EXISTS idx_document_failure_history_failure ON document_failure_history (failure_id);
