-- ============================================================================
-- PROPOSED — NOT APPLIED. No script applies this file to a live database.
--
--   migrations/pg/proposed/007_feedback_ownership_and_eval.sql
--
-- Stage 5.1 + 5.6 prerequisites:
--   · feedback gains explicit organisation ownership (the audit's blocker 1);
--   · a lexical index on nodes, so retrieval has a full-text method that is not a LIKE scan;
--   · `rag.eval_run`, so a promotion can be justified by stored measurements instead of an honour
--     system (the audit's blocker: promotion evidence was a JSONB blob with no history).
--
-- Depends on 004 (RLS helpers), 005 (rag schema) and 006 (organisation predicates).
-- Rollback: DROP the trigger and the two columns' default (columns stay, harmless); DROP TABLE
-- rag.eval_run; DROP INDEX the FTS index. No data is rewritten.
-- ============================================================================

-- --- feedback: explicit organisation ownership ------------------------------
-- Historical rows cannot be safely attributed: the organisation was never recorded, and guessing one
-- would make a repair look like evidence. So the column is nullable and the *verified* flag records
-- what actually happened:
--
--   organisation_id NOT NULL AND organisation_verified = true   → owned, verified at submission
--   organisation_id IS NULL     AND organisation_verified = false → historical, unresolved
--
-- A historical row stays tenant-scoped and may be consumed only for the tenant as a whole — never as
-- one organisation's knowledge. The trigger below refuses a new row without a verified organisation,
-- so the unresolved state cannot be created again.
ALTER TABLE rag.feedback ADD COLUMN IF NOT EXISTS organisation_id UUID;
ALTER TABLE rag.feedback ADD COLUMN IF NOT EXISTS organisation_verified BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_rag_feedback_org ON rag.feedback (tenant_id, organisation_id);

-- The append-only trigger from 005 already refuses UPDATE and DELETE, which is also what prevents an
-- organisation from being *changed* after submission. This trigger adds the write-time requirement.
CREATE OR REPLACE FUNCTION rag.require_verified_feedback_owner() RETURNS TRIGGER AS $$
BEGIN
    IF NEW.organisation_id IS NULL OR NEW.organisation_verified IS NOT TRUE THEN
        RAISE EXCEPTION
            'feedback must name a verified organisation (organisation_id + organisation_verified = true); historical rows stay unresolved rather than being guessed'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_rag_feedback_owner ON rag.feedback;
CREATE TRIGGER trg_rag_feedback_owner
    BEFORE INSERT ON rag.feedback
    FOR EACH ROW EXECUTE FUNCTION rag.require_verified_feedback_owner();

-- Feedback isolation: the organisation predicate, with the historical case stated explicitly. An
-- unresolved row is visible only to a tenant-wide reader — it is not one organisation's knowledge, and
-- it must not be attributed to the organisation that happens to be asking.
DROP POLICY IF EXISTS rag_tenant_isolation ON rag.feedback;
CREATE POLICY rag_feedback_isolation ON rag.feedback
    USING (
        tenant_id = platform.current_tenant()
        AND (
            -- owned feedback: the same membership-derived predicate 006 uses for every other evidence row
            -- (note: `may_read_organisation(NULL)` is true for *shared reference material*, which feedback
            -- is not — so the NULL case is handled separately below, not by that predicate)
            (organisation_id IS NOT NULL AND platform.may_read_organisation(organisation_id))
            -- historical rows with no recorded owner: visible only to a tenant-wide reader, never attributed
            OR (organisation_id IS NULL AND platform.tenant_wide_read())
        )
    )
    WITH CHECK (
        tenant_id = platform.current_tenant()
        AND organisation_id = platform.current_organisation()
        AND organisation_verified
        AND platform.may_write_organisation(organisation_id)
    );

-- Consumption inherits the feedback's boundary: a consumption row says "this version used that
-- evidence", so it is readable only when the feedback itself is. The join is the predicate — no
-- duplicated ownership column that could drift.
DROP POLICY IF EXISTS rag_version_isolation ON rag.feedback_consumption;
CREATE POLICY rag_feedback_consumption_isolation ON rag.feedback_consumption
    USING (
        EXISTS (SELECT 1 FROM rag.feedback f WHERE f.feedback_id = rag.feedback_consumption.feedback_id)
    )
    WITH CHECK (
        EXISTS (SELECT 1 FROM rag.feedback f WHERE f.feedback_id = rag.feedback_consumption.feedback_id)
    );

-- --- lexical retrieval ------------------------------------------------------
-- `simple` (not `english`): the postings are business text with SKUs, codes and Spanish/Dutch terms;
-- a language-specific stemmer would silently change what "source" matches.
ALTER TABLE rag.node ADD COLUMN IF NOT EXISTS search tsvector
    GENERATED ALWAYS AS (to_tsvector('simple', coalesce(label, '') || ' ' || coalesce(text, ''))) STORED;

CREATE INDEX IF NOT EXISTS idx_rag_node_search ON rag.node USING GIN (search);

-- --- evaluation runs -------------------------------------------------------
-- SCHEMA CHANGE (documented reason, Stage 6 §5): the first version of this table could not represent
-- what an evaluation run actually needs, and the gap was found by trying to write one:
--
--   · `dataset` conflated the *group* (literal/paraphrase/joint/security/adversarial) with the *split*
--     (dev/held-out) — it allowed 'heldout' as a group and had no adversarial group at all, so a
--     dev run and a held-out run of the same group were indistinguishable;
--   · no thresholds were stored, so "pass" could not be re-justified later: the numbers that decided
--     it would live only in code, and §6 requires thresholds to be configurable and versioned;
--   · no embedder identity, so "measured without vectors" and "measured with a model" produced
--     indistinguishable rows;
--   · no failure/abstention summary, so a failed execution looked the same as a low score;
--   · no baseline marker, so §6's "the first accepted baseline is the comparison reference" had
--     nowhere to live.
--
-- This table has never been applied to any database (007 is under proposed/ and runs only inside the
-- disposable harnesses), so this is a review-time correction to a proposal, not a migration of data.
CREATE TABLE IF NOT EXISTS rag.eval_run (
    eval_run_id    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant_id      UUID NOT NULL,
    organisation_id UUID,
    index_version  BIGINT NOT NULL REFERENCES rag.index_version(index_version) ON DELETE CASCADE,
    -- the evaluation group, and the split it came from: two independent facts
    dataset        TEXT NOT NULL CHECK (dataset IN ('literal','paraphrase','joint','security','adversarial')),
    split          TEXT NOT NULL CHECK (split IN ('dev','heldout')),
    dataset_version TEXT NOT NULL,            -- 'v1', bumped whenever a case changes
    dataset_digest TEXT NOT NULL,             -- sha256 of the canonical dataset, so a score cannot be re-attributed
    config_digest  TEXT NOT NULL,             -- ranking/fusion configuration the run used
    embedder       TEXT NOT NULL DEFAULT 'none',   -- model identity, or 'none' for NoEmbedder
    thresholds     JSONB NOT NULL,            -- the exact numbers that decided `pass`
    thresholds_version TEXT NOT NULL,         -- 'v1-uncalibrated', 'v2-calibrated-on-dev', …
    metrics        JSONB NOT NULL,            -- per-group metrics, NOT_EVALUABLE markers, per-language recall
    failures       JSONB NOT NULL DEFAULT '{}',    -- execution errors and abstention summary, kept separate from metrics
    is_baseline    BOOLEAN NOT NULL DEFAULT false,  -- the accepted comparison reference for this scope
    pass           BOOLEAN NOT NULL,
    evaluated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    evaluated_by   TEXT NOT NULL,
    -- One row per (version, group, split, dataset, config, thresholds): re-running the same evaluation is
    -- idempotent; changing any input is a new row, and history is never overwritten.
    UNIQUE (index_version, dataset, split, dataset_version, dataset_digest, config_digest, thresholds_version)
);

-- At most one accepted baseline per tenant scope: the reference cannot silently move.
CREATE UNIQUE INDEX IF NOT EXISTS uq_rag_eval_one_baseline_per_tenant
    ON rag.eval_run (tenant_id) WHERE is_baseline;

ALTER TABLE rag.eval_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag.eval_run FORCE ROW LEVEL SECURITY;
CREATE POLICY rag_eval_tenant_isolation ON rag.eval_run
    USING (tenant_id = platform.current_tenant())
    WITH CHECK (tenant_id = platform.current_tenant());

-- Evaluation history is append-only for the same reason feedback is: a promotion that can rewrite its
-- own justification is not a promotion.
CREATE OR REPLACE FUNCTION rag.eval_is_append_only() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'rag.eval_run is append-only: record a new run instead of %', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_rag_eval_append_only ON rag.eval_run;
CREATE TRIGGER trg_rag_eval_append_only
    BEFORE UPDATE OR DELETE ON rag.eval_run
    FOR EACH ROW EXECUTE FUNCTION rag.eval_is_append_only();

-- --- promotion must have evidence ------------------------------------------
-- 005's promote() accepted any version with a non-NULL eval_snapshot. This narrows it: a version can be
-- promoted only when a *passing* held-out run exists for it, so "measured" means "measured on data the
-- tuning never saw". The audit event is still the service's job (patia_audit::record) — the database
-- refuses to fabricate a chain it cannot hash.
CREATE OR REPLACE FUNCTION rag.promote(p_version BIGINT, p_actor TEXT) RETURNS void AS $$
DECLARE v RECORD; passing INTEGER;
BEGIN
    SELECT * INTO v FROM rag.index_version WHERE index_version = p_version FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'index version % does not exist', p_version; END IF;
    IF v.state NOT IN ('candidate','retired') THEN
        RAISE EXCEPTION 'index version % is % and cannot be promoted', p_version, v.state;
    END IF;
    IF v.eval_snapshot IS NULL THEN
        RAISE EXCEPTION 'index version % has no evaluation snapshot: promotion without measurement is refused', p_version;
    END IF;
    SELECT count(*) INTO passing FROM rag.eval_run
     WHERE index_version = p_version AND split = 'heldout' AND pass;
    IF passing = 0 THEN
        RAISE EXCEPTION 'index version % has no passing held-out evaluation: tuning data alone cannot justify promotion', p_version;
    END IF;
    -- An accepted baseline must exist before any candidate can be promoted. Without it, "no regression"
    -- is vacuous, and a candidate would promote because nothing was ever measured.
    IF NOT EXISTS (SELECT 1 FROM rag.eval_run WHERE tenant_id = v.tenant_id AND is_baseline AND pass) THEN
        RAISE EXCEPTION 'no accepted baseline for tenant %: run the evaluation harness and accept a baseline first', v.tenant_id;
    END IF;

    UPDATE rag.index_version SET state = 'retired', retired_at = now()
     WHERE scope_key = v.scope_key AND state = 'active' AND index_version <> p_version;
    UPDATE rag.index_version
       SET state = 'active', promoted_at = now(), retired_at = NULL, promoted_by = p_actor
     WHERE index_version = p_version;
END;
$$ LANGUAGE plpgsql;
