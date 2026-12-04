-- ============================================================================
-- 010 (PROPOSED, UNAPPLIED) — database-enforced idempotency for stock movements.
--
-- Why: `ledger.events` already refuses a repeated (source_ref, event_type) via uq_events_source_ref_type, so a
-- retry that reaches the event insert cannot double-post. But that guard only works when the caller supplies a
-- source_ref, and it says nothing about the movement row itself. A movement whose event is not created (or a
-- caller that posts a movement directly) had no database-level protection at all: measured, a replayed receipt
-- created a second movement and a second batch.
--
-- Semantics decided here, deliberately:
--   * the key is (movement_type, item_id, source_ref) — the same document may legitimately produce a receipt and
--     an issue for the same item, and two different documents may use the same reference string;
--   * partial: only rows with a source_ref are constrained. A movement without a document reference is an
--     operational adjustment and may repeat;
--   * this schema has no tenant/organisation columns on core.stock_movements, so the key is global. Two
--     organisations sharing a reference string would collide. Until stock is scoped (the planned move to
--     PostgreSQL for everything), callers must namespace source_ref by organisation.
--
-- NOT APPLIED anywhere. It is exercised only in disposable clusters by scripts/m13-stock-idempotency.sh.
-- ============================================================================
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_movements_document
    ON core.stock_movements (movement_type, item_id, source_ref)
    WHERE source_ref IS NOT NULL;

COMMENT ON INDEX core.uq_stock_movements_document IS
  'One stock movement per (movement_type, item, source document). Partial: references are mandatory to be protected. Global because stock_movements has no tenant/organisation columns yet.';
