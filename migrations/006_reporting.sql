-- ============================================================================
-- 006_reporting.sql — add the `reporting` family to the Xdoc catalog.
--
-- Financial statements (FS-01 … FS-05) are neither transactions (accounting),
-- movements (warehouse), commitments (operations) nor declarations to an
-- authority (tax). They are CLAIMS about a period, derived from the trial
-- balance, and they post nothing.
--
-- Filing them under `tax` would have subjected them to the TAX-1 invariant and
-- the taxdoc currency rule — checks that mean nothing for a balance sheet and
-- would hide the real ones (articulation, comparatives, declared gaps).
--
-- Same rebuild pattern as 004: the children are copied aside because dropping the
-- parent fires ON DELETE CASCADE under better-sqlite3's default foreign_keys=ON,
-- and seed() deliberately skips types a human has edited.
-- ============================================================================

CREATE TEMP TABLE _rf AS SELECT * FROM xdoc_fields;
CREATE TEMP TABLE _rl AS SELECT * FROM xdoc_legs;

CREATE TABLE xdoc_types_new (
  type_code          TEXT PRIMARY KEY,
  family             TEXT NOT NULL CHECK (family IN ('accounting','warehouse','operations','tax','reporting')),
  short_name         TEXT NOT NULL,
  purpose            TEXT NOT NULL,
  proves_transaction INTEGER NOT NULL DEFAULT 0,
  requires_ledger    INTEGER NOT NULL DEFAULT 1,
  numbering          TEXT,
  movement_type      TEXT,
  movement_context   TEXT,
  next_move_type     TEXT,
  next_move_trigger  TEXT CHECK (next_move_trigger IN ('automatic','awaiting_external','hil_required','none')),
  approval_gate      TEXT NOT NULL DEFAULT 'accounting' CHECK (approval_gate IN ('hil','accounting','ceo','none')),
  workflow_skill_id  TEXT,
  workflow_step      TEXT,
  standard_ref       TEXT,
  catalog_version    INTEGER NOT NULL DEFAULT 1,
  is_system_default  INTEGER NOT NULL DEFAULT 1,
  status             TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('approved','proposed','deprecated')),
  created_at         TEXT DEFAULT (datetime('now')),
  updated_at         TEXT DEFAULT (datetime('now'))
);

INSERT INTO xdoc_types_new SELECT * FROM xdoc_types;
DROP TABLE xdoc_types;
ALTER TABLE xdoc_types_new RENAME TO xdoc_types;

DELETE FROM xdoc_fields;
INSERT INTO xdoc_fields SELECT * FROM _rf;
DELETE FROM xdoc_legs;
INSERT INTO xdoc_legs SELECT * FROM _rl;

DROP TABLE _rf;
DROP TABLE _rl;

CREATE INDEX IF NOT EXISTS idx_xdoc_types_family ON xdoc_types(family);
