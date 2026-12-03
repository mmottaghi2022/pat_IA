// ============================================================================
// tests/jurisdiction.test.js — three bases, one model, and the invariants that keep it honest.
//
// The registries now annotate every accounting and audit document with US / EU / EU·ES / ES /
// INTL. This file pins the four claims that make that annotation usable by a platform:
//
//   1. the derived register reproduces the registries' own counts (so prose and code cannot
//      drift apart);
//   2. no requirement is `EU` alone — an EU obligation always arrives through a national
//      instrument or a standard, and a resolver that says otherwise is wrong;
//   3. `ES` is not a subset of `EU` — Spanish-only documents do not become EU documents;
//   4. an EU basis does not silently resolve national obligations: it reports them as owed but
//      unresolvable, which is the difference between "not applicable" and "we cannot name the
//      law".
//
// Plus the setting: versioned, attributed, reasoned, and append-only.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");

const helpers = require("./helpers");
helpers.setupEnv();

const regulators = require("../regulators");
const registry = require("../regulators/registry.json");
const vocabulary = require("../regulators/vocabulary.json");

const ROOT = path.join(__dirname, "..");

// --- 1. the register reproduces the registries ----------------------------
test("registry.json is derived and up to date with the annotated markdown", () => {
  // If this fails, the annotated registries changed and the machine-readable register did not:
  // run `node scripts/parse-regulators.js`. The test exists so the platform never resolves
  // obligations against a stale copy of the tables.
  const out = execFileSync("node", [path.join(ROOT, "scripts", "parse-regulators.js"), "--check"], {
    encoding: "utf8",
  });
  assert.match(out, /registry\.json matches the registries/);
});

test("the audit register carries the 73 annotated rows, and Spain's block separately", () => {
  // By layer, not by kind: §6's filing rows are `audit_filing` now (the kind decides whether a
  // basis may refuse them), and they are still part of the 73.
  const auditRows = registry.rows.filter((r) => r.layer.startsWith("AUD-") && !r.layer.startsWith("AUD-ES"));
  assert.equal(auditRows.length, 73, "§2–§6 of the audit registry");
  assert.equal(registry.rows.filter((r) => r.layer === "AUD-ES").length, 12, "§7.1 + §7.2, the Spain layer");
});

test("the derived counts equal the counts the registry states about itself", () => {
  // §0 of AUDIT_FORMS_REGISTRY.md is written by hand. These numbers are read from it by the
  // parser and compared with the tables; here the platform's own view is pinned as well.
  assert.deepEqual(registry.counts.stated, {
    US: 14,
    "INTL·US": 24,
    "EU·ES": 13,
    "INTL·US·ES": 5,
    "INTL·US·EU": 5,
    "US·EU·ES": 2,
    "US·EU·ES·INTL": 2,
    "INTL·US·EU·ES": 2,
    "US·INTL": 4,
    ES: 1,
    EU: 0,
    INTL: 1,
  });
  const total = Object.values(registry.counts.stated).reduce((a, b) => a + b, 0);
  assert.equal(total, 73);
});

// --- 2. the finding: no requirement is EU alone --------------------------
test("no requirement in the register is tagged EU alone", () => {
  // Obligations only: an accounting source-document row tagged EU alone ("the invoice's required
  // fields are EU law") is a complete annotation, and the vocabulary says which kinds are which.
  const gapKinds = new Set(vocabulary.euAlone.gapForKinds);
  const euAlone = registry.rows.filter((r) => gapKinds.has(r.kind) && r.tags.length === 1 && r.tags[0] === "EU");
  assert.deepEqual(
    euAlone.map((r) => r.id),
    [],
    "an EU obligation always arrives through a national instrument (EU·ES) or a standard (INTL)"
  );
});

test("a hypothetical EU-alone row is reported as a gap, not as satisfied", () => {
  const row = { id: "HYPOTHETICAL", kind: "audit_document", tags: ["EU"], jurisdiction: "EU" };
  const resolution = regulators.resolveRow(row, regulators.basis("ES"));
  assert.equal(resolution.outcome, "eu_without_national_instrument");
  assert.match(resolution.why, /no national instrument/);
});

