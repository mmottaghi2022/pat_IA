-- ============================================================================
-- 010_house_secretary.sql — the front office.
--
-- Every document that enters or leaves the house gets an identity, custody, a
-- route and a trace. Design: documents/house_secretary.md (decisions 1–7).
--
--   1. the ID is IMMUTABLE. The Xdoc is a TAG applied after ingestion (§3b).
--   2. dates use server time.
--   3. sequence is per corridor per day, gap-free, allocated in a transaction.
--   5. places are a dedicated append-only table.
--   7. every document triggers a workflow, and is closed only when it finishes.
-- ============================================================================

-- --- the attachment section gains tags (design §3b) ------------------------
-- A document is tagged, not rewritten: {hs_id, xdoc, xdoc_no, tag_version}.
-- The ID stays immutable; the tag history lives in hs_trace.
ALTER TABLE documents ADD COLUMN tags TEXT NOT NULL DEFAULT '{}';

-- --- places: append-only. A rename inserts a row and closes the old one. -----
CREATE TABLE IF NOT EXISTS hs_places (
  place_code   TEXT NOT NULL,
  name         TEXT NOT NULL,
  org_node_id  TEXT,
  valid_from   TEXT NOT NULL DEFAULT (datetime('now')),
  valid_to     TEXT,
  superseded_by TEXT,
  PRIMARY KEY (place_code, valid_from)
);

-- --- daily sequence per corridor (decision 3) -------------------------------
CREATE TABLE IF NOT EXISTS hs_sequences (
  corridor TEXT NOT NULL CHECK (corridor IN ('in','out','internal')),
  id_date  TEXT NOT NULL,             -- YYYYMMDD, server date
  last_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (corridor, id_date)
);

-- --- the register -----------------------------------------------------------
CREATE TABLE IF NOT EXISTS hs_register (
  hs_id                 TEXT PRIMARY KEY,   -- IN-ACME-CEO-20260304-001-7F
  corridor              TEXT NOT NULL CHECK (corridor IN ('in','out','internal')),
  id_date               TEXT NOT NULL,
  seq                   INTEGER NOT NULL,
  from_code             TEXT NOT NULL,
  to_code               TEXT NOT NULL,
  to_person             TEXT,               -- exactly one of these three is set
  to_department         TEXT,
  to_company            TEXT,
  direction_party_id    TEXT,               -- core.parties on the 'in' corridor
  counterparty_name     TEXT,               -- display name as printed
  -- NOT a foreign key: hs_places is append-only and its key is
  -- (place_code, valid_from), so place_code alone is not unique. Validity is
  -- checked in house_secretary.js against the current row instead.
  place_code            TEXT,
  created_by_person     TEXT,               -- required on 'out'
  created_by_department TEXT,               -- required on 'out'
  subject               TEXT,
  document_id           TEXT REFERENCES documents(document_id) ON DELETE RESTRICT,
  classification        TEXT,
  tags                  TEXT NOT NULL DEFAULT '{}',   -- {xdoc, xdoc_no, event, desk, tag_version}
  xdoc_ref              TEXT,
  workflow_instance_id  TEXT,               -- decision 7: every document triggers one
  state                 TEXT NOT NULL DEFAULT 'received'
                          CHECK (state IN ('received','identified','stored','ingested','linked',
                                           'filed','forwarded','held','returned','rejected','closed','reopened')),
  handling              TEXT CHECK (handling IN ('auto_filed','forwarded','held','returned','rejected')),
  rule_id               TEXT,
  rule_version          INTEGER,
  assignee              TEXT,
  checksum              TEXT,               -- must equal documents.sha256
  created_at            TEXT DEFAULT (datetime('now')),
  updated_at            TEXT DEFAULT (datetime('now')),
  UNIQUE (corridor, id_date, seq)
);

CREATE INDEX IF NOT EXISTS idx_hs_state     ON hs_register(state);
CREATE INDEX IF NOT EXISTS idx_hs_corridor  ON hs_register(corridor, id_date);
CREATE INDEX IF NOT EXISTS idx_hs_document  ON hs_register(document_id);
CREATE INDEX IF NOT EXISTS idx_hs_assignee  ON hs_register(assignee);

-- --- delivery: the Xdoc PLUS a copy of the original (decision 6) ------------
CREATE TABLE IF NOT EXISTS hs_deliveries (
  delivery_id   TEXT PRIMARY KEY,
  hs_id         TEXT NOT NULL REFERENCES hs_register(hs_id) ON DELETE RESTRICT,
  recipient     TEXT NOT NULL,
  xdoc_ref      TEXT,
  copy_path     TEXT,                 -- artifact path of the delivered copy
  copy_sha256   TEXT,                 -- the copy's own hash: what they received
  trace_hash    TEXT,                 -- chain head at hand-off
  delivered_at  TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_hs_deliveries ON hs_deliveries(hs_id);

-- --- trace: append-only, hash-chained --------------------------------------
CREATE TABLE IF NOT EXISTS hs_trace (
  trace_id    TEXT PRIMARY KEY,
  hs_id       TEXT,
  event       TEXT NOT NULL,
  actor       TEXT NOT NULL,
  rule_id     TEXT,
  rule_version INTEGER,
  detail      TEXT,
  prev_hash   TEXT,
  hash        TEXT,
  created_at  TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_hs_trace ON hs_trace(hs_id, created_at);

CREATE TRIGGER IF NOT EXISTS hs_trace_no_update
BEFORE UPDATE ON hs_trace
BEGIN
  SELECT RAISE(ABORT, 'hs_trace is append-only');
END;

CREATE TRIGGER IF NOT EXISTS hs_trace_no_delete
BEFORE DELETE ON hs_trace
BEGIN
  SELECT RAISE(ABORT, 'hs_trace is append-only');
END;

-- --- the default workflow (decision 7) -------------------------------------
-- A document type with no skill yet still triggers a workflow: register →
-- acknowledge → close. Swapping in a real skill later is a catalog change.
CREATE TABLE IF NOT EXISTS hs_workflow_kinds (
  kind           TEXT PRIMARY KEY,
  skill_name     TEXT NOT NULL,
  steps          TEXT NOT NULL,     -- JSON [{step, role, action}]
  is_system_default INTEGER NOT NULL DEFAULT 1
);
