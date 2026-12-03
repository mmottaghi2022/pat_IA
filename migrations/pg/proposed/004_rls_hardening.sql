-- ============================================================================
-- PROPOSED — NOT APPLIED. No script applies this file to a live database.
--
--   migrations/pg/proposed/005_rls_hardening.sql
--
-- Makes the platform's row-level security *effective*, and adds the organisation-level boundary
-- underneath the tenant boundary.
--
-- Why this exists (measured, see documents/M12_RLS_IMPACT_MAP.md):
--   · the policies in 002_platform.sql are ENABLE without FORCE, so the table owner bypasses them;
--   · the application connects as `pat`, which `initdb -U pat` makes a SUPERUSER — and RLS never
--     applies to a superuser, FORCE or not. So today RLS is decoration;
--   · an empty (not absent) `patia.tenant_id` made the policy raise `''::uuid`, turning a forgotten
--     scope into a 500 instead of an empty result. Failing closed must be quiet and total.
--
-- Preconditions (both are separate, approved steps):
--   1. a NOSUPERUSER, NOBYPASSRLS application role exists and services connect with it;
--   2. every write path sets `patia.tenant_id` with SET LOCAL inside its transaction
--      (patia_persistence::ScopedTransaction).
--
-- Rollback: `ALTER TABLE … NO FORCE ROW LEVEL SECURITY;` restores today's behaviour exactly.
-- ============================================================================

-- --- tenant + organisation scope, read from the transaction -------------------
-- A helper so the policy text is one line and the semantics live in one place. STABLE because it
-- reads a GUC; STRICT is wrong here (the setting may legitimately be absent).
CREATE OR REPLACE FUNCTION platform.current_tenant() RETURNS uuid AS $$
    SELECT NULLIF(current_setting('patia.tenant_id', true), '')::uuid;
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION platform.current_organisation() RETURNS uuid AS $$
    SELECT NULLIF(current_setting('patia.organisation_id', true), '')::uuid;
$$ LANGUAGE sql STABLE;

-- --- columns the audit writer needs (additive) -----------------------------
-- The writer (patia-audit::record) stores how authority was established and whether a signature was
-- verified. `signature_status`: 0 = NOT_VERIFIED, 1 = VERIFIED, 2 = FAILED. Defaulting to 0 is the
-- honest default today: `core.approvals.signature` is a stub and nothing verifies it.
ALTER TABLE platform.audit_event ADD COLUMN IF NOT EXISTS authority        TEXT;
ALTER TABLE platform.audit_event ADD COLUMN IF NOT EXISTS signature_status SMALLINT NOT NULL DEFAULT 0
    CHECK (signature_status IN (0, 1, 2));

-- --- tenant-scoped tables ---------------------------------------------------
ALTER TABLE platform.organisation        ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.organisation        FORCE  ROW LEVEL SECURITY;
ALTER TABLE platform.organisation_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.organisation_settings FORCE  ROW LEVEL SECURITY;
ALTER TABLE platform.audit_event         ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.audit_event         FORCE  ROW LEVEL SECURITY;
ALTER TABLE platform.membership          ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.membership          FORCE  ROW LEVEL SECURITY;
ALTER TABLE platform.platform_config_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.platform_config_versions FORCE  ROW LEVEL SECURITY;

-- Policies are dropped and recreated: a policy's text is the security boundary, so a change to it
-- must be a deliberate migration rather than a surprising OR REPLACE.
DROP POLICY IF EXISTS tenant_isolation ON platform.organisation;
CREATE POLICY tenant_isolation ON platform.organisation
    USING (tenant_id = platform.current_tenant());

DROP POLICY IF EXISTS tenant_isolation ON platform.organisation_settings;
CREATE POLICY tenant_isolation ON platform.organisation_settings
    USING (tenant_id = platform.current_tenant());

DROP POLICY IF EXISTS tenant_isolation ON platform.audit_event;
CREATE POLICY tenant_isolation ON platform.audit_event
    USING (tenant_id = platform.current_tenant())
    WITH CHECK (tenant_id = platform.current_tenant());   -- an audit row cannot be written for someone else

DROP POLICY IF EXISTS tenant_isolation ON platform.membership;
CREATE POLICY tenant_isolation ON platform.membership
    USING (tenant_id = platform.current_tenant());

DROP POLICY IF EXISTS tenant_isolation ON platform.platform_config_versions;
CREATE POLICY tenant_isolation ON platform.platform_config_versions
    -- A platform-wide default row has tenant_id NULL; it is readable by every tenant and writable by
    -- none of them through this role (the WITH CHECK demands a real tenant).
    USING (tenant_id IS NULL OR tenant_id = platform.current_tenant())
    WITH CHECK (tenant_id = platform.current_tenant());

-- --- the organisation boundary UNDER the tenant boundary --------------------
-- Tenant membership must not imply access to every organisation of that tenant (an accounting firm
-- serving many clients). A policy on the organisation row is the wrong place for that: the caller is
-- authorised for *specific* organisations, so the restriction belongs to a membership predicate.
CREATE OR REPLACE FUNCTION platform.may_act_for(p_organisation uuid) RETURNS boolean AS $$
    SELECT
        platform.current_organisation() IS NOT NULL
        AND p_organisation = platform.current_organisation()
        AND EXISTS (
            SELECT 1 FROM platform.membership m
             WHERE m.organisation_id = p_organisation
               AND m.tenant_id = platform.current_tenant()
               AND m.is_active
        );
$$ LANGUAGE sql STABLE;
