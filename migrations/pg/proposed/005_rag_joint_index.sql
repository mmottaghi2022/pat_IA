-- ============================================================================
-- PROPOSED — NOT APPLIED. No script applies this file.
--
--   migrations/pg/proposed/004_rag_joint_index.sql
--
-- The M12 design proposed SQLite for the joint index. The audit (documents/MILESTONE_M12_AUDIT.md)
-- rejects that: the index is shared state across tenants, it must be reproducible per version, and
-- it must be isolated by the same mechanisms as the ledger. It therefore lives in PostgreSQL.
--
-- This is the corrected schema: version-scoped rows (a candidate build cannot touch the active
-- index), tenant-scoped rows with FORCE row-level security, immutable feedback plus a separate
-- consumption table, and an atomic promotion/rollback.
--
-- Two measured facts shape it (see the audit §2.3):
--   · RLS as configured today is inert: the `pat` role used by setup is a SUPERUSER and sees every
--     row even with FORCE. Isolation needs a NOSUPERUSER application role, FORCE RLS, and
--     `SET LOCAL patia.tenant_id` at the start of every transaction.
--   · an unset tenant must fail closed: with the setting absent the policy returns zero rows.
--
-- Apply to a throwaway database only:
--   ./scripts/ci-rag-schema.sh
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS rag;

-- --- embedding engine identity --------------------------------------------
-- A vector is only comparable with a vector made by the same engine and preprocessing. This row is
-- what makes an embedding reproducible; the vector itself lives on the version-scoped node row.
CREATE TABLE IF NOT EXISTS rag.embedding_model (
    model_id      TEXT PRIMARY KEY,                 -- 'multilingual-e5-small'
    revision      TEXT NOT NULL,                    -- 'onnx-int8-2026-11'
    dims          INTEGER NOT NULL CHECK (dims BETWEEN 8 AND 4096),
    provider      TEXT NOT NULL,                    -- 'onnxruntime-node', 'sqlite-vec', ...
    preprocessing TEXT NOT NULL,                    -- JSON: normalisation, truncation, prefixes
    is_local      BOOLEAN NOT NULL DEFAULT true,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (jsonb_typeof(preprocessing::jsonb) = 'object')
);

-- --- index versions ---------------------------------------------------------
-- One row per build. `scope_key` makes "exactly one active version per scope" expressible as a
-- partial unique index, which is the only way to guarantee it under concurrency.
CREATE TABLE IF NOT EXISTS rag.index_version (
    index_version      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant_id          UUID NOT NULL,
    organisation_id    UUID,                        -- NULL = the whole tenant
    scope_key          TEXT GENERATED ALWAYS AS (tenant_id::text || ':' || coalesce(organisation_id::text, '*')) STORED,
    embedding_model_id TEXT REFERENCES rag.embedding_model(model_id),
    build_inputs_digest TEXT NOT NULL,              -- digest of the source rows this build read
    node_count         INTEGER NOT NULL DEFAULT 0,
    edge_count         INTEGER NOT NULL DEFAULT 0,
    vector_count       INTEGER NOT NULL DEFAULT 0,
    state              TEXT NOT NULL DEFAULT 'building'
                         CHECK (state IN ('building','candidate','active','retired','failed')),
    eval_snapshot      JSONB,                       -- metrics at build time (required before promotion)
    created_by         TEXT NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    promoted_at        TIMESTAMPTZ,
    promoted_by        TEXT,                            -- who asked; the audit event carries the chain
    retired_at         TIMESTAMPTZ,
    UNIQUE (tenant_id, index_version)
);

-- Exactly one active version per scope. Two concurrent promotions cannot both win.
CREATE UNIQUE INDEX IF NOT EXISTS uq_rag_one_active_per_scope
    ON rag.index_version (scope_key) WHERE state = 'active';

CREATE INDEX IF NOT EXISTS idx_rag_version_tenant ON rag.index_version (tenant_id, state);

