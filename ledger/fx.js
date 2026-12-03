// ============================================================================
// ledger/fx.js — the rate store, the one conversion, and nothing else.
//
// FX-2 says conversion happens only at a boundary. This module therefore exposes the pieces a
// boundary needs and no general-purpose "convert(amount, rate)" helper that a caller could invoke
// from an extractor or an assembler:
//
//   storeRate      append-only insert; a corrected rate is a new row (FX-7)
//   lookupRate     exact (base, quote, type, date), else the latest within the policy age,
//                  else FX_RATE_NOT_AVAILABLE — never interpolate, never guess
//   convertMinor   the arithmetic, exact: amount_minor × rate(1e8) / 1e8, rounded once, half up
//   invertRate     an operator's market quote in the opposite direction, labelled
//   translationReserve  a foreign operation's translated-vs-functional difference (equity)
//
// Direction is not negotiable and is fixed here: `rate` means **units of the quote currency per
// one unit of the base**, and the pair is always (transaction, functional). A 1,000.00 USD invoice
// in a EUR book with 1 EUR = 1.10 USD is stored as base USD, quote EUR, rate 0.909091 —
// amount_func = 909.09.
//
// `convertMinor` is deliberately not exported on its own: `posting.postBoundary` is the only
// caller, and it is the function that refuses a triangulated pair and writes the evidence.
// ============================================================================

const RATE_TYPE = new Set(["spot", "closing", "average"]);
const RATE_SOURCE = new Set(["ecb", "cbi", "bank", "contract", "manual"]);
const RATE_BASIS = new Set(["direct", "market_inverted"]);
const BOUNDARY = new Set(["recognition", "settlement", "closing", "translation", "tax"]);

/** How many decimal places a stored rate carries. Never round an intermediate (FX-5). */
const RATE_SCALE = 8;
const RATE_UNIT = 10n ** BigInt(RATE_SCALE);

class FxError extends Error {
  constructor(message, { code = "FX_ERROR", details = null } = {}) {
    super(message);
    this.name = "FxError";
    this.code = code;
    this.details = details;
  }
}

const ISO_CURRENCY = /^[A-Z]{3}$/;
const DECIMAL = /^\d+(\.\d+)?$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A rate as a scaled integer, refusing anything a NUMERIC(18,8) cannot hold exactly. */
function rateToScaled(rate) {
  const text = String(rate ?? "").trim();
  if (!DECIMAL.test(text)) throw new FxError(`${JSON.stringify(String(rate))} is not a rate`, { code: "FX_RATE_INVALID" });
  const [whole, fraction = ""] = text.split(".");
  if (fraction.length > RATE_SCALE) {
    throw new FxError(`${text} has ${fraction.length} decimal places; the store holds ${RATE_SCALE}`, { code: "FX_RATE_TOO_PRECISE" });
  }
  const scaled = BigInt(whole || "0") * RATE_UNIT + BigInt((fraction + "0".repeat(RATE_SCALE)).slice(0, RATE_SCALE));
  if (scaled <= 0n) throw new FxError(`a rate must be positive, got ${text}`, { code: "FX_RATE_INVALID" });
  return scaled;
}

/** The canonical 8-decimal text for a scaled rate. */
function scaledToRate(scaled) {
  const negative = scaled < 0n;
  const magnitude = negative ? -scaled : scaled;
  const whole = magnitude / RATE_UNIT;
  const fraction = (magnitude % RATE_UNIT).toString().padStart(RATE_SCALE, "0");
  return `${negative ? "-" : ""}${whole}.${fraction}`;
}

/**
 * Invert a market quote supplied in the opposite direction.
 *
 * An operator who says "1.10 USD per EUR" in a EUR-functional book with a USD invoice is giving
 * the market convention, not the pair direction. Inverting is arithmetic; *silently* inverting is
 * the defect. The result carries its label so the stored rate says which way it was read.
 */
