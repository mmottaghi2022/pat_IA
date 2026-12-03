// ============================================================================
// settings/jurisdiction.js — "which basis are we working on?", asked and answered.
//
// Three bases: US, EU, ES. All three are supported; exactly one is active at a time, because
// the basis decides which obligations the platform says this organisation owes.
//
// What this module is careful about:
//
//   · The answer is a *setting*, not a guess. Until an operator sets it, `get()` reports
//     `configured: false` and the platform says so out loud. A default of "US" would tell a
//     Spanish company it owes nothing Spanish.
//   · Every change is a new version, attributed to the person in the session (never the
//     request body), with a reason, in an append-only history. "Why did the basis change the
//     week the accounts were filed?" is the question an auditor asks first.
//   · Changing the basis changes what is owed, so the answer carries the resolved register:
//     how many obligations apply, how many cannot be resolved to an instrument, and — for an
//     EU basis — exactly which national instruments are missing.
//
// The resolution itself lives in regulators/, derived from the annotated markdown registries.
// This module never re-implements the tag logic; it stores the choice and reports the
// consequences.
// ============================================================================

const regulators = require("../regulators");

const KEY = "jurisdiction";

class JurisdictionError extends Error {
  constructor(message, { code = "JURISDICTION_INVALID", details = null } = {}) {
    super(message);
    this.name = "JurisdictionError";
    this.code = code;
    this.details = details;
  }
}

function db(pat) {
  if (!pat) throw new JurisdictionError("a database handle is required", { code: "NO_DATABASE" });
  return pat;
}

/** The three options, with what each one means. For a settings screen or a prompt. */
function options() {
  return regulators.bases().map((basis) => ({
    ...basis,
    coverage: regulators.coverage(basis.code).totals,
  }));
}

/**
 * The current basis.
 *
 * `configured: false` is a legitimate, reportable state: a fresh deployment has not chosen yet,
 * and the platform must not pretend otherwise.
 */
function get({ pat } = {}) {
  const row = db(pat).prepare("SELECT value, version, updated_by, updated_at, reason FROM platform_settings WHERE key = ?").get(KEY);
  if (!row) {
    return {
      configured: false,
      basis: null,
      message:
        "No jurisdiction basis has been set. Choose US, EU or ES before the platform reports what this organisation owes.",
      options: options(),
    };
  }
  const value = JSON.parse(row.value);
  return {
    configured: true,
    // The options always travel with the answer: the settings screen renders the three bases
    // whether or not one is current, and a configured platform that omitted them produced a
    // panel with no choices on it (found by scripts/browser-check.js).
    options: options(),
    basis: value.basis,
    tags: value.tags,
    label: value.label,
    nationalInstrumentModelled: value.nationalInstrumentModelled,
    version: row.version,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
    reason: row.reason ?? value.reason ?? null,
    coverage: regulators.coverage(value.basis).totals,
    unresolved: regulators.coverage(value.basis).unresolved,
  };
}

/**
 * Set the basis.
 *
 * @param {object} args
 * @param {string} args.basis        "US" | "EU" | "ES" (or an explicit tag array)
 * @param {string} args.actor        the person, taken from the session by the caller
 * @param {string} args.reason       why — required, because the basis decides what is owed
 */
function set({ pat, basis, actor, reason } = {}) {
  const handle = db(pat);
  if (!actor) throw new JurisdictionError("a basis change needs an identified person", { code: "ACTOR_REQUIRED" });
  if (!reason || String(reason).trim().length < 8) {
    throw new JurisdictionError("a basis change needs a reason (at least 8 characters) — it changes what this organisation owes", {
      code: "REASON_REQUIRED",
    });
  }

  const validation = regulators.validate(basis);
  if (!validation.ok) {
    throw new JurisdictionError(validation.errors.join("; "), { code: "BASIS_INCOHERENT", details: validation.errors });
  }
  const code = validation.code;
  const coverage = regulators.coverage(code);

  const current = handle.prepare("SELECT value, version FROM platform_settings WHERE key = ?").get(KEY);
  const nextVersion = current ? current.version + 1 : 1;
  const value = {
    basis: code,
    tags: validation.tags,
    label: regulators.basis(code).label,
    nationalInstrumentModelled: validation.nationalInstrumentModelled,
    frameworks: regulators.basis(code).frameworks,
  };

  // One transaction: the setting and its history entry move together, so a crash cannot leave
  // a version with no record of who made it.
  const write = handle.transaction(() => {
    if (current) {
      handle
        .prepare("UPDATE platform_settings SET value = ?, version = ?, updated_by = ?, updated_at = datetime('now'), reason = ? WHERE key = ?")
        .run(JSON.stringify(value), nextVersion, actor, String(reason).trim(), KEY);
    } else {
      handle
        .prepare("INSERT INTO platform_settings (key, value, version, updated_by, reason) VALUES (?,?,?,?,?)")
        .run(KEY, JSON.stringify(value), nextVersion, actor, String(reason).trim());
    }
    handle
      .prepare(
        "INSERT INTO platform_settings_history (key, version, value, previous_value, changed_by, reason) VALUES (?,?,?,?,?,?)"
      )
      .run(KEY, nextVersion, JSON.stringify(value), current ? current.value : null, actor, String(reason).trim());
  });
  write();

  return {
    success: true,
    basis: code,
    label: value.label,
    tags: validation.tags,
    version: nextVersion,
    changedBy: actor,
    warnings: validation.warnings,
    coverage: coverage.totals,
    // The rows the platform can now say it owes but cannot resolve to an instrument. Empty for
    // US and ES; for EU it is the national layer the platform is missing.
    unresolved: coverage.unresolved,
  };
}

/** The change log for the basis, newest first. */
function history({ pat, limit = 20 } = {}) {
  return db(pat)
    .prepare(
      "SELECT version, value, previous_value, changed_by, reason, changed_at FROM platform_settings_history WHERE key = ? ORDER BY version DESC LIMIT ?"
    )
    .all(KEY, Math.max(1, Math.min(200, Number(limit) || 20)))
    .map((row) => ({
      version: row.version,
      basis: JSON.parse(row.value).basis,
      previousBasis: row.previous_value ? JSON.parse(row.previous_value).basis : null,
      changedBy: row.changed_by,
      reason: row.reason,
      changedAt: row.changed_at,
    }));
}

/**
 * The register resolved against the current basis.
 *
 * Returns nothing when no basis is set — an unconfigured platform owes nothing *yet*, and
 * inventing a default here is how a company ends up filing under the wrong regime.
 */
function obligations({ pat, kind, layer, outcome } = {}) {
  const current = get({ pat });
  if (!current.configured) return { configured: false, message: current.message, rows: [] };
  const rows = regulators.resolveBasis(current.basis, { kind, layer });
  const filtered = outcome ? rows.filter((r) => r.resolution.outcome === outcome) : rows;
  return {
    configured: true,
    basis: current.basis,
    label: current.label,
    totals: current.coverage,
    rows: filtered.map((r) => ({
      id: r.id,
      title: r.title,
      kind: r.kind,
      layer: r.layer,
      jurisdiction: r.jurisdiction,
      alsoAppliesUnder: r.alsoAppliesUnder ?? null,
      sources: r.sources,
      verification: r.verification,
      outcome: r.resolution.outcome,
      why: r.resolution.why,
    })),
  };
}

module.exports = { KEY, JurisdictionError, options, get, set, history, obligations };
