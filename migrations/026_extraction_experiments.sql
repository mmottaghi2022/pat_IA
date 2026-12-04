-- ============================================================================
-- 026 — extraction / conversion experiment records.
--
-- One row per experiment run: configuration, corpus version, the metrics measured against independently
-- transcribed ground truth, and the failure notes. Written by scripts/audit-documents.js, read by the
-- dashboard. Deliberately separate from the active baseline: nothing here changes what the pipeline does.
-- ============================================================================
CREATE TABLE IF NOT EXISTS extraction_experiments (
    experiment_id   INTEGER PRIMARY KEY AUTOINCREMENT,
    at              TEXT NOT NULL DEFAULT (datetime('now')),
    corpus_version  TEXT NOT NULL,
    extractor       TEXT NOT NULL,
    docling_mode    TEXT,
    metrics         TEXT NOT NULL,          -- JSON
    per_document    TEXT,                   -- JSON: per-document results
    notes           TEXT
);
CREATE INDEX IF NOT EXISTS idx_extraction_experiments_at ON extraction_experiments (at);
