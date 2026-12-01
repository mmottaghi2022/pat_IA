-- ============================================================================
-- 016_document_actions.sql — a receipt is a proposalable action too.
--
-- The CHECK in 001 enumerated four downstream actions, written before goods
-- receipts could be assembled. Widening the enum in code alone produced a
-- constraint error at proposal time: the vocabulary lived in two places and only
-- one of them was updated.
--
-- SQLite cannot alter a CHECK, so the table is rebuilt. The rows are copied
-- verbatim and the column names are the 001 ones (payload, decision_note) — a
-- rebuild that renames a column is a migration, not a widening.
-- ============================================================================

PRAGMA foreign_keys = OFF;

CREATE TABLE document_actions_new (
  action_id     TEXT PRIMARY KEY,
  document_id   TEXT NOT NULL REFERENCES documents(document_id) ON DELETE RESTRICT,
  action_type   TEXT NOT NULL
                  CHECK (action_type IN ('record_invoice','record_payment','create_purchase_order','send_supplier_message','record_goods_receipt','adjust_stock')),
  payload       TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','approved','rejected')),
  proposed_by   TEXT,
  approved_by   TEXT,
  decision_note TEXT,
  decided_at    TEXT,
  created_at    TEXT DEFAULT (datetime('now'))
);

INSERT INTO document_actions_new (action_id, document_id, action_type, payload, status, proposed_by, approved_by, decision_note, decided_at, created_at)
  SELECT action_id, document_id, action_type, payload, status, proposed_by, approved_by, decision_note, decided_at, created_at
    FROM document_actions;

DROP TABLE document_actions;
ALTER TABLE document_actions_new RENAME TO document_actions;

CREATE INDEX IF NOT EXISTS idx_actions_doc ON document_actions(document_id);

PRAGMA foreign_keys = ON;