// --- 3. ES is not a subset of EU -----------------------------------------
test("Spanish-only obligations do not apply to a US entity and do apply to a Spanish one", () => {
  // AUD-REP-17 is the DA 11ª tax-report declaration: Spain only, no US or EU equivalent.
  const es = regulators.requirement("AUD-REP-17", "ES");
  const us = regulators.requirement("AUD-REP-17", "US");
  assert.equal(es.resolution.outcome, "applies");
  assert.equal(us.resolution.outcome, "not_applicable");
  assert.equal(es.jurisdiction, "ES");
});

test("the register holds Spanish layers that an EU-only model would drop", () => {
  // §0 counts the 73 rows of §2–§6; the Spain block and the accounting registry carry the
  // transposition tag as well, which is why the register-wide figure is higher.
  const auditedRows = registry.rows.filter((r) => r.layer.startsWith("AUD-") && !r.layer.startsWith("AUD-ES"));
  const euEs = auditedRows.filter((r) => r.tags.includes("EU·ES"));
  const esOnly = auditedRows.filter((r) => r.tags.length === 1 && r.tags[0] === "ES");
  assert.equal(euEs.length, 13, "the 13 EU·ES rows §0 counts");
  assert.ok(
    registry.rows.filter((r) => r.tags.includes("EU·ES")).length > 13,
    "and the accounting registry adds its own EU·ES rows (PGC, SII, Facturae, the AEAT models)"
  );
  assert.ok(esOnly.length >= 1, "the DA 11ª declaration is ES alone");

  // Every row whose operative text is national, seen from an EU basis, must come back
  // unresolved — none of them may be silently answered "not applicable".
  const euCoverage = regulators.coverage("EU");
  const nationallyOperated = registry.rows.filter(
    (r) => r.tags.some((t) => t === "EU·ES" || t === "ES") && r.tags.some((t) => t === "EU" || t === "EU·ES" || t === "US" || t === "INTL")
  );
  assert.equal(
    euCoverage.unresolved.length,
    nationallyOperated.filter((r) => regulators.resolveRow(r, regulators.basis("EU")).outcome === "national_instrument_unmodelled").length,
    "the unresolved list is exactly the nationally-operated rows"
  );
  assert.ok(euCoverage.totals.unresolved >= 13, `unresolved under EU: ${euCoverage.totals.unresolved}`);
});

// --- 4. an EU basis reports rather than resolves --------------------------
test("the three bases resolve to different, explainable answers", () => {
  const us = regulators.coverage("US");
  const eu = regulators.coverage("EU");
  const es = regulators.coverage("ES");

  assert.equal(us.totals.unresolved, 0, "the US layer is modelled inline");
  assert.equal(es.totals.unresolved, 0, "Spain is the modelled member state");
  assert.ok(eu.totals.unresolved > 0, "an EU-only model cannot name the national instruments");

  // Spain binds more than the US on this register: it inherits the EU layer and adds its own.
  assert.ok(es.totals.applicable > us.totals.applicable);
  for (const coverage of [us, eu, es]) {
    assert.equal(
      coverage.totals.applicable + coverage.totals.notApplicable,
      coverage.totals.register,
      "every row is either applicable or explicitly not"
    );
  }
});

test("an obligation owed under a national instrument is unresolved on an EU basis but resolved in Spain", () => {
  const transparency = regulators.requirement("AUD-REG-EU-02", "EU"); // Reg. 537/2014 Art 13 / LAC art 37
  assert.equal(transparency.resolution.outcome, "national_instrument_unmodelled");
  assert.match(transparency.resolution.why, /EU·ES/);
  assert.equal(regulators.requirement("AUD-REG-EU-02", "ES").resolution.outcome, "applies");
  assert.equal(regulators.requirement("AUD-REG-EU-02", "US").resolution.outcome, "not_applicable");
});

test("a transposition tag binds the EU entity too, because that is what it means", () => {
  // The trap in the other direction: reading `EU·ES` literally would leave those 13
  // obligations invisible outside Spain, which is the same loss as an EU-only model.
  const row = regulators.requirement("AUD-REG-EU-02", "EU");
  assert.deepEqual(row.tags, ["EU·ES"], "declared as the transposition tag");
  assert.equal(row.resolution.outcome, "national_instrument_unmodelled", "and still owed by an EU entity");
  assert.notEqual(row.resolution.outcome, "not_applicable");
});

