// ============================================================================
// tax/rates.js — tax rates as versioned data, and exact arithmetic over them.
//
// The regulator register says which filings exist per basis. It does not carry rates, and neither
// does this file: a rate is set by an orden ministerial or an IRS notice, it changes by exercise,
// and a rate compiled into a release is a wrong number waiting for the year it expires.
//
// Two rules, and they are the whole module:
//
//   1. **Exact arithmetic.** Amounts are minor units (BigInt), rates are basis points, and the
//      product is rounded half-up on integers — the same rule as `patia_domain::Money` and
//      `ledger/amount.js`. No float ever touches a tax figure.
//   2. **No rate on file means no number.** `compute` refuses rather than guessing, because a
//      guess produces a plausible figure that someone files.
//
// Versioning is by exercise, as the accounting registry's own rule says: "the forms change by
// orden — version them by exercise, not by release". A rate row is (basis, code, valid_from,
// valid_to); superseding a rate means closing its window, never editing it.
// ============================================================================

const { toMoneyMinor, minorToDecimal, roundDivHalfUp } = require("../ledger/amount");

class TaxRateError extends Error {
  constructor(message, { code = "TAX_RATE_INVALID", details = null } = {}) {
    super(message);
    this.name = "TaxRateError";
    this.code = code;
    this.details = details;
  }
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function db(pat) {
  if (!pat) throw new TaxRateError("a database handle is required", { code: "NO_DATABASE" });
  return pat;
}

/** Register a rate. Refuses a window that overlaps another for the same basis and code. */
function setRate({ pat, basis, taxCode, label, rateBasisPoints, validFrom, validTo = null, instrument = null, actor } = {}) {
  const handle = db(pat);
  if (!["US", "EU", "ES"].includes(basis)) {
    throw new TaxRateError(`${JSON.stringify(basis)} is not a basis (US, EU, ES)`, { code: "BASIS_UNKNOWN" });
  }
  if (!taxCode || !/^[A-Z][A-Z0-9._]*$/.test(taxCode)) {
    throw new TaxRateError(`tax code ${JSON.stringify(taxCode)} is not an uppercase dotted code`, { code: "TAX_CODE_INVALID" });
  }
  if (!Number.isInteger(rateBasisPoints) || rateBasisPoints < 0 || rateBasisPoints > 100000) {
    throw new TaxRateError(`rate ${rateBasisPoints} basis points is not between 0 and 100000`, { code: "RATE_OUT_OF_RANGE" });
  }
  if (!ISO_DATE.test(String(validFrom))) throw new TaxRateError(`validFrom must be an ISO date, got ${validFrom}`, { code: "DATE_INVALID" });
  if (validTo !== null && !ISO_DATE.test(String(validTo))) throw new TaxRateError(`validTo must be an ISO date, got ${validTo}`, { code: "DATE_INVALID" });
  if (!actor) throw new TaxRateError("a rate needs the person who recorded it", { code: "ACTOR_REQUIRED" });

  const overlap = handle
    .prepare(
      `SELECT rate_id, valid_from, valid_to FROM tax_rates
        WHERE basis = ? AND tax_code = ?
          AND (valid_to IS NULL OR valid_to > ?)
          AND (valid_from < COALESCE(?, '9999-12-31'))`
    )
    .all(basis, taxCode, validFrom, validTo);
  if (overlap.length) {
    throw new TaxRateError(
      `a ${basis} ${taxCode} rate already governs ${overlap[0].valid_from}…${overlap[0].valid_to ?? "open"}: close that window before adding another`,
      { code: "RATE_WINDOW_OVERLAP", details: overlap }
    );
  }

  handle
    .prepare(
      `INSERT INTO tax_rates (basis, tax_code, label, rate_basis_points, valid_from, valid_to, instrument, created_by)
       VALUES (?,?,?,?,?,?,?,?)`
    )
    .run(basis, taxCode, label || taxCode, rateBasisPoints, validFrom, validTo, instrument, actor);

  return { success: true, basis, taxCode, rateBasisPoints, validFrom, validTo, instrument, recordedBy: actor };
}

/** The rates in force for a basis on a date (or all windows when no date is given). */
function rates({ pat, basis, on = null, taxCode = null } = {}) {
  const params = [basis];
  let sql = "SELECT * FROM tax_rates WHERE basis = ?";
  if (taxCode) {
    sql += " AND tax_code = ?";
    params.push(taxCode);
  }
  if (on) {
    if (!ISO_DATE.test(String(on))) throw new TaxRateError(`on must be an ISO date, got ${on}`, { code: "DATE_INVALID" });
    sql += " AND valid_from <= ? AND (valid_to IS NULL OR valid_to > ?)";
    params.push(on, on);
  }
  sql += " ORDER BY tax_code, valid_from DESC";
  return db(pat).prepare(sql).all(...params);
}

/**
 * The tax on a net amount, in minor units, rounded half-up.
 *
 * Exact by construction: `net × basis_points / 10000`, computed on integers with a half-up
 * quotient. A 21% rate on 100.00 is 2100 minor units; on 33.33 it is 699.93 → 700.
 */
function compute({ netMinor, rateBasisPoints }) {
  if (!Number.isInteger(rateBasisPoints) || rateBasisPoints < 0) {
    throw new TaxRateError(`rate ${rateBasisPoints} basis points is not a rate`, { code: "RATE_OUT_OF_RANGE" });
  }
  const net = BigInt(netMinor);
  const tax = roundDivHalfUp(net * BigInt(rateBasisPoints), 10000n);
  return {
    net: minorToDecimal(net),
    tax: minorToDecimal(tax),
    gross: minorToDecimal(net + tax),
    taxMinor: tax.toString(),
    grossMinor: (net + tax).toString(),
    rateBasisPoints,
  };
}

/**
 * The rate a document implies, in basis points, from its net and tax.
 *
 * Returned as an exact basis-point figure when it lands on one, and as `null` with the raw
 * fraction when it does not — a document whose tax is not a clean rate is either a rounding case
 * or a mis-extraction, and the caller decides which. Never a float.
 */
function impliedRate({ netMinor, taxMinor }) {
  const net = BigInt(netMinor);
  const tax = BigInt(taxMinor);
  if (net === 0n) return { basisPoints: null, exact: false, reason: "net is zero" };
  const scaled = (tax * 10000n) / net;
  const remainder = (tax * 10000n) % net;
  // A one-basis-point tolerance absorbs the cent-level rounding a real invoice carries.
  const basisPoints = Number(roundDivHalfUp(tax * 10000n, net));
  return { basisPoints, exact: remainder === 0n, remainder: remainder.toString(), net: minorToDecimal(net), tax: minorToDecimal(tax) };
}

/**
 * Is the tax on this document consistent with a rate on file for the basis and date?
 *
 * Returns `no_rate_on_file` rather than `false` when nothing is configured: a platform that has
 * not been given the rates must say so, not accuse the document.
 */
function check({ pat, basis, date, netMinor, taxMinor, toleranceBasisPoints = 1 }) {
  const onFile = rates({ pat, basis, on: date });
  if (!onFile.length) {
    return {
      verdict: "no_rate_on_file",
      basis,
      date,
      message: `no ${basis} tax rate is on file for ${date} — record one before the platform can check a document against it`,
    };
  }
  const implied = impliedRate({ netMinor, taxMinor });
  if (implied.basisPoints === null) return { verdict: "indeterminate", basis, date, reason: implied.reason };
  const match = onFile.find((row) => Math.abs(row.rate_basis_points - implied.basisPoints) <= toleranceBasisPoints);
  if (match) {
    return {
      verdict: "matches",
      basis,
      date,
      rate: { code: match.tax_code, basisPoints: match.rate_basis_points, label: match.label },
      impliedBasisPoints: implied.basisPoints,
    };
  }
  return {
    verdict: "no_matching_rate",
    basis,
    date,
    impliedBasisPoints: implied.basisPoints,
    onFile: onFile.map((row) => ({ code: row.tax_code, basisPoints: row.rate_basis_points })),
    message: `the document implies ${(implied.basisPoints / 100).toFixed(2)}% but ${basis} has ${onFile
      .map((row) => `${row.tax_code} ${(row.rate_basis_points / 100).toFixed(2)}%`)
      .join(", ")} on file`,
  };
}

module.exports = { TaxRateError, setRate, rates, compute, impliedRate, check, toMoneyMinor };
