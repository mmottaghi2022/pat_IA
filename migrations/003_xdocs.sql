-- ============================================================================
-- 003_xdocs.sql — internal document (Xdoc) catalog.
--
-- NAMING, which decides the whole model:
--
--   documents   = the ATTACHMENT SECTION. Any file related to any object
--                 (a scooter's CAD drawing, a supplier's signed contract PDF,
--                 a scanned invoice). Evidence, not business truth. Lives here
--                 in `documents`, addressable per object via owner_type/owner_id.
--
--   Xdocs       = INTERNAL DOCUMENTS. The typed business event a source document
--                 proves or describes. Four families (tax added by 004):
--                   Adoc  — accounting: proves a transaction (invoice, payment,
--                           credit note, journal entry, bank reconciliation)
--                   wrdoc — warehouse: describes a movement (receipt, issue,
--                           transfer, adjustment, shipment)
--                   Xdoc  — operations: commitments and approvals that move no
--                           money and no stock yet (purchase order, object
--                           approval, contract)
--                   taxdoc— tax: declarations to an authority about a population
--                           that Adoc/wrdoc already produced (see 004_taxdocs)
--
-- Every Xdoc type is a SYSTEM DEFAULT: seeded from the catalog below, versioned,
-- and bound to the workflow that already exists for it (skills.skill_id) plus the
-- existing account-mapping table (core.movement_account_mapping) for its legs.
--
-- The catalog tables are data, not code: a new Xdoc type is a row + fields +
-- legs, promoted through the HIL gate like a skill — no deploy.
-- ============================================================================

CREATE TABLE IF NOT EXISTS xdoc_types (
  type_code          TEXT PRIMARY KEY,              -- ADOC.PUR.INVOICE
  family             TEXT NOT NULL CHECK (family IN ('accounting','warehouse','operations')),
  short_name         TEXT NOT NULL,
  purpose            TEXT NOT NULL,                 -- what it proves / describes, in one line
  proves_transaction INTEGER NOT NULL DEFAULT 0,    -- Adoc: yes; wrdoc/Xdoc: no
  requires_ledger    INTEGER NOT NULL DEFAULT 1,    -- does posting touch ledger.entries?
  numbering          TEXT,                          -- document number pattern
  movement_type      TEXT,                          -- FK-ish to core.movement_account_mapping
  movement_context   TEXT,
  next_move_type     TEXT,                          -- what this normally triggers next
  next_move_trigger  TEXT CHECK (next_move_trigger IN ('automatic','awaiting_external','hil_required','none')),
  approval_gate      TEXT NOT NULL DEFAULT 'accounting' CHECK (approval_gate IN ('hil','accounting','ceo','none')),
  workflow_skill_id  TEXT,                          -- skills.skill_id, when a skill exists
  workflow_step      TEXT,                          -- which step of that skill this Xdoc fulfils
  standard_ref       TEXT,                          -- accounting standard / legal basis
  catalog_version    INTEGER NOT NULL DEFAULT 1,
  is_system_default  INTEGER NOT NULL DEFAULT 1,
  status             TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('approved','proposed','deprecated')),
  created_at         TEXT DEFAULT (datetime('now')),
  updated_at         TEXT DEFAULT (datetime('now'))
);

-- Required data per Xdoc type. `required = 0` documents optional fields that are
-- still standard-conformant to capture (kept explicit so the extractor knows to
-- look for them rather than silently ignoring them).
CREATE TABLE IF NOT EXISTS xdoc_fields (
  type_code    TEXT NOT NULL REFERENCES xdoc_types(type_code) ON DELETE CASCADE,
  field        TEXT NOT NULL,
  data_type    TEXT NOT NULL CHECK (data_type IN ('string','decimal','integer','date','currency','uuid','enum','array','object')),
  required     INTEGER NOT NULL DEFAULT 1,
  enum_values  TEXT,                                -- JSON array when data_type = enum
  notes        TEXT,
  standard_ref TEXT,
  PRIMARY KEY (type_code, field)
);

-- Double-entry template. `amount_expr` is resolved against the validated payload;
-- account CODES are resolved to account_ids at post time (the ledger stays the
-- source of truth for the chart of accounts).
CREATE TABLE IF NOT EXISTS xdoc_legs (
  type_code    TEXT NOT NULL REFERENCES xdoc_types(type_code) ON DELETE CASCADE,
  leg_no       INTEGER NOT NULL,
  side         TEXT NOT NULL CHECK (side IN ('debit','credit')),
  account_code TEXT NOT NULL,
  amount_expr  TEXT NOT NULL,          -- total | net | tax | line.amount | payload.<field>
  condition    TEXT,                   -- e.g. 'direction=incoming', 'tax_amount>0'
  -- A leg slot may offer ALTERNATIVES selected by `condition` (our bank account is
  -- 1001/1002/1004; the debit is GRNI when a GRN exists, else inventory). Keying
  -- by (type_code, leg_no) alone would collapse those into one row and silently
  -- drop the entry's other half.
  PRIMARY KEY (type_code, leg_no, account_code)
);

CREATE INDEX IF NOT EXISTS idx_xdoc_types_family ON xdoc_types(family);
CREATE INDEX IF NOT EXISTS idx_xdoc_fields_type  ON xdoc_fields(type_code);

-- ---------------------------------------------------------------------------
-- `documents` is the attachment section for ANY object, not just ingestion.
-- A scooter's CAD file, a signed contract, a photo of a damaged crate: all are
-- documents attached to an owner. Ingestion fills source_channel='api'|'watch';
-- attachments added by hand can use source_channel='attach' with a CAD/other type.
-- ---------------------------------------------------------------------------
ALTER TABLE documents ADD COLUMN owner_type TEXT;   -- object | party | xdoc | workflow | null
ALTER TABLE documents ADD COLUMN owner_id   TEXT;   -- object_id / party_id / xdoc id

CREATE INDEX IF NOT EXISTS idx_documents_owner ON documents(owner_type, owner_id);
