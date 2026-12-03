// ============================================================================
// tests/fx-structure.test.js — the claims that are about *structure*, not arithmetic.
//
// documents/PROMPT_FX_IMPLEMENTATION.md §7 asks for several things that are proven by looking at
// the tree rather than by posting anything: the extractor never converts, the currency list is
// untouched, nothing reaches into documents/iran/, the chart change is off by default, and the
// revaluation still posts to 7100 until a human approves the split. A test that greps the source
// is the only honest way to keep those true — a comment saying "do not convert here" is not a
// control.
//
// Ungated: no database needed.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

// --- FX-2: no conversion outside a boundary --------------------------------
test("the extractor and the assembler never convert a currency", () => {
  for (const file of ["documents/extract.js", "documents/assemble.js"]) {
    const source = read(file);
    assert.ok(!/require\(["'][^"']*ledger\/fx["']\)/.test(source), `${file} imports the FX module: conversion belongs to a boundary`);
    assert.ok(!/convertMinor|rateToScaled|fx\.convert/.test(source), `${file} converts an amount — FX-2 says the boundary does`);
    // A rate may be *read and carried*; multiplying by it here is the defect.
    const multiplications = source.match(/\bfx_rate\b[^\n]{0,40}[*]/g) || [];
    assert.deepEqual(multiplications, [], `${file} multiplies by a rate: ${JSON.stringify(multiplications)}`);
  }
});

test("the only producer of a functional amount is postBoundary", () => {
  const posting = read("ledger/posting.js");
  assert.ok(/async function postBoundary/.test(posting));
  assert.ok(/function postBoundaryInner/.test(posting));
  // amount_func may only be *written* from the boundary; postJournalEntry passes it through.
  const writers = [...fs.readdirSync(path.join(ROOT, "documents"))]
    .filter((f) => f.endsWith(".js"))
    .filter((f) => /amount_func\s*[:=]/.test(read(path.join("documents", f))));
  assert.deepEqual(writers, [], `documents/ must not set amount_func (found in ${writers.join(", ")})`);
});

// --- scope: currencies, and the locked namespace ---------------------------
test("SUPPORTED_CURRENCIES is unchanged and carries no IRR", () => {
  const { SUPPORTED_CURRENCIES } = require("../documents/validate");
  assert.deepEqual(SUPPORTED_CURRENCIES, ["USD", "EUR", "GBP", "JPY", "CAD", "AUD", "CHF", "CNY", "INR", "MXN"]);
  assert.ok(!SUPPORTED_CURRENCIES.includes("IRR"), "the Iranian layer is locked and not part of this work");
});

test("nothing outside the locked folder references the Iranian namespace", () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      if (["node_modules", "var", ".git", "target", "iran"].includes(entry.name)) continue;
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(rel);
      else if (/\.(js|sql|json)$/.test(entry.name) && !rel.startsWith("documents/iran")) files.push(rel);
    }
  };
  for (const dir of ["documents", "ledger", "tax", "settings", "kernel", "migrations", "scripts"]) walk(dir);
  // Comments that *point at* the locked folder ("do not touch it, read the README first") are the
  // lock working. What must not exist is a dependency: a require, a path, a read.
  const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  const offenders = files.filter((file) => /documents\/iran|IRAN_REGISTRY/.test(stripComments(read(file))));
  assert.deepEqual(offenders, [], `these files reach into the locked Iranian folder: ${offenders.join(", ")}`);
});

// --- WP5: the chart change is proposed, not taken -------------------------
test("the FX split accounts are absent by default", () => {
  const catalog = require("../documents/xdoc-catalog");
  for (const code of ["3950", "7110", "7120", "7130", "7140"]) {
    assert.equal(catalog.ACCOUNT_CODES[code], undefined, `${code} must not be in the catalog unless the chart change is approved`);
  }
  assert.equal(process.env.PAT_FX_SPLIT_ACCOUNTS, undefined, "the flag must be unset in the default environment");
  // The proposal exists as a file an operator can apply deliberately.
  assert.ok(fs.existsSync(path.join(ROOT, "seed_fx_split.sql")));
});

test("ADOC.FX.REVAL still posts to 7100, with the split marked as a pending decision", () => {
  const catalog = require("../documents/xdoc-catalog");
  const reval = catalog.CATALOG.find((t) => t.type_code === "ADOC.FX.REVAL");
  const accounts = reval.legs.map((leg) => leg.account_code);
  assert.ok(accounts.includes("7100"), "7100 remains the fallback until cons_acc approves the split");
  assert.ok(!accounts.some((code) => ["7110", "7120", "7130", "7140"].includes(code)), "the split accounts are not wired yet");
  const source = read("documents/xdoc-catalog.js");
  assert.match(source, /TODO\(cons_acc\): split realised \/ unrealised/);
});