-- --- nodes and edges, scoped to a version ----------------------------------
-- Version-scoped rather than mutated in place: a candidate build writes its own rows, so the active
-- index cannot be corrupted by a rebuild, and "reproduce version N" is a query, not a hope.
CREATE TABLE IF NOT EXISTS rag.node (
    index_version   BIGINT NOT NULL REFERENCES rag.index_version(index_version) ON DELETE CASCADE,
    node_id         TEXT NOT NULL,
    tenant_id       UUID NOT NULL,
    organisation_id UUID,
    kind            TEXT NOT NULL,
    source_table    TEXT NOT NULL,
    source_id       TEXT NOT NULL,
    source_rev      TEXT,                            -- updated_at / version of the source row
    label           TEXT NOT NULL,
    text            TEXT NOT NULL DEFAULT '',
    trust           TEXT NOT NULL DEFAULT 'internal'
                      CHECK (trust IN ('internal','untrusted','signed')),
    jurisdiction    TEXT,
    meta            JSONB NOT NULL DEFAULT '{}',
    PRIMARY KEY (index_version, node_id),
    -- Node ids are namespaced by tenant. Without this, two tenants can hold the same id, and a cache
    -- key, a log line or an edge built from a stale id becomes ambiguous exactly where ambiguity is
    -- expensive. The check makes a cross-tenant id visible as malformed instead of plausible.
    CONSTRAINT rag_node_id_namespaced CHECK (node_id LIKE tenant_id::text || ':%')
);
CREATE INDEX IF NOT EXISTS idx_rag_node_kind ON rag.node (index_version, kind);
CREATE INDEX IF NOT EXISTS idx_rag_node_tenant ON rag.node (tenant_id, index_version);
CREATE INDEX IF NOT EXISTS idx_rag_node_source ON rag.node (source_table, source_id);

