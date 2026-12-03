-- ============================================================================
-- 022_jurisdiction.sql — the basis of working, as a versioned, audited setting.
--
-- The question this answers: "on which basis are we working?" — US, EU or Spain. All three,
-- because the annotated registries (documents/AUDIT_FORMS_REGISTRY.md,
-- documents/ACCOUNTING_DOCUMENTS_REGISTRY.md Part 11) annotate three, and one of them is a
-- transposition tag (EU·ES) that a two-value field cannot express.
--
-- Why the setting lives here and not in .env: it changes what the platform owes. Changing it
-- is a governance act, so it is versioned, attributed to a person, given a reason, and kept in
-- an append-only history. A deployment variable cannot be audited; this can.
--
-- There is deliberately NO seeded default. Choosing a jurisdiction is a decision an operator
-- makes, and a platform that guesses "US" for a Spanish company is worse than one that says
-- "not configured yet".
-- ============================================================================

CREATE TABLE IF NOT EXISTS platform_settings (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL,             -- JSON; validated by settings/jurisdiction.js
    version     INTEGER NOT NULL CHECK (version >= 1),
    updated_by  TEXT NOT NULL,             -- the person, from the session, never from the body
    updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
    reason      TEXT
);

-- Append-only. A setting history that can be edited is not a history, and "who changed the
-- jurisdictional basis, when, and why" is the question an auditor asks first.
CREATE TABLE IF NOT EXISTS platform_settings_history (
    history_id      INTEGER PRIMARY KEY AUTOINCREMENT,
    key             TEXT NOT NULL,
    version         INTEGER NOT NULL,
    value           TEXT NOT NULL,
    previous_value  TEXT,
    changed_by      TEXT NOT NULL,
    reason          TEXT,
    changed_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_platform_settings_history_key
    ON platform_settings_history (key, version DESC);

CREATE TRIGGER IF NOT EXISTS platform_settings_history_append_only
BEFORE UPDATE ON platform_settings_history
BEGIN
    SELECT RAISE(ABORT, 'platform_settings_history is append-only — write a new version instead');
END;

CREATE TRIGGER IF NOT EXISTS platform_settings_history_no_delete
BEFORE DELETE ON platform_settings_history
BEGIN
    SELECT RAISE(ABORT, 'platform_settings_history is append-only — write a new version instead');
END;

-- The three bases, as data, so a report can join to the framework names without embedding
-- them in code. Mirrors regulators/vocabulary.json; scripts/check-jurisdiction-drift.js keeps
-- the two honest.
CREATE TABLE IF NOT EXISTS jurisdiction_bases (
    code                        TEXT PRIMARY KEY,
    label                       TEXT NOT NULL,
    tags                        TEXT NOT NULL,  -- JSON array, e.g. ["EU","EU·ES","ES","INTL"]
    legal_tags                  TEXT NOT NULL,
    national_instrument_modelled INTEGER NOT NULL CHECK (national_instrument_modelled IN (0, 1)),
    frameworks                  TEXT NOT NULL,  -- JSON: accounting / audit / tax
    instruments                 TEXT NOT NULL,  -- JSON array
    notes                       TEXT
);

INSERT OR REPLACE INTO jurisdiction_bases
    (code, label, tags, legal_tags, national_instrument_modelled, frameworks, instruments, notes)
VALUES
    ('US', 'United States', '["US","INTL"]', '["US"]', 1,
     '{"accounting":"US GAAP (FASB ASC) / Reg S-X presentation","audit":"PCAOB auditing standards for issuers; AICPA AU-C otherwise","tax":"Internal Revenue Code — 1120/1099/W-2/5472/FBAR"}',
     '["SEC","PCAOB","FASB","AICPA","IRS"]',
     'The US prescribes presentation, records and information returns, not a chart of accounts or a voucher format.'),
    ('EU', 'European Union (member state not modelled)', '["EU","INTL"]', '["EU"]', 0,
     '{"accounting":"IFRS as adopted (Reg. 1606/2002) for listed groups; Directive 2013/34/EU for the rest","audit":"Directive 2006/43/EC + Regulation (EU) 537/2014; ISAs as adopted","tax":"VAT Directive 2006/112/EC; national forms per member state"}',
     '["Regulation (EU) 537/2014","Directive 2006/43/EC","Directive 2013/34/EU","VAT Directive 2006/112/EC"]',
     'Every EU obligation is operated by a national instrument this basis does not model. The platform reports those as unresolved rather than applying Spanish law by default.'),
    ('ES', 'España', '["EU","EU·ES","ES","INTL"]', '["EU","EU·ES","ES"]', 1,
     '{"accounting":"PGC (RD 1514/2007 / RD 1515/2007 pymes); NOFCAC (RD 1159/2010) for groups","audit":"NIA-ES / NIGC (ICAC); LAC (Ley 22/2015) + RD 2/2021","tax":"AEAT models — 200/202, 303/390, 349, 111/190, 115/180, 216/296, 232, SII"}',
     '["Ley 22/2015 (LAC)","RD 2/2021","PGC","NOFCAC","ICAC","AEAT","Registro Mercantil"]',
     'The EU Regulation applies directly, but Spanish law repeats and extends it; both apply and the Spanish text binds the auditor.');