// --- WP1: the two copies of the DDL agree ---------------------------------
test("schema.sql and migrations/pg/003_fx_rates.sql carry the same FX DDL", () => {
  const schema = read("schema.sql");
  const migration = read("migrations/pg/003_fx_rates.sql");
  const statements = (text) =>
    text
      .replace(/--[^\n]*/g, "")
      .split(";")
      .map((s) => s.replace(/\s+/g, " ").trim())
      .filter(Boolean);
  const schemaStatements = statements(schema);
  for (const statement of statements(migration)) {
    assert.ok(
      schemaStatements.some((s) => s === statement),
      `schema.sql is missing this FX statement:\n  ${statement.slice(0, 160)}`
    );
  }
  assert.match(schema, /CREATE TABLE IF NOT EXISTS ledger\.fx_rates/);
  assert.match(schema, /trg_fx_rates_append_only/);
  for (const column of ["amount_func", "fx_rate", "fx_rate_date", "fx_rate_type", "fx_rate_source", "fx_boundary", "fx_realised", "fx_pair"]) {
    assert.match(schema, new RegExp(`ADD COLUMN IF NOT EXISTS ${column}\\b`), `schema.sql is missing ${column}`);
  }
});

test("there is no SQLite migration for the FX store", () => {
  // The rate store and the entry columns are Postgres-only; the SQLite side changes through the
  // catalog data, which seed() re-installs. A SQLite table would be a second source of truth.
  // (Checked by content, not by filename: a later migration is allowed to exist for something else.)
  const offenders = fs
    .readdirSync(path.join(ROOT, "migrations"))
    .filter((f) => f.endsWith(".sql") || f.endsWith(".js"))
    .filter((f) => /fx_rates|amount_func|fx_boundary/.test(read(path.join("migrations", f))));
  assert.deepEqual(offenders, [], `these migrations put the FX store in SQLite: ${offenders.join(", ")}`);
});

// --- WP3: the four validator codes exist and are reachable ----------------
test("the four deterministic FX validator codes are implemented", () => {
  const source = read("documents/xdocs.js");
  for (const code of ["FX_RATE_TYPE_MISSING", "FX_RATE_SOURCE_MISSING", "FX_TRIANGULATION", "FX_NON_MONETARY_REVAL"]) {
    assert.match(source, new RegExp(`"${code}"`), `${code} is not raised anywhere`);
  }
});

test("the catalog carries the three new envelope fields on every type", () => {
  const catalog = require("../documents/xdoc-catalog");
  for (const field of ["fx_rate_type", "fx_rate_source", "fx_pair"]) {
    assert.ok(catalog.COMMON.some((f) => f.field === field), `COMMON is missing ${field}`);
  }
  for (const type of catalog.CATALOG) {
    const names = type.fields.map((f) => f.field);
    assert.equal(new Set(names).size, names.length, `${type.type_code} declares a duplicate field`);
  }
});

// --- WP4: the configuration -------------------------------------------------
test("the FX configuration defaults are conservative", () => {
  const saved = { ...process.env };
  try {
    delete process.env.PAT_PRESENTATION_CURRENCY;
    delete process.env.PAT_FX_MAX_AGE_DAYS;
    process.env.PAT_FUNCTIONAL_CURRENCY = "EUR";
    delete require.cache[require.resolve("../documents/config")];
    const config = require("../documents/config");
    const cfg = config.getConfig();
    assert.equal(cfg.functionalCurrency, "EUR");
    assert.equal(cfg.presentationCurrency, "EUR", "presentation defaults to the functional currency");
    assert.equal(cfg.fxRateMaxAgeDays, 3, "three days, not infinity: a stale rate is an assumption");

    process.env.PAT_PRESENTATION_CURRENCY = "usd";
    process.env.PAT_FX_MAX_AGE_DAYS = "1";
    delete require.cache[require.resolve("../documents/config")];
    const configured = require("../documents/config").getConfig();
    assert.equal(configured.presentationCurrency, "USD");
    assert.equal(configured.fxRateMaxAgeDays, 1);
  } finally {
    process.env = saved;
    delete require.cache[require.resolve("../documents/config")];
  }
});

// --- WP6: the read-only endpoint -------------------------------------------
test("the rate store is readable over HTTP and has no write endpoint", () => {
  const source = read("server.js");
  assert.match(source, /app\.get\("\/api\/fx\/rates"/);
  assert.ok(!/app\.(post|put|patch|delete)\("\/api\/fx\/rates"/.test(source), "rates are seeded by an operator, not typed into an API");
});

test("a rate date is served as a calendar date, not an instant", () => {
  // Found against a live database: `rate_date` came back as 2026-12-30T20:30:00.000Z for a
  // 2026-12-31 rate, because a JS Date is serialised through the local timezone. In a table used
  // as audit evidence a shifted date is a wrong fact, so both readers cast it to text.
  const server = read("server.js");
  assert.match(server, /rate_date::text AS rate_date/);
  const fx = read("ledger/fx.js");
  assert.match(fx, /rate_date::text AS rate_date/);
  // And no reader may select the bare column into JSON.
  assert.ok(!/SELECT[^`]*\brate_date\b(?!::text)/.test(server.split("app.get(\"/api/fx/rates\"")[1].split("});")[0]),
    "the FX endpoint selected rate_date without a text cast");
});
