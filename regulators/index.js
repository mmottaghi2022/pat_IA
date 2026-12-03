// ============================================================================
// regulators/index.js — the regulator register, and what a basis does with it.
//
// Two inputs, both checked in:
//
//   vocabulary.json  what a tag MEANS, and how tags imply each other (hand-written)
//   registry.json    which document carries which tag, derived from the annotated markdown
//                    registries by scripts/parse-regulators.js and verified against their own
//                    §0 counts
//
// This module answers the question the settings screen asks: "on which basis are we working,
// and what does that bind us to?" It does not decide the basis — that is an organisation
// setting, versioned and audited — and it does not compute tax.
//
// The distinction that matters and that a two-value model loses:
//
//   * `EU` alone means an EU obligation whose national instrument is not in the register. The
//     audit registry contains zero such rows, by design. If one appears, resolution says so
//     rather than pretending the obligation is satisfied.
//   * `EU·ES` means the EU obligation's operative text is Spanish. Under an ES basis it is
//     `applies`; under an unmodelled member state it is `national_instrument_unmodelled`.
//   * `ES` alone is Spanish law with no EU or US counterpart. It is not a subset of EU.
// ============================================================================

const vocabulary = require("./vocabulary.json");
const registry = require("./registry.json");

const OUTCOME = vocabulary.resolution.outcomes;

const tagOf = (row) => row.tags ?? row.jurisdiction.split("·");

/**
 * The jurisdictional tags a requirement actually binds, with implications expanded.
 *
 * `EU·ES` is a transposition tag: it *means* "the EU obligation, operated by Spanish law", so
 * a row carrying only `EU·ES` binds an EU entity too. Reading the declared tags literally would
 * make those 13 obligations invisible outside Spain — the exact failure of an EU-only model,
 * reproduced from the other side. Implications are declared in the vocabulary, not inferred.
 */
function expand(tags) {
  const out = new Set(tags);
  let changed = true;
  while (changed) {
    changed = false;
    for (const tag of [...out]) {
      for (const implied of vocabulary.tags[tag]?.implies ?? []) {
        if (!out.has(implied)) {
          out.add(implied);
          changed = true;
        }
      }
    }
  }
  return [...out];
}

const legalTags = (row) =>
  expand(tagOf(row)).filter((t) => !vocabulary.tags[t]?.notJurisdictional);

/**
 * The three bases, as the platform offers them.
 *
 * Exactly three, because the registries annotate three. A fourth ("EU + another member state")
 * would be a guess about a national layer nobody has written down yet.
 */
function bases() {
  return Object.entries(vocabulary.bases).map(([code, basis]) => ({
    code,
    label: basis.label,
    tags: basis.tags,
    legalTags: basis.legalTags,
    frameworks: basis.frameworks,
    instruments: basis.instruments,
    nationalInstrumentModelled: basis.nationalInstrumentModelled,
    notes: basis.notes,
  }));
}

function basis(code) {
  const found = vocabulary.bases[code];
  if (!found) {
    throw new Error(
      `${JSON.stringify(code)} is not a basis (known: ${Object.keys(vocabulary.bases).join(", ")})`
    );
  }
  return { code, ...found };
}

/**
 * Validate a basis. Deliberately accepts either a named code (`ES`) or an explicit tag set,
 * because the platform may later place one organisation on `EU` and another on `ES`.
 *
 * The rules are the registry's own, turned into checks:
 *   1. a tag that is not declared is an error, never ignored;
 *   2. `EU·ES` without both `EU` and `ES` is incoherent: it is a transposition tag;
 *   3. a basis with no `nationalInstrumentModelled` flag is allowed and *reported*, because an
 *      EU member state the platform does not model is a legitimate deployment — but the
 *      platform must not then behave as if Spanish law applied.
 */
