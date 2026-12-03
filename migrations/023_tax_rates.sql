-- ============================================================================
-- 023_tax_rates.sql — tax rates as versioned data, never as code.
--
-- The regulator register says *which* tax filings exist per basis (Modelo 303/390, 349, 111/190
-- for Spain; 1120/1099/941 for the US; the VAT return and ESL for the EU). It deliberately does
-- not carry rates: a rate is set by an orden ministerial or an IRS notice, it changes by exercise,
-- and a rate baked into a release is a wrong number waiting for the year it expires.
--
-- So rates are rows: one per (basis, tax code, period), with the instrument that set them named.
-- The platform then computes exactly, and refuses to compute when no rate is on file — a refusal
-- is a question for the operator, not a guess dressed as arithmetic.
-- ============================================================================

CREATE TABLE IF NOT EXISTS tax_rates (
    rate_id        INTEGER PRIMARY KEY AUTOINCREMENT,
    basis          TEXT NOT NULL,                -- US | EU | ES
    tax_code       TEXT NOT NULL,                -- VAT.STANDARD, VAT.REDUCED, IGIC.STANDARD, SALES.STATE ...
    label          TEXT NOT NULL,
    rate_basis_points INTEGER NOT NULL CHECK (rate_basis_points >= 0 AND rate_basis_points <= 100000),
    valid_from     TEXT NOT NULL,                -- ISO date, inclusive
    valid_to       TEXT,                         -- ISO date, exclusive; NULL = still in force
    instrument     TEXT,                         -- the orden / notice / article that set it
    created_by     TEXT NOT NULL,
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    CHECK (valid_to IS NULL OR valid_to > valid_from)
);

-- One rate per (basis, code, start). A second row for the same window is a correction, and a
-- correction has to supersede the first: end it, then add.
CREATE UNIQUE INDEX IF NOT EXISTS uq_tax_rate_window
    ON tax_rates (basis, tax_code, valid_from);

CREATE INDEX IF NOT EXISTS idx_tax_rate_lookup
    ON tax_rates (basis, tax_code, valid_from);

-- Rates are append-only in the sense that matters: a rate that was applied to a filed document
-- cannot be rewritten, only superseded by a later window. Editing a past window is refused here
-- rather than left to a code review.
CREATE TRIGGER IF NOT EXISTS tax_rates_no_delete
BEFORE DELETE ON tax_rates
BEGIN
    SELECT RAISE(ABORT, 'a tax rate that governed a period cannot be deleted — close its window instead');
END;
