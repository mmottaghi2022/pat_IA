-- ============================================================================
-- 007_retention.sql — Layer 6: retention and immutability.
--
-- The registry's Layer 6 (RT-01 … RT-03) is not a filing; it is the property that
-- makes every other layer admissible. Two controls, both enforced in the database
-- rather than by convention, because a convention is what fails during an audit:
--
--   1. EVIDENCE IS IMMUTABLE. A document's bytes, hash, name and MIME type can
--      never be updated, and a document row can never be deleted. Status and
--      processing metadata still move — those are facts about the document, not
--      the document itself.
--
--   2. THE AUDIT CHAIN IS APPEND-ONLY, like the ledger it describes.
--
-- Retention is a policy per document class, not a column someone remembers to
-- fill in: `retention_policies` seeds the defaults, `documents.retention_*` is
-- written when the document's type is known.
-- ============================================================================

CREATE TABLE IF NOT EXISTS retention_policies (
  policy_key     TEXT PRIMARY KEY,              -- FIN-7Y, STAT-10Y, TAX-6Y, PERM
  description    TEXT NOT NULL,
  years          INTEGER,                       -- NULL = permanent
  legal_basis    TEXT NOT NULL,
  source_types   TEXT NOT NULL DEFAULT '[]',    -- JSON: source document types this covers
  is_system_default INTEGER NOT NULL DEFAULT 1,
  status         TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('approved','proposed','deprecated')),
  created_at     TEXT DEFAULT (datetime('now'))
);

ALTER TABLE documents ADD COLUMN retention_policy TEXT;
ALTER TABLE documents ADD COLUMN retention_until  TEXT;   -- ISO date, NULL = permanent
ALTER TABLE documents ADD COLUMN immutable_at     TEXT;   -- when evidence was sealed

CREATE INDEX IF NOT EXISTS idx_documents_retention ON documents(retention_until);

-- --- evidence immutability ---------------------------------------------------
CREATE TRIGGER IF NOT EXISTS documents_evidence_immutable
BEFORE UPDATE OF sha256, stored_name, size_bytes, original_filename, mime_type ON documents
BEGIN
  SELECT RAISE(ABORT, 'document evidence is immutable: bytes, hash, name and type cannot be changed');
END;

CREATE TRIGGER IF NOT EXISTS documents_no_delete
BEFORE DELETE ON documents
BEGIN
  SELECT RAISE(ABORT, 'documents are evidence: they are retained, never deleted');
END;

-- --- audit chain append-only -------------------------------------------------
CREATE TRIGGER IF NOT EXISTS document_audit_no_update
BEFORE UPDATE ON document_audit
BEGIN
  SELECT RAISE(ABORT, 'document_audit is append-only');
END;

CREATE TRIGGER IF NOT EXISTS document_audit_no_delete
BEFORE DELETE ON document_audit
BEGIN
  SELECT RAISE(ABORT, 'document_audit is append-only');
END;
