-- ============================================================================
-- 009_purchase_types.sql — add the purchase-cycle document types.
--
-- The purchase bench (test_doc/purchase_test_doc/) proved the same thing again, one
-- layer deeper: `purchase_order`, `goods_receipt` and `supplier_invoice` are what the
-- documents actually declare, and none of them existed. A PO was read as an invoice
-- (so a commitment looked like a payable), and a GRN as a packing list.
--
-- `documents.doc_type` carried a CHECK constraint, and SQLite cannot alter one.
-- The table also has five children with ON DELETE RESTRICT, and two triggers that
-- refuse DELETE — so the rebuild has to disarm them, park the children, rebuild,
-- restore, and put the guards back. Dropping the table with the guards in place
-- would abort; dropping it with children attached would either abort (RESTRICT)
-- or silently lose rows (if the constraint were CASCADE).
-- ============================================================================

DROP TRIGGER IF EXISTS documents_evidence_immutable;
DROP TRIGGER IF EXISTS documents_no_delete;

CREATE TEMP TABLE _c_artifacts  AS SELECT * FROM document_artifacts;
CREATE TEMP TABLE _c_extractions AS SELECT * FROM document_extractions;
CREATE TEMP TABLE _c_validations AS SELECT * FROM document_validations;
CREATE TEMP TABLE _c_reviews     AS SELECT * FROM document_reviews;
CREATE TEMP TABLE _c_actions     AS SELECT * FROM document_actions;

DELETE FROM document_artifacts;
DELETE FROM document_extractions;
DELETE FROM document_validations;
DELETE FROM document_reviews;
DELETE FROM document_actions;

CREATE TABLE documents_new (
  document_id           TEXT PRIMARY KEY,
  status                TEXT NOT NULL DEFAULT 'uploaded'
                          CHECK (status IN ('uploaded','queued','converting','converted',
                                            'needs_review','validated','failed')),
  original_filename     TEXT NOT NULL,
  stored_name           TEXT NOT NULL UNIQUE,
  mime_type             TEXT NOT NULL,
  size_bytes            INTEGER NOT NULL,
  sha256                TEXT NOT NULL UNIQUE,
  page_count            INTEGER,
  doc_type              TEXT NOT NULL DEFAULT 'unknown'
                          CHECK (doc_type IN ('invoice','supplier_invoice','purchase_order',
                                              'goods_receipt','proforma_invoice','packing_list',
                                              'receipt','bank_statement','contract',
                                              'report','unknown')),
  uploaded_by           TEXT,
  source_channel        TEXT NOT NULL DEFAULT 'api' CHECK (source_channel IN ('api','watch')),
  error                 TEXT,
  attempts              INTEGER NOT NULL DEFAULT 0,
  quarantine_state      TEXT NOT NULL DEFAULT 'clean'
                          CHECK (quarantine_state IN ('clean','scanning','infected','unscanned','skipped')),
  scan_detail           TEXT,
  converter             TEXT,
  converter_version     TEXT,
  parser_version        TEXT,
  model_artifact        TEXT,
  conversion_config     TEXT,
  conversion_duration_ms INTEGER,
  converted_at          TEXT,
  created_at            TEXT DEFAULT (datetime('now')),
  updated_at            TEXT DEFAULT (datetime('now')),
 -- added by 003 / 007
  owner_type            TEXT,
  owner_id              TEXT,
  retention_policy      TEXT,
  retention_until       TEXT,
  immutable_at          TEXT
);

INSERT INTO documents_new (
  document_id, status, original_filename, stored_name, mime_type, size_bytes, sha256,
  page_count, doc_type, uploaded_by, source_channel, error, attempts, quarantine_state,
  scan_detail, converter, converter_version, parser_version, model_artifact,
  conversion_config, conversion_duration_ms, converted_at, created_at, updated_at,
  owner_type, owner_id, retention_policy, retention_until, immutable_at
)
SELECT
  document_id, status, original_filename, stored_name, mime_type, size_bytes, sha256,
  page_count, doc_type, uploaded_by, source_channel, error, attempts, quarantine_state,
  scan_detail, converter, converter_version, parser_version, model_artifact,
  conversion_config, conversion_duration_ms, converted_at, created_at, updated_at,
  owner_type, owner_id, retention_policy, retention_until, immutable_at
FROM documents;

DROP TABLE documents;
ALTER TABLE documents_new RENAME TO documents;

CREATE INDEX IF NOT EXISTS idx_documents_status  ON documents(status);
CREATE INDEX IF NOT EXISTS idx_documents_created ON documents(created_at);
CREATE INDEX IF NOT EXISTS idx_documents_type    ON documents(doc_type);
CREATE INDEX IF NOT EXISTS idx_documents_owner   ON documents(owner_type, owner_id);
CREATE INDEX IF NOT EXISTS idx_documents_retention ON documents(retention_until);

INSERT INTO document_artifacts   SELECT * FROM _c_artifacts;
INSERT INTO document_extractions SELECT * FROM _c_extractions;
INSERT INTO document_validations SELECT * FROM _c_validations;
INSERT INTO document_reviews     SELECT * FROM _c_reviews;
INSERT INTO document_actions     SELECT * FROM _c_actions;

DROP TABLE _c_artifacts;
DROP TABLE _c_extractions;
DROP TABLE _c_validations;
DROP TABLE _c_reviews;
DROP TABLE _c_actions;

-- put the guards back exactly as 007 defined them
CREATE TRIGGER documents_evidence_immutable
BEFORE UPDATE OF sha256, stored_name, size_bytes, original_filename, mime_type ON documents
BEGIN
  SELECT RAISE(ABORT, 'document evidence is immutable: bytes, hash, name and type cannot be changed');
END;

CREATE TRIGGER documents_no_delete
BEFORE DELETE ON documents
BEGIN
  SELECT RAISE(ABORT, 'documents are evidence: they are retained, never deleted');
END;
