-- ============================================================================
-- 011_hs_place_fk.sql — remove the impossible foreign key on hs_register.
--
-- 010 declared `place_code REFERENCES hs_places(place_code)`. That cannot work:
-- hs_places is append-only with a composite primary key (place_code, valid_from),
-- so place_code alone has no unique index — SQLite rejects any INSERT with
-- "foreign key mismatch" as soon as foreign_keys is on. The constraint was
-- expressing something the append-only design cannot express; validity is checked
-- in house_secretary.js against the current row instead.
--
-- The table is rebuilt with the same children-preserving pattern as 008/009.
-- ============================================================================

CREATE TEMP TABLE _hs_register AS SELECT * FROM hs_register;

DROP TABLE hs_register;

CREATE TABLE hs_register (
  hs_id                 TEXT PRIMARY KEY,
  corridor              TEXT NOT NULL CHECK (corridor IN ('in','out','internal')),
  id_date               TEXT NOT NULL,
  seq                   INTEGER NOT NULL,
  from_code             TEXT NOT NULL,
  to_code               TEXT NOT NULL,
  to_person             TEXT,
  to_department         TEXT,
  to_company            TEXT,
  direction_party_id    TEXT,
  counterparty_name     TEXT,
  -- NOT a foreign key: see the header. Validated against the current place row.
  place_code            TEXT,
  created_by_person     TEXT,
  created_by_department TEXT,
  subject               TEXT,
  document_id           TEXT REFERENCES documents(document_id) ON DELETE RESTRICT,
  classification        TEXT,
  tags                  TEXT NOT NULL DEFAULT '{}',
  xdoc_ref              TEXT,
  workflow_instance_id  TEXT,
  state                 TEXT NOT NULL DEFAULT 'received'
                          CHECK (state IN ('received','identified','stored','ingested','linked',
                                           'filed','forwarded','held','returned','rejected','closed','reopened')),
  handling              TEXT CHECK (handling IN ('auto_filed','forwarded','held','returned','rejected')),
  rule_id               TEXT,
  rule_version          INTEGER,
  assignee              TEXT,
  checksum              TEXT,
  created_at            TEXT DEFAULT (datetime('now')),
  updated_at            TEXT DEFAULT (datetime('now')),
  UNIQUE (corridor, id_date, seq)
);

INSERT INTO hs_register SELECT * FROM _hs_register;
DROP TABLE _hs_register;

CREATE INDEX IF NOT EXISTS idx_hs_state     ON hs_register(state);
CREATE INDEX IF NOT EXISTS idx_hs_corridor  ON hs_register(corridor, id_date);
CREATE INDEX IF NOT EXISTS idx_hs_document  ON hs_register(document_id);
CREATE INDEX IF NOT EXISTS idx_hs_assignee  ON hs_register(assignee);