function validate(input) {
  const errors = [];
  const warnings = [];
  let tags = [];
  let code = null;

  if (typeof input === "string") {
    if (!vocabulary.bases[input]) {
      return { ok: false, errors: [`${JSON.stringify(input)} is not a basis`], warnings };
    }
    code = input;
    tags = [...vocabulary.bases[input].tags];
  } else if (Array.isArray(input)) {
    tags = [...new Set(input)];
  } else {
    return { ok: false, errors: ["a basis is a code (US, EU, ES) or an array of tags"], warnings };
  }

  for (const tag of tags) {
    if (!vocabulary.tags[tag]) {
      errors.push(`${JSON.stringify(tag)} is not a declared jurisdiction tag`);
    }
  }
  if (errors.length === 0) {
    for (const [tag, spec] of Object.entries(vocabulary.tags)) {
      if (tags.includes(tag) && spec.implies) {
        for (const implied of spec.implies) {
          if (!tags.includes(implied)) {
            errors.push(`${tag} implies ${implied}; a basis carrying ${tag} must carry ${implied}`);
          }
        }
      }
    }
    const legal = tags.filter((t) => !vocabulary.tags[t]?.notJurisdictional);
    if (legal.length === 0) errors.push("a basis must carry at least one jurisdictional tag");
    if (legal.includes("ES") && !legal.includes("EU") && !legal.includes("US")) {
      // Spain without the EU layer it transposes: allowed only as an explicit, warned choice,
      // because an organisation on ES is on both.
      warnings.push("ES without EU: Spanish law transposes EU law, so an ES basis normally carries EU too");
    }
  }

  return {
    ok: errors.length === 0,
    code,
    tags,
    legalTags: tags.filter((t) => !vocabulary.tags[t]?.notJurisdictional),
    nationalInstrumentModelled:
      code !== null ? vocabulary.bases[code].nationalInstrumentModelled : legalTagsPresent(tags),
    errors,
    warnings,
  };
}

/** An explicit tag set models a national instrument iff it names a national instrument tag. */
function legalTagsPresent(tags) {
  return tags.includes("EU·ES") || tags.includes("ES") || tags.includes("US");
}

/**
 * Does this register row bind an organisation on this basis, and how?
 *
 * `applies`              every regime the row names is in the basis — nothing is guessed
 * `applies_partially`    the row exists under several regimes and only some bind here
 *                        (e.g. an INTL·US·EU engagement letter under an ES basis)
 * `applies_by_adoption`  standard-only: binds through adoption, no jurisdiction involved
 * `national_instrument_unmodelled`
 *                        the EU rule binds, but its operative national text is not modelled by
 *                        this basis — the platform must say so, not silently apply Spain's
 * `eu_without_national_instrument`
 *                        the row is tagged EU alone: it binds, and the register holds no
 *                        national instrument for it (the gap the annotation exists to expose)
 * `not_applicable`       no overlap
 */
function resolveRow(row, basisSpec) {
  const basisLegal = new Set(basisSpec.legalTags ?? basisSpec.tags ?? []);
  const tags = tagOf(row);
  const legal = legalTags(row);

  if (legal.length === 0) {
    return { outcome: "applies_by_adoption", why: OUTCOME.applies_by_adoption };
  }
  // "EU alone" means the row carries EU and nothing else — no national instrument and no
  // standard to carry it. A row tagged EU·INTL is mediated by the standard, which is why the
  // register's own §0 says EU-alone = 0 rather than counting EU·INTL rows.
  //
  // It is a gap for an *obligation*. An accounting source-document row is a different fact —
  // "the invoice's required fields are EU law" is complete on its own — so the distinction is
  // read from the vocabulary rather than from whatever this function happens to check.
  const euAloneIsGap = (vocabulary.euAlone?.gapForKinds ?? []).includes(row.kind);
  if (euAloneIsGap && tags.length === 1 && tags[0] === "EU") {
    return {
      outcome: "eu_without_national_instrument",
      why: "tagged EU alone: the register holds no national instrument and no adopted standard for this obligation",
    };
  }

  const overlap = legal.filter((t) => basisLegal.has(t));
  if (overlap.length === 0) {
    // A standard-only path still applies anywhere it is adopted, even when the row also names
    // a jurisdiction this basis is not on.
    if (tags.includes("INTL")) {
      return {
        outcome: "applies_by_adoption",
        why: `${OUTCOME.applies_by_adoption} (the standard applies here; ${legal.join("·")} does not)`,
      };
    }
    return { outcome: "not_applicable", why: OUTCOME.not_applicable };
  }

  // The EU obligation binds, and its operative text is national. If this basis does not model
  // the national layer, the obligation is applicable but not resolvable — which is different
  // from "not applicable" and must never be rounded to it.
  // Named as the register names them, not as the expanded set: the answer to "which law
  // operates this?" is the tag that was written.
  const nationalTags = tags.filter((t) => t === "EU·ES" || t === "ES");
  const unmodelled =
    nationalTags.length > 0 && basisLegal.has("EU") && !basisHasNationalInstrument(basisSpec);
  if (unmodelled) {
    return {
      outcome: "national_instrument_unmodelled",
      why: `${nationalTags.join("·")} is operated by a national instrument this basis does not model`,
    };
  }

  if (legal.every((t) => basisLegal.has(t))) {
    return { outcome: "applies", why: OUTCOME.applies };
  }
  return {
    outcome: "applies_partially",
    why: `binds under ${overlap.join("·")} here; ${legal.filter((t) => !basisLegal.has(t)).join("·")} does not bind`,
  };
}