function invertRate(rate) {
  const scaled = rateToScaled(rate);
  // 1/x to 8 places, half up: (1e8 * 1e8) / x = 1e16 / scaled
  const numerator = RATE_UNIT * RATE_UNIT;
  const quotient = numerator / scaled;
  const remainder = numerator % scaled;
  const rounded = remainder * 2n >= scaled ? quotient + 1n : quotient;
  if (rounded <= 0n) throw new FxError(`${rate} cannot be inverted`, { code: "FX_RATE_INVALID" });
  return { rate: scaledToRate(rounded), basis: "market_inverted" };
}

/**
 * amount_func = amount_txn × rate, exactly, rounded once at the end.
 *
 * Both operands are integers (minor units; scaled rate), so the product is exact in BigInt and the
 * single division is the only place a rounding decision is made.
 */
function convertMinor(amountMinor, rate) {
  const scaled = rateToScaled(rate);
  const amount = BigInt(amountMinor);
  const negative = amount < 0n;
  const magnitude = negative ? -amount : amount;
  const product = magnitude * scaled;
  const quotient = product / RATE_UNIT;
  const remainder = product % RATE_UNIT;
  const rounded = remainder * 2n >= RATE_UNIT ? quotient + 1n : quotient;
  return negative ? -rounded : rounded;
}

function validateRate({ base, quote, rateType, source, rateDate, rateBasis }) {
  for (const [field, value] of [["base", base], ["quote", quote]]) {
    if (!ISO_CURRENCY.test(String(value ?? ""))) {
      throw new FxError(`${field} ${JSON.stringify(value)} is not an ISO 4217 code`, { code: "FX_CURRENCY_INVALID" });
    }
  }
  if (base === quote) throw new FxError(`a rate from ${base} to itself is not a conversion`, { code: "FX_SAME_CURRENCY" });
  if (!RATE_TYPE.has(rateType)) throw new FxError(`${rateType} is not a rate type (spot, closing, average)`, { code: "FX_RATE_TYPE_INVALID" });
  if (!RATE_SOURCE.has(source)) {
    throw new FxError(`${source} is not a rate source (ecb, cbi, bank, contract, manual)`, { code: "FX_RATE_SOURCE_INVALID" });
  }
  if (rateBasis !== undefined && !RATE_BASIS.has(rateBasis)) {
    throw new FxError(`${rateBasis} is not a rate basis (direct, market_inverted)`, { code: "FX_RATE_BASIS_INVALID" });
  }
  if (!ISO_DATE.test(String(rateDate ?? ""))) throw new FxError(`rate_date must be an ISO date, got ${rateDate}`, { code: "FX_RATE_DATE_INVALID" });
}

/**
 * Store a rate. Append-only: an existing row is never updated, and a corrected rate is a new row
 * with a later `fetched_at` (FX-7).
 */
async function storeRate({ client, base, quote, rate, rateDate, rateType = "spot", source = "manual", createdBy, publishedAt = null, rateBasis = "direct" }) {
  if (!client) throw new FxError("a database client is required", { code: "FX_NO_CLIENT" });
  validateRate({ base, quote, rateType, source, rateDate, rateBasis });
  if (!createdBy) throw new FxError("a rate needs the person or process that recorded it", { code: "FX_AUTHOR_REQUIRED" });
  const canonical = scaledToRate(rateToScaled(rate));
  const { rows } = await client.query(
    `INSERT INTO ledger.fx_rates (base, quote, rate, rate_date, rate_type, source, rate_basis, published_at, created_by)
     VALUES ($1,$2,$3::numeric,$4::date,$5,$6,$7,$8,$9)
     RETURNING rate_id, base, quote, rate::text, rate_date, rate_type, source, rate_basis, created_by`,
    [base, quote, canonical, rateDate, rateType, source, rateBasis, publishedAt, createdBy]
  );
  return rows[0];
}

/**
 * The rate for a conversion, or a refusal.
 *
 * Exact match on the date first — a historical report must reproduce the rate used, not today's.
 * A stale rate is allowed only inside the policy window (`fx_rate_max_age_days`), because a rate
 * from three months ago is not a spot rate, it is an assumption.
 */
