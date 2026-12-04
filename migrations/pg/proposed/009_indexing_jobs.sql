-- ============================================================================
-- PROPOSED, UNAPPLIED. Applied only in disposable test/harness clusters.
--
-- Can `platform.event_outbox` host document-indexing jobs? Measured against the existing definition
-- (migrations/pg/002_platform.sql:170):
--
--   ✔ UNIQUE (topic, idempotency_key)        -> a repeated artifact notification cannot create a second job
--   ✔ tenant_id / organisation_id            -> scope is part of the row
--   ✔ attempts / last_error / next_attempt_at -> retry representation
--   ✔ idx_outbox_due on (state, next_attempt_at) WHERE state='pending'
--
--   ✘ no lease columns          -> a worker cannot own a row, so two workers can claim the same job and a
--                                  crashed worker leaves the row indistinguishable from an active one
--   ✘ state CHECK has no 'processing' -> in-flight work cannot be represented without abusing 'delivered'
--   ✘ no error classification   -> a deterministic validation failure is retried like an outage
--   ✘ no last_attempt_at        -> attempt timing is unrecoverable
--   ✘ no RLS                    -> the outbox is the one platform table with tenant data and no policy
--
-- So the existing table needs an extension, not a replacement: no second queue, no second database. Every
-- statement is additive and idempotent.
-- ============================================================================

-- 1. in-flight state + a permanent-failure state that is distinct from 'failed' (retryable)
ALTER TABLE platform.event_outbox DROP CONSTRAINT IF EXISTS event_outbox_state_check;
ALTER TABLE platform.event_outbox
    ADD CONSTRAINT event_outbox_state_check
    CHECK (state IN ('pending','processing','delivered','failed','abandoned'));

-- 2. lease / ownership
ALTER TABLE platform.event_outbox ADD COLUMN IF NOT EXISTS claimed_by      TEXT;
ALTER TABLE platform.event_outbox ADD COLUMN IF NOT EXISTS claimed_at      TIMESTAMPTZ;
ALTER TABLE platform.event_outbox ADD COLUMN IF NOT EXISTS lease_until     TIMESTAMPTZ;
ALTER TABLE platform.event_outbox ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ;
-- 'transient' (retry), 'permanent' (bad input, never retried) and 'authorisation' (a permission or
-- configuration failure: never retried automatically, because retrying a missing grant just burns attempts).
ALTER TABLE platform.event_outbox ADD COLUMN IF NOT EXISTS error_class     TEXT
    CHECK (error_class IS NULL OR error_class IN ('transient','permanent','authorisation'));

-- 3. claiming: due pending rows, plus processing rows whose lease has expired, so recovery is a single query
CREATE INDEX IF NOT EXISTS idx_outbox_claimable
    ON platform.event_outbox (next_attempt_at, lease_until)
    WHERE state IN ('pending','processing');

CREATE INDEX IF NOT EXISTS idx_outbox_scope
    ON platform.event_outbox (tenant_id, organisation_id, topic);

-- 4. the outbox holds tenant data and had no policy; the worker runs as a restricted role, so the database
--    must be able to enforce the boundary if the application ever filters wrongly.
ALTER TABLE platform.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.event_outbox FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS outbox_scope ON platform.event_outbox;
CREATE POLICY outbox_scope ON platform.event_outbox
    USING (
        tenant_id = NULLIF(current_setting('patia.tenant_id', true), '')::uuid
        AND (
            organisation_id IS NULL
            OR organisation_id = NULLIF(current_setting('patia.organisation_id', true), '')::uuid
        )
    )
    WITH CHECK (
        tenant_id = NULLIF(current_setting('patia.tenant_id', true), '')::uuid
        AND (
            organisation_id IS NULL
            OR organisation_id = NULLIF(current_setting('patia.organisation_id', true), '')::uuid
        )
    );
