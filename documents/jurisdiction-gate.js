// ============================================================================
// documents/jurisdiction-gate.js — the basis decides what may be proposed, not just reported.
//
// Until this module existed, the basis was a *setting that reported*: it told an operator what the
// register said, and nothing stopped a Spanish AEAT form from being proposed as a US filing. A
// compliance setting that does not bite is decoration.
//
// The gate runs where a proposal is created (documents/tools.js, next to the filing gate) because
// that is where an internal document becomes a claim about what the company owes:
//
//   · intake stays open — a Spanish invoice arriving at a US group is evidence, and refusing to
//     store it would be refusing to read your own post;
//   · a *proposal* is refused when every register row that covers the Xdoc type is not applicable
//     to the basis in force. All of them, not one: a type covered by an EU row and a US row is the
//     same document seen under two regimes, which is legitimate;
//   · a type with no annotation is allowed and says so (`JURISDICTION_UNANNOTATED`). 78 of the 88
//     Xdoc types are in that state — the accounting registry annotates by family, with per-row
//     facts only where the prose gives them. A gate that guessed would refuse legitimate documents
//     and teach people to bypass it.
//
// Fail-open with a named warning is the deliberate choice for an unannotated type; fail-closed is
// the choice for a positively inapplicable one.
// ============================================================================

const regulators = require("../regulators");
const vocabulary = require("../regulators/vocabulary.json");
const xdocJurisdiction = require("../regulators/xdoc-jurisdiction.json");
const settings = require("../settings/jurisdiction");
const xdocs = require("./xdocs");

/** The register rows that cover an Xdoc type: by identity, and through the coverage map. */
function sourcesFor(xdocType) {
  const all = regulators.register().rows;
  const byId = new Map(all.map((row) => [row.id, row]));
  const ids = new Set();
  // Identity first: a TAXDOC.* row and a catalog type share a code, and the register annotates
  // the tax form directly (the AEAT model table). Without this, every tax filing looked
  // unannotated because the coverage map points at TX-* rows that Part 11 annotates by family.
  if (byId.has(xdocType)) ids.add(xdocType);
  for (const id of xdocJurisdiction.types[xdocType]?.sources ?? []) ids.add(id);
  const rows = [...ids].map((id) => byId.get(id)).filter(Boolean);
  return rows.length ? rows : null;
}

/** A row's kind decides whether a basis may refuse a document on it. */
function mayRefuse(rows) {
  const enforceKinds = new Set(vocabulary.gate?.enforceKinds ?? ["tax_form", "audit_filing"]);
  return rows.some((row) => enforceKinds.has(row.kind));
}

/**
 * May this Xdoc type be proposed under the basis in force?
 *
 * @param {{pat: object, xdocType: string}} args
 * @returns {{ok: boolean, code: string, message: string, basis?: string, sources?: object[], warnings?: string[]}}
 */
function check({ pat, xdocType } = {}) {
  if (!xdocType) {
    return { ok: true, code: "JURISDICTION_NOT_APPLICABLE_CHECK", message: "no Xdoc type to check" };
  }
  // An unknown type is the catalog's problem, not the gate's: the Xdoc validation immediately
  // after this refuses it with a better message.
  if (!xdocs.get(xdocType)) {
    return { ok: true, code: "JURISDICTION_UNKNOWN_TYPE", message: `${xdocType} is not a catalog type` };
  }

  const current = settings.get({ pat });
  if (!current.configured) {
    return {
      ok: true,
      code: "JURISDICTION_UNCONFIGURED",
      message:
        "no jurisdiction basis is set, so the platform cannot say whether this document is owed here — set one with the Jurisdiction panel or scripts/set-jurisdiction.js",
      warnings: ["JURISDICTION_UNCONFIGURED"],
    };
  }

  const rows = sourcesFor(xdocType);
  if (!rows) {
    return {
      ok: true,
      basis: current.basis,
      code: "JURISDICTION_UNANNOTATED",
      message: `${xdocType} has no jurisdiction annotation in the regulator register; it is not refused on jurisdiction grounds`,
      warnings: ["JURISDICTION_UNANNOTATED"],
    };
  }

  const resolved = rows.map((row) => {
    const resolution = regulators.resolveRow(row, regulators.basis(current.basis));
    return { id: row.id, title: row.title, jurisdiction: row.jurisdiction, ...resolution };
  });
  const applicable = resolved.filter((r) => r.outcome !== "not_applicable");
  const unresolved = resolved.filter(
    (r) => r.outcome === "national_instrument_unmodelled" || r.outcome === "eu_without_national_instrument"
  );

  if (applicable.length === 0 && !mayRefuse(rows)) {
    // Every source says "not this regime", but none of them is a statutory filing: an EU invoice
    // in the US is ordinary commerce whose content rule simply does not apply there.
    return {
      ok: true,
      basis: current.basis,
      code: "JURISDICTION_NOT_STATUTORY",
      message: `${xdocType} has no application under ${current.basis}, but it is not a statutory filing, so it is not refused: ${
        resolved.map((r) => `${r.id} is ${r.jurisdiction}`).join("; ")
      }`,
      sources: resolved,
      warnings: ["JURISDICTION_NOT_STATUTORY"],
    };
  }

  if (applicable.length === 0) {
    return {
      ok: false,
      basis: current.basis,
      code: "JURISDICTION_MISMATCH",
      message: `${xdocType} is not an obligation under the ${current.basis} basis: ${
        resolved.map((r) => `${r.id} is ${r.jurisdiction}`).join("; ")
      }`,
      sources: resolved,
      warnings: [],
    };
  }

  return {
    ok: true,
    basis: current.basis,
    code: "JURISDICTION_OK",
    message:
      unresolved.length > 0
        ? `${xdocType} is owed under ${current.basis}, but ${unresolved
            .map((r) => `${r.id} (${r.jurisdiction})`)
            .join(", ")} cannot be resolved to an instrument this basis models`
        : `${xdocType} is owed under ${current.basis}`,
    sources: resolved,
    warnings: unresolved.length > 0 ? ["JURISDICTION_INSTRUMENT_UNMODELLED"] : [],
  };
}

/** The verdict for every catalog type, for a report or a settings screen. */
function matrix({ pat, kind = null } = {}) {
  const current = settings.get({ pat });
  return Object.keys(xdocJurisdiction.types)
    .map((xdocType) => {
      const verdict = check({ pat, xdocType });
      return {
        xdocType,
        annotated: verdict.code !== "JURISDICTION_UNANNOTATED",
        basis: current.basis ?? null,
        ok: verdict.ok,
        code: verdict.code,
        outcome: verdict.sources?.map((s) => s.outcome).join(",") ?? null,
      };
    })
    .filter((row) => (kind ? row.code === kind : true));
}

module.exports = { check, matrix, sourcesFor };