async function lookupRate({ client, base, quote, rateType = "spot", date, maxAgeDays = 3 }) {
  if (!client) throw new FxError("a database client is required", { code: "FX_NO_CLIENT" });
  validateRate({ base, quote, rateType, source: "manual", rateDate: date });
  const { rows } = await client.query(
    // rate_date::text, not a Date: a rate date is a calendar date and must survive the timezone.
    `SELECT rate::text AS rate, rate_date::text AS rate_date, rate_type, source, rate_basis, fetched_at
       FROM ledger.fx_rates
      WHERE base = $1 AND quote = $2 AND rate_type = $3 AND rate_date <= $4::date
      ORDER BY rate_date DESC, fetched_at DESC
      LIMIT 1`,
    [base, quote, rateType, date]
  );
  if (!rows.length) {
    throw new FxError(`no ${rateType} rate for ${base}/${quote} on or before ${date}`, {
      code: "FX_RATE_NOT_AVAILABLE",
      details: { base, quote, rateType, date },
    });
  }
  const row = rows[0];
  const ageDays = Math.round((Date.parse(date) - Date.parse(row.rate_date)) / 86400000);
  if (ageDays > maxAgeDays) {
    throw new FxError(
      `the latest ${rateType} rate for ${base}/${quote} is ${ageDays} days old (${row.rate_date}); policy allows ${maxAgeDays} — record a current rate rather than reusing it`,
      { code: "FX_RATE_TOO_STALE", details: { base, quote, rateType, rateDate: row.rate_date, ageDays, maxAgeDays } }
    );
  }
  return { ...row, ageDays };
}

/**
 * A foreign operation's presentation translation: the difference between the functional balance
 * and the same balance translated at the presentation rate belongs to equity, not profit
 * (IAS 21.38–43; ASC 830-30; PGC NRV 11ª §2).
 *
 * Returned rather than posted: the destination account is a chart decision (WP5), and this module
 * does not seed accounts.
 */
function translationReserve({ functionalMinor, rate }) {
  const translated = convertMinor(functionalMinor, rate);
  const difference = translated - BigInt(functionalMinor);
  return {
    functionalMinor: BigInt(functionalMinor).toString(),
    translatedMinor: translated.toString(),
    reserveMinor: difference.toString(),
    direction: difference > 0n ? "gain" : difference < 0n ? "loss" : "none",
    destinationAccount: "3950",
    rate: scaledToRate(rateToScaled(rate)),
  };
}

/**
 * The functional amount a line was *measured at when it was posted*.
 *
 * T8 exists because a report that re-fetches a rate is not reproducible; this reads the stored
 * amount, never the rate store, so a 2027 rate cannot change a 2026 figure.
 */
async function storedFunctional({ client, eventId, accountCode, currency = null }) {
  const { rows } = await client.query(
    `SELECT en.amount_func::text AS amount_func,
            en.debit_amount::text  AS debit,
            en.credit_amount::text AS credit,
            en.currency,
            en.fx_rate::text       AS fx_rate,
            en.fx_rate_date::text  AS fx_rate_date,
            en.fx_rate_type,
            en.fx_rate_source,
            en.fx_boundary,
            en.fx_pair
       FROM ledger.entries en
       JOIN ledger.accounts a ON a.account_id = en.account_id
      WHERE en.event_id = $1::text::uuid AND a.code = $2
        AND ($3::text IS NULL OR en.currency = $3)`,
    [eventId, accountCode, currency]
  );
  return rows;
}

module.exports = {
  FxError,
  RATE_SCALE,
  RATE_TYPE,
  RATE_SOURCE,
  RATE_BASIS,
  BOUNDARY,
  rateToScaled,
  scaledToRate,
  invertRate,
  convertMinor,
  storeRate,
  lookupRate,
  translationReserve,
  storedFunctional,
};
