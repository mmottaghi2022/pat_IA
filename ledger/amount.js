// ============================================================================
// ledger/amount.js — exact decimal arithmetic for the posting core.
//
// PostgreSQL stores money as NUMERIC and quantities as NUMERIC(18,4). JavaScript has no
// decimal type: `Number(row.unit_cost)` is a binary float, and `quantity * unitCost`
// accumulates error that depends on how many batches were consumed. The result is still a
// plausible number, which is why it survives review.
//
// So the core converts to a scaled integer (BigInt) at the boundary and converts back once,
// at the end. Three rules:
//
//   1. A value that is not a plain decimal string is refused, not coerced. `Number("1,000")`
//      is NaN and `parseFloat("12abc")` is 12; neither is a quantity.
//   2. Rounding is half-up on integers, implemented here, so it cannot drift by platform.
//   3. Nothing returns a float. Money leaves this module as a decimal string.
// ============================================================================

/** Minor units (2 decimal places) for money: the scale the ledger stores. */
const MONEY_SCALE = 2n;
/** Quantity and unit cost: `NUMERIC(18,4)`. */
const QUANTITY_SCALE = 4n;

const DECIMAL = /^\d+(\.\d+)?$/;

/**
 * Parse a non-negative decimal into a scaled BigInt, refusing anything imprecise.
 *
 * @param {string|number|bigint} value
 * @param {number|bigint} places  how many decimal places will be kept
 * @param {{allowNegative?: boolean, allowTruncate?: boolean}} [opts]
 * @returns {bigint}
 */
function toScaled(value, places, opts = {}) {
  const { allowNegative = false, allowTruncate = false } = opts;
  if (value === null || value === undefined) throw new Error("a decimal value is required");
  let text = typeof value === "string" ? value.trim() : String(value);
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error(`${text} is not a number`);
  let negative = false;
  if (text.startsWith("-")) {
    if (!allowNegative) throw new Error(`${text} is negative and this value is a magnitude`);
    negative = true;
    text = text.slice(1);
  }
  if (text.startsWith("+")) text = text.slice(1);
  if (!DECIMAL.test(text)) throw new Error(`${JSON.stringify(String(value))} is not a decimal`);
  const [whole, fraction = ""] = text.split(".");
  const limit = Number(places);
  if (fraction.length > limit) {
    if (!allowTruncate) {
      throw new Error(`${JSON.stringify(String(value))} has ${fraction.length} decimal places; the column holds ${limit}`);
    }
    return toScaled(`${whole}.${fraction.slice(0, limit)}`, places, opts);
  }
  const padded = fraction.padEnd(limit, "0");
  const scaled = BigInt(whole || "0") * 10n ** BigInt(limit) + BigInt(padded || "0");
  return negative ? -scaled : scaled;
}

/**
 * Parse a decimal of ANY precision and round it half-up to `places`.
 *
 * Used for a value PostgreSQL computed and rounded to sixteen digits, such as a weighted
 * average unit cost: `10.0066666666666667` becomes `10.0067`, which is what the Rust core
 * produces from the exact fraction. Truncating instead would make the two cores disagree by
 * a hundredth of a cent per batch, silently.
 */
function toScaledHalfUp(value, places) {
  const text = typeof value === "string" ? value.trim() : String(value);
  if (!DECIMAL.test(text)) throw new Error(`${JSON.stringify(String(value))} is not a decimal`);
  const [whole, fraction = ""] = text.split(".");
  const limit = Number(places);
  const kept = fraction.slice(0, limit).padEnd(limit, "0");
  const scaled = BigInt(whole || "0") * 10n ** BigInt(limit) + BigInt(kept || "0");
  const dropped = fraction.slice(limit);
  if (!dropped) return scaled;
  const roundUp = dropped[0] >= "5";
  return roundUp ? scaled + 1n : scaled;
}

/** Integer division rounded half away from zero. */
function roundDivHalfUp(numerator, denominator) {
  if (denominator === 0n) throw new Error("division by zero");
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const quotient = n / d;
  const remainder = n % d;
  const rounded = remainder * 2n >= d ? quotient + 1n : quotient;
  return negative ? -rounded : rounded;
}

/**
 * Cost of `quantity × unitCost`, rounded once, half-up, to the money scale.
 *
 * Both inputs are scaled by 10^4, so the product is scaled by 10^8; money is 10^2, hence the
 * division by 10^6. Doing it in BigInt means the intermediate cannot lose a digit — the
 * difference between this and `take * Number(b.unit_cost)` is that this answer does not
 * depend on how many batches were summed.
 */
function costMinor(quantityScaled, unitCostScaled) {
  const product = BigInt(quantityScaled) * BigInt(unitCostScaled);
  // product is scaled by 10^(4+4); minor units are scaled by 10^2, so divide by 10^6.
  // (Scales here are *exponents of places*, not 10^places — `QUANTITY_SCALE ** 2n` would be 16.)
  const divisor = 10n ** (2n * QUANTITY_SCALE - MONEY_SCALE);
  return roundDivHalfUp(product, divisor);
}

/** Value of a scaled quantity in `places` decimal places, as a string. */
function fromScaled(scaled, places) {
  const negative = scaled < 0n;
  const magnitude = negative ? -scaled : scaled;
  const divisor = 10n ** BigInt(Number(places));
  const whole = magnitude / divisor;
  const fraction = (magnitude % divisor).toString().padStart(Number(places), "0");
  const text = Number(places) === 0 ? `${whole}` : `${whole}.${fraction}`;
  return `${negative ? "-" : ""}${text}`;
}

/** Money for display or for a NUMERIC column: always two decimal places. */
const minorToDecimal = (minor) => fromScaled(BigInt(minor), MONEY_SCALE);

/** Quantity / unit cost for a NUMERIC(18,4) column. */
const scaledToQuantity = (scaled) => fromScaled(BigInt(scaled), QUANTITY_SCALE);

const toMoneyMinor = (value) => toScaled(value, MONEY_SCALE, { allowNegative: true });
const toQuantityScaled = (value) => toScaled(value, QUANTITY_SCALE);
const toUnitCostScaled = (value) => toScaled(value, QUANTITY_SCALE);

module.exports = {
  MONEY_SCALE,
  QUANTITY_SCALE,
  toScaled,
  toScaledHalfUp,
  roundDivHalfUp,
  costMinor,
  fromScaled,
  minorToDecimal,
  scaledToQuantity,
  toMoneyMinor,
  toQuantityScaled,
  toUnitCostScaled,
};