function basisHasNationalInstrument(basisSpec) {
  if (basisSpec.nationalInstrumentModelled === true) return true;
  const tags = basisSpec.legalTags ?? basisSpec.tags ?? [];
  return tags.includes("ES") || tags.includes("EU·ES") || tags.includes("US");
}

/** Every register row, resolved against a basis, with the outcome attached. */
function resolveBasis(input, { kind, layer } = {}) {
  const spec = typeof input === "string" ? { code: input, ...basis(input) } : validate(input);
  if (spec.ok === false) throw new Error(spec.errors.join("; "));
  const rows = registry.rows
    .filter((row) => (kind ? row.kind === kind : true))
    .filter((row) => (layer ? row.layer === layer : true))
    .map((row) => ({ ...row, resolution: resolveRow(row, spec) }));
  return rows;
}

/**
 * What the register says this basis obliges, grouped by outcome.
 *
 * `applicable` is the answer to "what must we be able to produce?"; `unresolved` is the list
 * the platform cannot satisfy without more instrumentation, and it is never empty by accident —
 * an EU basis is expected to have some.
 */
function coverage(input) {
  const spec = typeof input === "string" ? { code: input, ...basis(input) } : validate(input);
  if (spec.ok === false) throw new Error(spec.errors.join("; "));
  const rows = resolveBasis(input);
  const byOutcome = {};
  for (const row of rows) {
    byOutcome[row.resolution.outcome] = (byOutcome[row.resolution.outcome] ?? 0) + 1;
  }
  const applicable = rows.filter((r) =>
    [
      "applies",
      "applies_partially",
      "applies_by_adoption",
      "national_instrument_unmodelled",
      // It binds; the register simply cannot name the instrument. Counting it as applicable is
      // what makes the gap visible instead of turning it into an exemption.
      "eu_without_national_instrument",
    ].includes(r.resolution.outcome)
  );
  const unresolved = rows.filter((r) =>
    ["national_instrument_unmodelled", "eu_without_national_instrument"].includes(r.resolution.outcome)
  );
  return {
    basis: spec.code ?? spec.legalTags,
    label: spec.code ? vocabulary.bases[spec.code].label : "explicit tag set",
    tags: spec.tags,
    nationalInstrumentModelled: basisHasNationalInstrument(spec),
    totals: {
      register: rows.length,
      applicable: applicable.length,
      unresolved: unresolved.length,
      notApplicable: rows.filter((r) => r.resolution.outcome === "not_applicable").length,
    },
    byOutcome,
    // The counts that make the "EU alone" finding operational rather than rhetorical.
    byJurisdiction: rows.reduce((acc, row) => {
      const key = row.jurisdiction;
      acc[key] = acc[key] ?? { total: 0, applicable: 0 };
      acc[key].total += 1;
      if (applicable.includes(row)) acc[key].applicable += 1;
      return acc;
    }, {}),
    unresolved: unresolved.map((r) => ({
      id: r.id,
      title: r.title,
      jurisdiction: r.jurisdiction,
      outcome: r.resolution.outcome,
      why: r.resolution.why,
    })),
  };
}

/** The registers as shipped, for the settings screen and for the docs. */
function register() {
  return {
    vocabularyVersion: registry.vocabularyVersion,
    counts: registry.counts,
    sources: registry.sources,
    rows: registry.rows,
  };
}

/** A single row by id, resolved under a basis. */
function requirement(id, input) {
  const row = registry.rows.find((r) => r.id === id);
  if (!row) return null;
  const spec = typeof input === "string" ? { code: input, ...basis(input) } : validate(input);
  if (spec.ok === false) throw new Error(spec.errors.join("; "));
  return { ...row, resolution: resolveRow(row, spec) };
}

module.exports = {
  vocabulary,
  bases,
  basis,
  validate,
  resolveBasis,
  resolveRow,
  coverage,
  register,
  requirement,
  OUTCOMES: OUTCOME,
};
