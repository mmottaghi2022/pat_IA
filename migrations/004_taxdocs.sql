-- ============================================================================
-- 004_taxdocs.sql — add the `tax` family to the Xdoc catalog.
--
-- A taxdoc declares something to an authority about a population that Adoc/wrdoc
-- documents already produced. INVARIANT TAX-1: a taxdoc may only post to tax
-- clearing accounts (2200, 2300, 2400, 2420) — never to a P&L account.
--
-- The children are copied aside because dropping the parent fires ON DELETE
-- CASCADE under better-sqlite3's default foreign_keys=ON, and seed() does not
-- rebuild types a human has edited.
-- ============================================================================

CREATE TEMP TABLE _f AS SELECT * FROM xdoc_fields;
CREATE TEMP TABLE _l AS SELECT * FROM xdoc_legs;

CREATE TABLE xdoc_types_new (
  type_code          TEXT PRIMARY KEY,
  family             TEXT NOT NULL CHECK (family IN ('accounting','warehouse','operations','tax')),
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

-- Restore children whatever the cascade did (idempotent: DELETE then copy back).
DELETE FROM xdoc_fields;
INSERT INTO xdoc_fields SELECT * FROM _f;
DELETE FROM xdoc_legs;
INSERT INTO xdoc_legs SELECT * FROM _l;

DROP TABLE _f;
DROP TABLE _l;

CREATE INDEX IF NOT EXISTS idx_xdoc_types_family ON xdoc_types(family);

-- ---------------------------------------------------------------------------
-- Period lock (spec 10.6 item 3). A taxdoc must not be filed against an open
-- period, otherwise "the return equals the books" is unfalsifiable.
-- `extract_hash` is the join between this SQLite control row and the Postgres
-- ledger extract the figures were taken from.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS period_locks (
  period_key   TEXT PRIMARY KEY,          -- YYYY-MM
  locked_at    TEXT DEFAULT (datetime('now')),
  locked_by    TEXT NOT NULL,
  extract_hash TEXT NOT NULL
);
