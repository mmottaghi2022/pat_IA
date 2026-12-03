-- ============================================================================
-- FX boundary model (documents/PROMPT_FX_IMPLEMENTATION.md, WP1 + WP2)
--
-- FX-1: an amount is stored in its original currency and converted original → functional
-- only. FX-3: every conversion is an event carrying rate, rate date, rate type and source.
-- FX-7: rates are append-only.
--
-- This block is applied by schema.sql (fresh databases) and by
-- migrations/pg/003_fx_rates.sql (existing ones). The two copies are asserted equal by
-- tests/fx-boundary.test.js — without an include mechanism, a drift test is the honest guard.
-- ============================================================================

CREATE TABLE IF NOT EXISTS ledger.fx_rates (
    rate_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    base         CHAR(3) NOT NULL,                          -- transaction currency
    quote        CHAR(3) NOT NULL,                          -- functional currency
    rate         NUMERIC(18,8) NOT NULL CHECK (rate > 0),   -- quote per 1 base
    rate_date    DATE NOT NULL,
    rate_type    TEXT NOT NULL CHECK (rate_type IN ('spot','closing','average')),
    source       TEXT NOT NULL CHECK (source IN ('ecb','cbi','bank','contract','manual')),
    -- Provenance extension: an operator who supplies a market quote in the opposite direction
    -- gets it inverted by the adapter and labelled here, so "never accept an unlabelled rate"
    -- is a stored fact rather than a convention. Additive to the DDL in the work package.
    rate_basis   TEXT NOT NULL DEFAULT 'direct' CHECK (rate_basis IN ('direct','market_inverted')),
    published_at TIMESTAMPTZ,
    fetched_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by   TEXT NOT NULL,
    CHECK (base <> quote)
);

CREATE INDEX IF NOT EXISTS idx_fx_rates_lookup
    ON ledger.fx_rates (base, quote, rate_type, rate_date DESC);

-- Append-only (FX-7): a corrected rate is a new row, never an edit. A RULE that does nothing
-- is silent, so these are triggers that raise — a caller who tries to correct history must
-- learn that history is not correctable.
CREATE OR REPLACE FUNCTION ledger.fx_rate_is_append_only() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'ledger.fx_rates is append-only (FX-7): insert a corrected rate instead of %', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_fx_rates_append_only ON ledger.fx_rates;
CREATE TRIGGER trg_fx_rates_append_only
    BEFORE UPDATE OR DELETE ON ledger.fx_rates
    FOR EACH ROW EXECUTE FUNCTION ledger.fx_rate_is_append_only();

-- --- the measurement columns on a posting line (WP2) ------------------------
ALTER TABLE ledger.entries ADD COLUMN IF NOT EXISTS amount_func    NUMERIC(18,2);
ALTER TABLE ledger.entries ADD COLUMN IF NOT EXISTS fx_rate        NUMERIC(18,8);
ALTER TABLE ledger.entries ADD COLUMN IF NOT EXISTS fx_rate_date   DATE;
ALTER TABLE ledger.entries ADD COLUMN IF NOT EXISTS fx_rate_type   TEXT;
ALTER TABLE ledger.entries ADD COLUMN IF NOT EXISTS fx_rate_source TEXT;
ALTER TABLE ledger.entries ADD COLUMN IF NOT EXISTS fx_boundary    TEXT;
ALTER TABLE ledger.entries ADD COLUMN IF NOT EXISTS fx_realised    BOOLEAN;
ALTER TABLE ledger.entries ADD COLUMN IF NOT EXISTS fx_pair        TEXT;

-- Constraints as CHECKs, not triggers, so no code path can bypass them. Named and added
-- idempotently: schema.sql runs on a fresh database, the migration on a live one.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_entries_fx_rate_type') THEN
        ALTER TABLE ledger.entries ADD CONSTRAINT chk_entries_fx_rate_type
            CHECK (fx_rate_type IS NULL OR fx_rate_type IN ('spot','closing','average'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_entries_fx_boundary') THEN
        ALTER TABLE ledger.entries ADD CONSTRAINT chk_entries_fx_boundary
            CHECK (fx_boundary IS NULL OR fx_boundary IN ('recognition','settlement','closing','translation','tax'));
    END IF;
    -- A rate without a type is an unlabelled conversion; a functional amount without a
    -- boundary is a conversion without a reason. Both are refused here as well as in JS.
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_entries_fx_rate_labelled') THEN
        ALTER TABLE ledger.entries ADD CONSTRAINT chk_entries_fx_rate_labelled
            CHECK (fx_rate IS NULL OR fx_rate_type IS NOT NULL);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_entries_fx_amount_bounded') THEN
        ALTER TABLE ledger.entries ADD CONSTRAINT chk_entries_fx_amount_bounded
            CHECK (amount_func IS NULL OR fx_boundary IS NOT NULL);
    END IF;
    -- FX-1 made structural: the pair's base is the line's own currency, so a line cannot
    -- claim to have been converted from a currency it is not in.
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_entries_fx_pair_prefix') THEN
        ALTER TABLE ledger.entries ADD CONSTRAINT chk_entries_fx_pair_prefix
            CHECK (fx_pair IS NULL OR fx_pair LIKE currency || '/%');
    END IF;
END $$;
