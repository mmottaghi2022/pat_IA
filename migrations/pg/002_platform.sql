-- ============================================================================
-- 002_platform.sql — the platform schema: configuration, tenancy, audit, outbox.
--
-- Everything here is *about* the platform rather than about the books. It stays in
-- PostgreSQL because the brief is explicit: one authoritative database, no second runtime
-- store. The ledger keeps its own schema and its own invariants; this one governs how the
-- platform is configured and who may act.
--
-- Three separations that must never collapse into each other:
--
--   platform-wide   → `platform_config_versions` with tenant_id NULL
--   tenant          → `platform_config_versions` with tenant_id set
--   organisation    → `organisation_settings`, keyed by (tenant, organisation)
--
-- A user preference is not configuration: putting it here would let one person's preference
-- become a tenant's rule.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS platform;

-- --- who and where ---------------------------------------------------------
-- A tenant is a professional firm; an organisation is one of its clients. The separation is
-- the whole reason a firm can serve many SMEs without their books touching.
CREATE TABLE IF NOT EXISTS platform.tenant (
    tenant_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name        TEXT NOT NULL,
    is_active   BOOLEAN NOT NULL DEFAULT true,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS platform.organisation (
    organisation_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES platform.tenant(tenant_id) ON DELETE RESTRICT,
    name            TEXT NOT NULL,
    country         CHAR(2),
    is_active       BOOLEAN NOT NULL DEFAULT true,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Membership is the authorisation fact: a user acts for an organisation only if this row
-- exists. Nothing in the API may infer membership from a tenant id in the request.
CREATE TABLE IF NOT EXISTS platform.membership (
    membership_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES platform.tenant(tenant_id) ON DELETE RESTRICT,
    organisation_id UUID NOT NULL REFERENCES platform.organisation(organisation_id) ON DELETE RESTRICT,
    user_id         UUID NOT NULL,
    role            TEXT NOT NULL,
    permissions     TEXT[] NOT NULL DEFAULT '{}',   -- explicit, never implied by the role
    is_active       BOOLEAN NOT NULL DEFAULT true,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, organisation_id, user_id)
);

CREATE TABLE IF NOT EXISTS platform.person (
    user_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id    UUID REFERENCES platform.tenant(tenant_id) ON DELETE RESTRICT,
    name         TEXT NOT NULL,
    email        TEXT,
    is_active    BOOLEAN NOT NULL DEFAULT true,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- --- configuration ---------------------------------------------------------
-- Versions are rows, not columns: a configuration change is a new version, an activation is
-- a state transition, and history stays readable. The runtime loads the highest `active`
-- version for a tenant and validates it before use — the database is authoritative about
-- what was saved, not about whether it is coherent.
CREATE TABLE IF NOT EXISTS platform.platform_config_versions (
    config_version_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id         UUID REFERENCES platform.tenant(tenant_id) ON DELETE RESTRICT,
    version           BIGINT NOT NULL,
    config            JSONB NOT NULL,
    state             TEXT NOT NULL DEFAULT 'draft'
                        CHECK (state IN ('draft', 'active', 'superseded', 'rejected')),
    validation_error  TEXT,
    created_by        TEXT,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    activated_at      TIMESTAMPTZ,
    UNIQUE (tenant_id, version)
);

-- At most one active version per tenant. A platform-wide default is tenant_id NULL, which
-- needs its own partial index because NULLs are distinct in a UNIQUE constraint.
CREATE UNIQUE INDEX IF NOT EXISTS uq_config_one_active_per_tenant
    ON platform.platform_config_versions (tenant_id) WHERE state = 'active' AND tenant_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_config_one_active_global
    ON platform.platform_config_versions ((tenant_id IS NULL)) WHERE state = 'active' AND tenant_id IS NULL;

-- Organisation-specific settings: fiscal year, chart of accounts, inventory rules. Separate
-- from the platform config so that changing one client cannot change another's behaviour.
CREATE TABLE IF NOT EXISTS platform.organisation_settings (
    organisation_id UUID PRIMARY KEY REFERENCES platform.organisation(organisation_id) ON DELETE RESTRICT,
    tenant_id       UUID NOT NULL REFERENCES platform.tenant(tenant_id) ON DELETE RESTRICT,
    fiscal_year_start_month SMALLINT CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
    chart_of_accounts  TEXT,
    inventory_method   TEXT CHECK (inventory_method IN ('fifo_lot','weighted_average','specific_identification')),
    settings        JSONB NOT NULL DEFAULT '{}',
    version         BIGINT NOT NULL DEFAULT 1,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS platform.feature_flag (
    feature         TEXT NOT NULL,
    tenant_id       UUID REFERENCES platform.tenant(tenant_id) ON DELETE CASCADE,
    organisation_id UUID REFERENCES platform.organisation(organisation_id) ON DELETE CASCADE,
    enabled         BOOLEAN NOT NULL DEFAULT false,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (feature, tenant_id, organisation_id)
);

-- --- modules and policies --------------------------------------------------
CREATE TABLE IF NOT EXISTS platform.module_registry (
    module           TEXT PRIMARY KEY,
    version          TEXT NOT NULL,
    requires_config  TEXT[] NOT NULL DEFAULT '{}',  -- config keys this module reads
    state            TEXT NOT NULL DEFAULT 'available'
                       CHECK (state IN ('available','enabled','disabled','failing')),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS platform.policy_versions (
    policy_version_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    policy            TEXT NOT NULL,
    version           BIGINT NOT NULL,
    body              JSONB NOT NULL,
    state             TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','active','superseded')),
    created_by        TEXT,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (policy, version)
);

-- --- audit ------------------------------------------------------------------
-- Append-only, hash-chained (the chain is computed by patia-audit and verified there).
-- The trigger makes "append-only" a property of the table rather than a convention of the
-- code that happens to write it.
CREATE TABLE IF NOT EXISTS platform.audit_event (
    seq           BIGSERIAL PRIMARY KEY,
    event_id      UUID NOT NULL UNIQUE,
    tenant_id     UUID NOT NULL,
    organisation_id UUID,
    actor_id      UUID,
    request_id    UUID,
    action        TEXT NOT NULL,
    subject       TEXT NOT NULL,
    payload       JSONB NOT NULL DEFAULT '{}',
    previous_hash TEXT NOT NULL,
    hash          TEXT NOT NULL,
    recorded_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_tenant_time ON platform.audit_event (tenant_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_subject ON platform.audit_event (subject);

CREATE OR REPLACE FUNCTION platform.audit_is_append_only() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'platform audit events are append-only — record a new event instead';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_append_only ON platform.audit_event;
CREATE TRIGGER trg_audit_append_only
    BEFORE UPDATE OR DELETE ON platform.audit_event
    FOR EACH ROW EXECUTE FUNCTION platform.audit_is_append_only();

-- --- reliable delivery to external systems ---------------------------------
-- An AEAT submission, a Peppol send or any other external call goes through the outbox: the
-- intent is committed with the business transaction, and a worker delivers it. A transaction
-- must never be held open across a network call, and an external system must never be the
-- thing that decides whether the local books are committed.
CREATE TABLE IF NOT EXISTS platform.event_outbox (
    outbox_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     UUID NOT NULL,
    organisation_id UUID,
    topic         TEXT NOT NULL,                 -- e.g. 'aeat.sif.submit'
    payload       JSONB NOT NULL,
    idempotency_key TEXT NOT NULL,
    state         TEXT NOT NULL DEFAULT 'pending'
                    CHECK (state IN ('pending','delivered','failed','abandoned')),
    attempts      INT NOT NULL DEFAULT 0,
    last_error    TEXT,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    delivered_at  TIMESTAMPTZ,
    UNIQUE (topic, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_outbox_due ON platform.event_outbox (state, next_attempt_at) WHERE state = 'pending';

-- --- row-level security ------------------------------------------------
-- Defence in depth for tenant isolation: even a query that forgets its WHERE clause returns
-- nothing outside the tenant the session was opened for. The application still filters; this
-- is the floor, not the ceiling.
ALTER TABLE platform.organisation ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.organisation_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.audit_event ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON platform.organisation;
CREATE POLICY tenant_isolation ON platform.organisation USING (
    tenant_id = current_setting('patia.tenant_id', true)::uuid
);

DROP POLICY IF EXISTS tenant_isolation ON platform.organisation_settings;
CREATE POLICY tenant_isolation ON platform.organisation_settings USING (
    tenant_id = current_setting('patia.tenant_id', true)::uuid
);

DROP POLICY IF EXISTS tenant_isolation ON platform.audit_event;
CREATE POLICY tenant_isolation ON platform.audit_event USING (
    tenant_id = current_setting('patia.tenant_id', true)::uuid
);

-- The owner of the tables is deliberately not BYPASSRLS: a platform that can be asked to
-- ignore its own isolation is a platform where isolation is advisory.