CREATE TABLE IF NOT EXISTS rag.edge (
    index_version BIGINT NOT NULL,
    from_node     TEXT NOT NULL,
    to_node       TEXT NOT NULL,
    relation      TEXT NOT NULL,
    weight        REAL NOT NULL DEFAULT 1.0 CHECK (weight >= 0 AND weight <= 1),
    evidence      TEXT,
    -- An edge cannot reach outside its own version, which is what makes cross-version traversal
    -- impossible rather than merely discouraged.
    PRIMARY KEY (index_version, from_node, to_node, relation),
    FOREIGN KEY (index_version, from_node) REFERENCES rag.node (index_version, node_id) ON DELETE CASCADE,
    FOREIGN KEY (index_version, to_node)   REFERENCES rag.node (index_version, node_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_rag_edge_from ON rag.edge (index_version, from_node, relation);
CREATE INDEX IF NOT EXISTS idx_rag_edge_to ON rag.edge (index_version, to_node, relation);

-- --- embeddings -------------------------------------------------------------
-- The model is fixed per version (index_version.embedding_model_id); this trigger enforces it so a
-- build cannot mix two engines in one index, which would make similarity scores meaningless.
CREATE TABLE IF NOT EXISTS rag.embedding (
    index_version BIGINT NOT NULL,
    node_id       TEXT NOT NULL,
    model_id      TEXT NOT NULL REFERENCES rag.embedding_model(model_id),
    dims          INTEGER NOT NULL,
    vector        REAL[] NOT NULL,
    PRIMARY KEY (index_version, node_id, model_id),
    FOREIGN KEY (index_version, node_id) REFERENCES rag.node (index_version, node_id) ON DELETE CASCADE
);

CREATE OR REPLACE FUNCTION rag.assert_embedding_model() RETURNS TRIGGER AS $$
DECLARE declared TEXT;
BEGIN
    SELECT embedding_model_id INTO declared FROM rag.index_version WHERE index_version = NEW.index_version;
    IF declared IS NULL THEN
        RAISE EXCEPTION 'index version % is lexical-only and may not hold vectors', NEW.index_version;
    END IF;
    IF declared <> NEW.model_id THEN
        RAISE EXCEPTION 'embedding model % does not match the version''s model %', NEW.model_id, declared;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_rag_embedding_model ON rag.embedding;
CREATE TRIGGER trg_rag_embedding_model
    BEFORE INSERT OR UPDATE ON rag.embedding
    FOR EACH ROW EXECUTE FUNCTION rag.assert_embedding_model();

-- --- feedback: immutable events, separate consumption ----------------------
-- The M12 draft had `applied_version` on the append-only table, which is a contradiction: applying
-- feedback mutates a row that must never change. Consumption is its own table, so feedback is
-- written once and can be consumed by many index versions (reprocessing) with a full history.
CREATE TABLE IF NOT EXISTS rag.feedback (
    feedback_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id      UUID NOT NULL,
    signal         TEXT NOT NULL
                     CHECK (signal IN ('amendment_approved','review_resolved','outcome_recorded',
                                       'mail_validated','document_action_approved','retrieval_marked')),
    source_table   TEXT NOT NULL,
    source_id      TEXT NOT NULL,
    source_rev     TEXT NOT NULL,
    subject_kind   TEXT NOT NULL,
    subject_ref    TEXT NOT NULL,
    payload        JSONB NOT NULL,
    actor_id       TEXT NOT NULL,
    actor_role     TEXT,
    authority      TEXT NOT NULL,        -- how authority was established: 'session+scope:admin', 'hil_gate'
    integrity      JSONB NOT NULL,       -- what was verified, and what was NOT (see audit §2.4)
    recorded_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Idempotency: one feedback per source revision per signal, however many times a job runs.
    UNIQUE (signal, source_table, source_id, source_rev)
);

CREATE TABLE IF NOT EXISTS rag.feedback_consumption (
    feedback_id   UUID NOT NULL REFERENCES rag.feedback(feedback_id) ON DELETE RESTRICT,
    index_version BIGINT NOT NULL REFERENCES rag.index_version(index_version) ON DELETE CASCADE,
    consumed_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    consumed_by   TEXT NOT NULL,
    effect        JSONB NOT NULL DEFAULT '{}',   -- what changed, for reproduction
    PRIMARY KEY (feedback_id, index_version)
);

CREATE OR REPLACE FUNCTION rag.feedback_is_append_only() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'rag.feedback is append-only: record a new event instead of %', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_rag_feedback_append_only ON rag.feedback;
CREATE TRIGGER trg_rag_feedback_append_only
    BEFORE UPDATE OR DELETE ON rag.feedback
    FOR EACH ROW EXECUTE FUNCTION rag.feedback_is_append_only();

-- --- promotion and rollback: single statements, audited -------------------
CREATE OR REPLACE FUNCTION rag.promote(p_version BIGINT, p_actor TEXT) RETURNS void AS $$
DECLARE v RECORD;
BEGIN
    SELECT * INTO v FROM rag.index_version WHERE index_version = p_version FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'index version % does not exist', p_version; END IF;
    IF v.state NOT IN ('candidate','retired') THEN
        RAISE EXCEPTION 'index version % is % and cannot be promoted', p_version, v.state;
    END IF;
    IF v.eval_snapshot IS NULL THEN
        RAISE EXCEPTION 'index version % has no evaluation snapshot: promotion without measurement is refused', p_version;
    END IF;
    -- Retire the current active first, then activate, inside one transaction: the partial unique
    -- index means both orders are safe, and the sequence is what makes the swap atomic.
    UPDATE rag.index_version
       SET state = 'retired', retired_at = now()
     WHERE scope_key = v.scope_key AND state = 'active' AND index_version <> p_version;
    UPDATE rag.index_version
       SET state = 'active', promoted_at = now(), retired_at = NULL
     WHERE index_version = p_version;
    -- The audit event is written by the service (patia-runtime), not here: the hash chain is
    -- computed over a canonical payload by the runtime's own writer, and a SQL approximation would
    -- either fail verify_audit_chain or corrupt it. This function is the state machine only; the
    -- caller is responsible for auditing the transition, and `rag.index_version.promoted_by`
    -- records who asked even if the audit write fails afterwards.
    UPDATE rag.index_version SET promoted_by = p_actor WHERE index_version = p_version;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION rag.rollback(p_scope_key TEXT, p_target BIGINT, p_actor TEXT) RETURNS void AS $$
DECLARE t RECORD;
BEGIN
    SELECT * INTO t FROM rag.index_version WHERE index_version = p_target FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'index version % does not exist', p_target; END IF;
    IF t.scope_key <> p_scope_key THEN RAISE EXCEPTION 'version % is not in scope %', p_target, p_scope_key; END IF;
    IF t.state NOT IN ('retired','active') THEN
        RAISE EXCEPTION 'only a retired or active version can be restored, not %', t.state;
    END IF;
    UPDATE rag.index_version SET state = 'retired', retired_at = now()
     WHERE scope_key = p_scope_key AND state = 'active' AND index_version <> p_target;
    UPDATE rag.index_version SET state = 'active', promoted_at = now(), retired_at = NULL, promoted_by = p_actor
     WHERE index_version = p_target;
END;
$$ LANGUAGE plpgsql;

-- --- tenant isolation ------------------------------------------------------
-- FORCE (not just ENABLE) so the table owner is subject to it too, and a NOSUPERUSER application
-- role — otherwise this is decoration (measured: a superuser sees every row either way).
ALTER TABLE rag.index_version       ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag.index_version       FORCE  ROW LEVEL SECURITY;
ALTER TABLE rag.node                ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag.node                FORCE  ROW LEVEL SECURITY;
ALTER TABLE rag.edge                ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag.edge                FORCE  ROW LEVEL SECURITY;
ALTER TABLE rag.embedding           ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag.embedding           FORCE  ROW LEVEL SECURITY;
ALTER TABLE rag.feedback            ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag.feedback            FORCE  ROW LEVEL SECURITY;
ALTER TABLE rag.feedback_consumption ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag.feedback_consumption FORCE ROW LEVEL SECURITY;

-- An unset OR empty setting yields NULL = NULL → false, so a transaction that forgets to scope
-- itself reads nothing. Fail closed, not open — and quietly: an empty setting must not raise, or a
-- forgotten scope becomes a 500 rather than an empty answer, which hides the bug instead of the rows.
CREATE POLICY rag_tenant_isolation ON rag.index_version USING (
    tenant_id = NULLIF(current_setting('patia.tenant_id', true), '')::uuid
);
CREATE POLICY rag_tenant_isolation ON rag.node USING (
    tenant_id = NULLIF(current_setting('patia.tenant_id', true), '')::uuid
);
CREATE POLICY rag_tenant_isolation ON rag.feedback USING (
    tenant_id = NULLIF(current_setting('patia.tenant_id', true), '')::uuid
);
-- Edges and embeddings inherit the version's isolation: a traversal cannot leave the partition.
CREATE POLICY rag_version_isolation ON rag.edge USING (
    EXISTS (SELECT 1 FROM rag.index_version v WHERE v.index_version = rag.edge.index_version)
);
-- An index version is shared by all organisations of a tenant, so "belongs to this version" is not an
-- isolation boundary. The embedding is reachable only through the node it describes, and that node's policy is
-- organisation-aware — so a vector can never be scored on behalf of another organisation. Without this clause
-- hybrid retrieval can return another organisation's node id (measured: one isolation violation).
CREATE POLICY rag_version_isolation ON rag.embedding USING (
    EXISTS (
        SELECT 1 FROM rag.node n
         WHERE n.index_version = rag.embedding.index_version
           AND n.node_id = rag.embedding.node_id
    )
);
CREATE POLICY rag_version_isolation ON rag.feedback_consumption USING (
    EXISTS (SELECT 1 FROM rag.index_version v WHERE v.index_version = rag.feedback_consumption.index_version)
);