test("a multi-regime document says which half binds where", () => {
  // An engagement letter exists under the standards, the US rules and the EU regulation.
  const underSpain = regulators.requirement("AUD-ENG-01", "ES");
  assert.equal(underSpain.resolution.outcome, "applies_partially");
  const underUs = regulators.requirement("AUD-ENG-01", "US");
  assert.ok(["applies", "applies_partially"].includes(underUs.resolution.outcome));
});

// --- the vocabulary itself ------------------------------------------------
test("a transposition tag without the law and the state it transposes is refused", () => {
  const result = regulators.validate(["EU·ES"]);
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /EU·ES implies EU/);
  assert.match(result.errors.join(" "), /EU·ES implies ES/);
});

test("a tag that is not declared is refused, never ignored", () => {
  const result = regulators.validate(["US", "FR"]);
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /not a declared jurisdiction tag/);
});

test("there are exactly three bases, and each names its frameworks", () => {
  const bases = regulators.bases();
  assert.deepEqual(bases.map((b) => b.code), ["US", "EU", "ES"]);
  for (const basis of bases) {
    assert.ok(basis.frameworks.accounting && basis.frameworks.audit && basis.frameworks.tax, basis.code);
    assert.ok(basis.instruments.length >= 4, basis.code);
  }
  // The EU basis is the one that does not model a national instrument, and it says so.
  assert.equal(regulators.basis("EU").nationalInstrumentModelled, false);
  assert.equal(regulators.basis("ES").nationalInstrumentModelled, true);
  assert.equal(regulators.basis("US").nationalInstrumentModelled, true);
});

test("the vocabulary's own EU-alone claim is still zero in the register", () => {
  assert.equal(vocabulary.tags.EU.neverAlone.observed, 0);
  assert.ok(vocabulary.tags["EU·ES"].implies.includes("ES"));
});

// --- the setting ------------------------------------------------------------
function db() {
  const pat = helpers.freshDb();
  const documents = require("../documents");
  documents.configure({ pat });
  documents.setup({ pat, migrate: true, watch: false });
  return pat;
}

test("the basis is unset until an operator chooses one, and the platform says so", () => {
  const pat = db();
  const settings = require("../settings/jurisdiction");
  const current = settings.get({ pat });
  assert.equal(current.configured, false);
  assert.match(current.message, /Choose US, EU or ES/);
  assert.deepEqual(current.options.map((o) => o.code), ["US", "EU", "ES"]);
  assert.deepEqual(settings.obligations({ pat }).rows, [], "an unconfigured platform owes nothing yet");
  pat.close();
});

test("setting the basis records who, why and a version", () => {
  const pat = db();
  const settings = require("../settings/jurisdiction");
  const result = settings.set({
    pat,
    basis: "ES",
    actor: "admin",
    reason: "Spanish entity; accounts filed at the Registro Mercantil",
  });
  assert.equal(result.basis, "ES");
  assert.equal(result.version, 1);
  assert.equal(result.coverage.unresolved, 0);

  const current = settings.get({ pat });
  assert.equal(current.configured, true);
  assert.equal(current.label, "España");
  assert.equal(current.updatedBy, "admin");
  assert.match(current.reason, /Registro Mercantil/);
  assert.ok(current.tags.includes("EU·ES"), "Spain works on the EU, its transposition and its own layer");
  pat.close();
});

test("a basis change needs a reason, because it changes what the company owes", () => {
  const pat = db();
  const settings = require("../settings/jurisdiction");
  assert.throws(() => settings.set({ pat, basis: "ES", actor: "admin", reason: "" }), /needs a reason/);
  assert.throws(() => settings.set({ pat, basis: "ES", actor: "admin", reason: "short" }), /needs a reason/);
  assert.throws(() => settings.set({ pat, basis: "ES", reason: "no person identified here" }), /identified person/);
  pat.close();
});

