-- ============================================================================
-- PROPOSED — NOT APPLIED. No script applies this file to a live database.
--
--   migrations/pg/proposed/006_organisation_isolation.sql
--
-- The audit established tenant isolation; organisation isolation was **policy-only**. This is the
-- concrete proposal that makes it a database invariant for the tables M12 actually reads — without
-- touching the ledger, whose isolation model is "one deployment, one tenant" (see the deployment
-- section of documents/M12_P0A_REPORT.md and the impact map).
--
-- Decision (recorded in documents/M12_ORG_ISOLATION.md): **C — explicit ownership plus policy.**
--
--   · explicit ownership: `rag.node.organisation_id` (already in 005) says who owns a fact;
--     NULL means tenant-shared *reference* material (the regulatory register, the Xdoc catalogue),
--     which every organisation of the tenant may read and only a build may create;
--   · policy: row-level security compares that ownership against the organisation the *service*
--     declared, and against the membership register — never against a client-supplied id;
--   · the ledger keeps no tenant/organisation columns: adding them would be a reviewed migration for
--     a requirement that does not exist yet (single-tenant deployments).
--
-- Preconditions: 002 (platform), 004 (FORCE RLS + helpers), 005 (rag schema).
-- Rollback: DROP the three functions and the policies added here; the columns in 005 stay.
-- ============================================================================

-- --- who is acting, and for which organisation ------------------------------
-- `patia.user_id` is set by the service from the verified execution context, in the same
-- transaction as `patia.tenant_id` (patia_persistence::ScopedTransaction). It is a *claim the
-- service makes*, which is why it is not used alone: every predicate below also requires a live
-- membership row.
CREATE OR REPLACE FUNCTION platform.current_user() RETURNS uuid AS $$
    SELECT NULLIF(current_setting('patia.user_id', true), '')::uuid;
$$ LANGUAGE sql STABLE;

-- Tenant-wide reading is a permission, and the service proves it by setting the flag after
-- `patia_runtime::policy` authorised `Action::RagReadTenantWide`. A missing flag reads as "no".
CREATE OR REPLACE FUNCTION platform.tenant_wide_read() RETURNS boolean AS $$
    SELECT coalesce(NULLIF(current_setting('patia.tenant_wide', true), ''), 'off') = 'on';
$$ LANGUAGE sql STABLE;

/**
 * May the current actor read evidence owned by `p_organisation`?
 *
 * Three ways to be allowed, and no fourth:
 *   · the row is tenant-shared reference material (organisation_id IS NULL);
 *   · it belongs to the organisation declared for this transaction, and the actor is an active
 *     member of it;
 *   · the actor holds the tenant-wide read permission (proved by the flag) and is an active member
 *     of the tenant.
 * Anything else — including a valid tenant with the wrong organisation — reads zero rows.
 */
CREATE OR REPLACE FUNCTION platform.may_read_organisation(p_organisation uuid) RETURNS boolean AS $$
    SELECT
        p_organisation IS NULL
        OR (
            p_organisation = platform.current_organisation()
            AND EXISTS (
                SELECT 1 FROM platform.membership m
                 WHERE m.organisation_id = p_organisation
                   AND m.tenant_id = platform.current_tenant()
                   AND m.is_active
                   AND (platform.current_user() IS NULL OR m.user_id = platform.current_user())
            )
        )
        OR (
            platform.tenant_wide_read()
            AND EXISTS (
                SELECT 1 FROM platform.membership m
                 WHERE m.tenant_id = platform.current_tenant()
                   AND m.is_active
                   AND (platform.current_user() IS NULL OR m.user_id = platform.current_user())
            )
        );
$$ LANGUAGE sql STABLE;

/** Writing is stricter than reading: reference material is not writable here at all. */
CREATE OR REPLACE FUNCTION platform.may_write_organisation(p_organisation uuid) RETURNS boolean AS $$
    SELECT
        p_organisation IS NOT NULL
        AND p_organisation = platform.current_organisation()
        AND EXISTS (
            SELECT 1 FROM platform.membership m
             WHERE m.organisation_id = p_organisation
               AND m.tenant_id = platform.current_tenant()
               AND m.is_active
               AND (platform.current_user() IS NULL OR m.user_id = platform.current_user())
        );
$$ LANGUAGE sql STABLE;

-- --- the fact tables --------------------------------------------------------
-- One indexed column per organisation-owned table so the predicate is a lookup, not a scan of the
-- membership table per row. (005 already carries organisation_id; these indexes make the policy
-- affordable and are the only structural addition here.)
CREATE INDEX IF NOT EXISTS idx_rag_node_org      ON rag.node (tenant_id, organisation_id);
CREATE INDEX IF NOT EXISTS idx_rag_feedback_org  ON rag.feedback (tenant_id);

-- Nodes: replaced policies, because the organisation predicate must be in the policy itself — a
-- service-side filter alone is what "policy-only isolation" meant.
DROP POLICY IF EXISTS rag_tenant_isolation ON rag.node;
CREATE POLICY rag_organisation_isolation ON rag.node
    USING (
        tenant_id = platform.current_tenant()
        AND platform.may_read_organisation(organisation_id)
    )
    WITH CHECK (
        tenant_id = platform.current_tenant()
        AND platform.may_write_organisation(organisation_id)
    );

-- Edges inherit the ownership of the node they start from: a traversal cannot hop into another
-- organisation's evidence through an edge that happens to be in the same version.
DROP POLICY IF EXISTS rag_version_isolation ON rag.edge;
CREATE POLICY rag_organisation_isolation ON rag.edge
    USING (
        EXISTS (
            SELECT 1 FROM rag.node n
             WHERE n.index_version = rag.edge.index_version
               AND n.node_id = rag.edge.from_node
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM rag.node n
             WHERE n.index_version = rag.edge.index_version
               AND n.node_id = rag.edge.from_node
        )
    );

-- Embeddings follow their node.
DROP POLICY IF EXISTS rag_version_isolation ON rag.embedding;
CREATE POLICY rag_organisation_isolation ON rag.embedding
    USING (
        EXISTS (
            SELECT 1 FROM rag.node n
             WHERE n.index_version = rag.embedding.index_version
               AND n.node_id = rag.embedding.node_id
        )
    );

-- Feedback is signed evidence about one organisation's document or procedure. It is scoped to the
-- tenant *and* the organisation the feedback was recorded for; the row carries no organisation column
-- in 005, so the boundary is carried by the node it points at (`subject_ref` names the node).
-- Until 007 adds `organisation_id` to feedback, the tenant predicate is the enforced boundary and the
-- organisation boundary is enforced by the consumer (asserted in tests). This comment is the explicit
-- record of that gap rather than a silent omission.
DROP POLICY IF EXISTS rag_tenant_isolation ON rag.feedback;
CREATE POLICY rag_tenant_isolation ON rag.feedback
    USING (tenant_id = platform.current_tenant())
    WITH CHECK (tenant_id = platform.current_tenant());

-- --- platform settings are per organisation as well -------------------------
-- organisation_settings already carries organisation_id; its policy was tenant-only.
DROP POLICY IF EXISTS tenant_isolation ON platform.organisation_settings;
CREATE POLICY organisation_isolation ON platform.organisation_settings
    USING (
        tenant_id = platform.current_tenant()
        AND platform.may_read_organisation(organisation_id)
    )
    WITH CHECK (
        tenant_id = platform.current_tenant()
        AND platform.may_write_organisation(organisation_id)
    );
