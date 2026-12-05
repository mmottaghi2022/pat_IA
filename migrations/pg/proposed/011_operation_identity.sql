-- ============================================================================
-- 011 (PROPOSED — applied only in disposable clusters) — durable business-operation identity.
--
-- One row per logical business operation, written in the SAME transaction as its business effect. It is the
-- authority for "has this operation already happened?"; the ledger's uq_events_source_ref_type remains a second,
-- narrower barrier and is not relied on as the primary guarantee (D8 records that its scope is global and
-- therefore unsafe across tenants long-term).
--
-- Key semantics (D1/D3/D4 approved): tenant + organisation + canonical idempotency key. The key is derived by the
-- caller from the business operation (source document + line + scope dimensions), never from the API path, so a
-- duplicate arriving through a different entry point converges on the same row.
-- ============================================================================
CREATE TABLE IF NOT EXISTS platform.operation (
    operation_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id        UUID NOT NULL,
    organisation_id  UUID NOT NULL,
    idempotency_key  TEXT NOT NULL,
    request_hash     TEXT NOT NULL,                 -- SHA-256 over the canonical request (documents/idempotency.rs)
    operation_type   TEXT NOT NULL,
    source_type      TEXT,
    source_id        TEXT,
    source_line_id   TEXT,
    status           TEXT NOT NULL CHECK (status IN ('committed')),
    result           JSONB,                          -- original result, for transparent replay
    ledger_event_id  UUID,
    movement_id      UUID,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- one business effect per operation, scoped to the tenant that owns it
    UNIQUE (tenant_id, organisation_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_operation_source
    ON platform.operation (tenant_id, organisation_id, operation_type, source_type, source_id);

-- Replay and conflict checks read by key; the unique index above is the guarantee.
ALTER TABLE platform.operation ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.operation FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS operation_scope ON platform.operation;
CREATE POLICY operation_scope ON platform.operation
    USING (
        tenant_id = NULLIF(current_setting('patia.tenant_id', true), '')::uuid
        AND organisation_id = NULLIF(current_setting('patia.organisation_id', true), '')::uuid
    )
    WITH CHECK (
        tenant_id = NULLIF(current_setting('patia.tenant_id', true), '')::uuid
        AND organisation_id = NULLIF(current_setting('patia.organisation_id', true), '')::uuid
    );
