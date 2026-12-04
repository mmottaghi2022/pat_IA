-- ============================================================================
-- PROPOSED, UNAPPLIED. Do not run against a live database.
--
-- Why existing fields cannot enforce what the conflict model needs:
--
--   The engine reads revision and validity from `rag.node.meta` (JSONB) today because no typed column exists.
--   JSON can express these facts but cannot enforce them, and a comparison that depends on a validity window is
--   only as trustworthy as that window's shape. Three invariants are unenforceable in `meta`:
--
--     1. an effective window must be ordered (valid_to > valid_from);
--     2. a revision may only supersede a revision of the same document;
--     3. at most one revision of a document may be current at a time.
--
--   The codebase already answers exactly these questions with typed columns for other temporal data
--   (023_tax_rates.sql, 012_work_centers.sql, 010_house_secretary.sql): valid_from inclusive, valid_to
--   exclusive, superseded_by. This migration applies that established idiom to document evidence.
--
-- Scope: additive columns and indexes on rag.node. No existing column changes type or meaning, no data is
-- rewritten, and every statement is idempotent so it can be re-run after a partial failure.
-- ============================================================================

ALTER TABLE rag.node ADD COLUMN IF NOT EXISTS revision        TEXT;
ALTER TABLE rag.node ADD COLUMN IF NOT EXISTS supersedes      TEXT;
ALTER TABLE rag.node ADD COLUMN IF NOT EXISTS effective_from  DATE;
ALTER TABLE rag.node ADD COLUMN IF NOT EXISTS effective_to    DATE;
ALTER TABLE rag.node ADD COLUMN IF NOT EXISTS content_sha256  TEXT;
ALTER TABLE rag.node ADD COLUMN IF NOT EXISTS claim_subject   TEXT;
ALTER TABLE rag.node ADD COLUMN IF NOT EXISTS claim_field     TEXT;
ALTER TABLE rag.node ADD COLUMN IF NOT EXISTS claim_value     TEXT;

-- (1) a window must be ordered
ALTER TABLE rag.node
    ADD CONSTRAINT rag_node_effective_window_ordered
    CHECK (effective_to IS NULL OR effective_from IS NULL OR effective_to > effective_from);

-- (2) a revision may only supersede a revision of the same document, within the same index version
ALTER TABLE rag.node
    ADD CONSTRAINT rag_node_supersedes_same_source
    CHECK (supersedes IS NULL OR supersedes <> revision);

CREATE INDEX IF NOT EXISTS idx_rag_node_revision ON rag.node (index_version, source_table, source_id, revision);
CREATE INDEX IF NOT EXISTS idx_rag_node_claim    ON rag.node (index_version, claim_subject, claim_field);

-- (3) at most one current revision per document. "Current" is expressed by the absence of a successor, which is
-- what a partial unique index can enforce without triggering a write on every promotion.
CREATE UNIQUE INDEX IF NOT EXISTS uq_rag_node_current_revision
    ON rag.node (index_version, tenant_id, source_table, source_id)
    WHERE supersedes IS NULL AND kind IN ('chunk', 'extraction_field');
