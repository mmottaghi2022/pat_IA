-- ============================================================================
-- 021_legal_hold.sql — a legal hold is a state, not the absence of a date.
--
-- Debug_1 M4: `setHold()` recorded a hold by setting `retention_until = NULL`, and
-- `assign()` overwrote that column unconditionally. So re-processing a held document (a
-- re-conversion, a new extractor) silently released the hold — and a held document was
-- indistinguishable from one kept permanently by policy.
--
-- The hold is now its own flag. `assign()` refuses to move the date while it is set.
-- ============================================================================

ALTER TABLE documents ADD COLUMN legal_hold INTEGER NOT NULL DEFAULT 0;

-- Documents held before this column existed were stored as "no retention date with a
-- policy assigned". Backfill them so the flag tells the truth.
UPDATE documents
   SET legal_hold = 1
 WHERE retention_policy IS NOT NULL
   AND retention_until IS NULL
   AND immutable_at IS NOT NULL;