test("an incoherent basis is refused with the implication named", () => {
  const pat = db();
  const settings = require("../settings/jurisdiction");
  assert.throws(
    () => settings.set({ pat, basis: ["EU·ES"], actor: "admin", reason: "transposition without the rest" }),
    /EU·ES implies EU/
  );
  assert.throws(() => settings.set({ pat, basis: "FR", actor: "admin", reason: "not a modelled regime" }), /not a basis|declared/);
  assert.equal(settings.get({ pat }).configured, false, "a refused change writes nothing");
  pat.close();
});

test("the history is append-only and every change carries its predecessor", () => {
  const pat = db();
  const settings = require("../settings/jurisdiction");
  settings.set({ pat, basis: "US", actor: "admin", reason: "US subsidiary filing a 10-K with the SEC" });
  settings.set({ pat, basis: "ES", actor: "Jane Lee", reason: "Spanish parent acquired the US subsidiary" });

  const history = settings.history({ pat });
  assert.equal(history.length, 2);
  assert.equal(history[0].basis, "ES");
  assert.equal(history[0].previousBasis, "US");
  assert.equal(history[0].changedBy, "Jane Lee");

  assert.throws(
    () => pat.prepare("UPDATE platform_settings_history SET changed_by = 'nobody' WHERE version = 1").run(),
    /append-only/
  );
  assert.throws(() => pat.prepare("DELETE FROM platform_settings_history").run(), /append-only/);
  pat.close();
});

test("an EU basis sets the national gap in front of the operator", () => {
  const pat = db();
  const settings = require("../settings/jurisdiction");
  const result = settings.set({
    pat,
    basis: "EU",
    actor: "admin",
    reason: "Portuguese subsidiary; the national layer is not modelled yet",
  });
  assert.ok(result.unresolved.length > 0, "the national instruments are owed and unnameable");
  assert.ok(
    result.unresolved.every((row) => /EU·ES|ES/.test(row.jurisdiction)),
    "only rows whose operative text is national come back unresolved"
  );
  const current = settings.get({ pat });
  assert.equal(current.nationalInstrumentModelled, false);
  pat.close();
});

test("the stored bases agree with the vocabulary file", () => {
  const pat = db();
  const rows = pat.prepare("SELECT code, tags, legal_tags, national_instrument_modelled FROM jurisdiction_bases").all();
  assert.equal(rows.length, 3, "a migration that forgets a regime is a silent data loss");
  for (const row of rows) {
    const declared = vocabulary.bases[row.code];
    assert.ok(declared, `${row.code} is not in the vocabulary`);
    assert.deepEqual(JSON.parse(row.tags).sort(), [...declared.tags].sort(), row.code);
    assert.deepEqual(JSON.parse(row.legal_tags).sort(), [...declared.legalTags].sort(), row.code);
    assert.equal(
      row.national_instrument_modelled === 1,
      declared.nationalInstrumentModelled,
      row.code
    );
  }
  pat.close();
});

// --- the tools and the routes are wired -------------------------------------
test("both jurisdiction tools are declared, with the right mode and scope", () => {
  const { TOOLS } = require("../kernel/registry");
  const describe = TOOLS.find((t) => t.name === "describe_jurisdiction");
  const set = TOOLS.find((t) => t.name === "set_jurisdiction_basis");
  assert.ok(describe, "describe_jurisdiction must exist, or the prompt cannot ask on which basis it works");
  assert.equal(describe.mode, "read");
  assert.ok(set, "set_jurisdiction_basis must exist, or the setting has no audited write path");
  assert.equal(set.mode, "write");
  assert.deepEqual(set.scope, ["ceo"], "changing the basis is a governance act, not an accounting one");
});

test("the settings routes exist and the write route requires a scope", () => {
  // A structure test, not a routing test: server.js is not decomposed yet (M15), so the routes
  // cannot be mounted in isolation. This proves the wiring and the guard are present.
  const source = require("node:fs").readFileSync(path.join(ROOT, "server.js"), "utf8");
  assert.match(source, /app\.get\("\/api\/settings\/jurisdiction"/);
  assert.match(source, /app\.put\("\/api\/settings\/jurisdiction", requireScope\("ceo"\)/);
  assert.match(source, /case "set_jurisdiction_basis"/);
  assert.match(source, /case "describe_jurisdiction"/);
});
