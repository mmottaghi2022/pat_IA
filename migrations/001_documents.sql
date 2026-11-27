-- ============================================================================
-- 001_documents.sql — offline document-ingestion harness (SQLite `pat.db`)
--
-- Application-owned state only. Validated financial data still becomes ERP
-- truth exclusively through the existing HIL/accounting approval path in
-- Postgres; nothing here can post a ledger entry.
--
-- Money is stored as decimal STRINGS everywhere (never REAL). Validation does
-- arithmetic in integer minor units.
-- ============================================================================

CREATE TABLE IF NOT EXISTS documents (
  document_id           TEXT PRIMARY KEY,
  status                TEXT NOT NULL DEFAULT 'uploaded'
                          CHECK (status IN ('uploaded','queued','converting','converted',
                                            'needs_review','validated','failed')),
  original_filename     TEXT NOT NULL,
  stored_name           TEXT NOT NULL UNIQUE,      -- randomized, never user-controlled
  mime_type             TEXT NOT NULL,
  size_bytes            INTEGER NOT NULL,
  sha256                TEXT NOT NULL UNIQUE,      -- duplicate guard at the DB level
  page_count            INTEGER,
  doc_type              TEXT NOT NULL DEFAULT 'unknown'
                          CHECK (doc_type IN ('invoice','receipt','bank_statement','contract',
                                              'report','unknown')),
  uploaded_by           TEXT,
  source_channel        TEXT NOT NULL DEFAULT 'api' CHECK (source_channel IN ('api','watch')),
  error                 TEXT,
  attempts              INTEGER NOT NULL DEFAULT 0,
  quarantine_state      TEXT NOT NULL DEFAULT 'clean'
                          CHECK (quarantine_state IN ('clean','scanning','infected','unscanned','skipped')),
  scan_detail           TEXT,
  -- conversion provenance (requirement: parser/model version + config + timing)
  converter             TEXT,
  converter_version     TEXT,
  parser_version        TEXT,
  model_artifact        TEXT,
  conversion_config     TEXT,
  conversion_duration_ms INTEGER,
  converted_at          TEXT,
  created_at            TEXT DEFAULT (datetime('now')),
  updated_at            TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_documents_status  ON documents(status);
CREATE INDEX IF NOT EXISTS idx_documents_created ON documents(created_at);
CREATE INDEX IF NOT EXISTS idx_documents_type    ON documents(doc_type);

-- Immutable artifact registry. Paths are RELATIVE to the storage root and are
-- never exposed through the API or an MCP tool.
CREATE TABLE IF NOT EXISTS document_artifacts (
  artifact_id   TEXT PRIMARY KEY,
  document_id   TEXT NOT NULL REFERENCES documents(document_id) ON DELETE RESTRICT,
  kind          TEXT NOT NULL CHECK (kind IN ('original','docling_json','markdown','page_image','extraction')),
  relative_path TEXT NOT NULL,
  mime_type     TEXT,
  sha256        TEXT,
  bytes         INTEGER,
  page          INTEGER,
  created_at    TEXT DEFAULT (datetime('now')),
  UNIQUE(document_id, kind, relative_path)
);

CREATE INDEX IF NOT EXISTS idx_artifacts_doc ON document_artifacts(document_id);

CREATE TABLE IF NOT EXISTS document_extractions (
  extraction_id     TEXT PRIMARY KEY,
  document_id       TEXT NOT NULL REFERENCES documents(document_id) ON DELETE RESTRICT,
  extractor         TEXT NOT NULL,          -- heuristic-v1 | docling-graph | ollama
  extractor_version TEXT,
  document_type     TEXT NOT NULL,
  payload           TEXT NOT NULL,          -- normalized model (fields + evidence + line_items)
  created_at        TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_extractions_doc ON document_extractions(document_id);

CREATE TABLE IF NOT EXISTS document_validations (
  validation_id TEXT PRIMARY KEY,
  document_id   TEXT NOT NULL REFERENCES documents(document_id) ON DELETE RESTRICT,
  extraction_id TEXT,
  passed        INTEGER NOT NULL,
  failures      TEXT NOT NULL DEFAULT '[]',
  checks        TEXT NOT NULL DEFAULT '[]',
  created_at    TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_validations_doc ON document_validations(document_id);

-- A failed check creates a review item. It never auto-corrects the data.
CREATE TABLE IF NOT EXISTS document_reviews (
  review_id     TEXT PRIMARY KEY,
  document_id   TEXT NOT NULL REFERENCES documents(document_id) ON DELETE RESTRICT,
  validation_id TEXT,
  code          TEXT NOT NULL,
  reason        TEXT NOT NULL,
  severity      TEXT NOT NULL DEFAULT 'blocking' CHECK (severity IN ('blocking','warning')),
  assignee      TEXT,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
  resolved_by   TEXT,
  resolution    TEXT,
  created_at    TEXT DEFAULT (datetime('now')),
  resolved_at   TEXT
);

CREATE INDEX IF NOT EXISTS idx_reviews_doc    ON document_reviews(document_id);
CREATE INDEX IF NOT EXISTS idx_reviews_status ON document_reviews(status);

-- Downstream proposals. 'approved' here authorises a human/ERP workflow to
-- continue; it does NOT write to the ledger itself.
CREATE TABLE IF NOT EXISTS document_actions (
  action_id     TEXT PRIMARY KEY,
  document_id   TEXT NOT NULL REFERENCES documents(document_id) ON DELETE RESTRICT,
  action_type   TEXT NOT NULL
                  CHECK (action_type IN ('record_invoice','record_payment','create_purchase_order','send_supplier_message')),
  payload       TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','approved','rejected')),
  proposed_by   TEXT,
  approved_by   TEXT,
  decision_note TEXT,
  decided_at    TEXT,
  created_at    TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_actions_doc ON document_actions(document_id);

-- Append-only, hash-chained audit trail (same convention as approvals/traces).
CREATE TABLE IF NOT EXISTS document_audit (
  audit_id    TEXT PRIMARY KEY,
  document_id TEXT,
  event       TEXT NOT NULL,
  actor       TEXT,
  detail      TEXT,
  prev_hash   TEXT,
  hash        TEXT,
  created_at  TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_audit_doc ON document_audit(document_id);
