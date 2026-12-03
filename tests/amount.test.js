// ============================================================================
// tests/amount.test.js — the exact decimal arithmetic the posting core runs on.
//
// These are the properties the conformance gate depends on: if `costMinor` rounds
// differently from `patia_domain::Money`/`Quantity`, the two cores post different ledger
// amounts and the gate fails — or worse, passes because nothing compared the cents.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert");
const amount = require("../ledger/amount");

test("a decimal is parsed to a scaled integer and printed back unchanged", () => {
  for (const [text, places, printed] of [
    ["1234.56", 2, "1234.56"],
    ["0.01", 2, "0.01"],
    ["10", 2, "10.00"],
    ["12.3456", 4, "12.3456"],
    ["0.0001", 4, "0.0001"],
  ]) {
    const scaled = amount.toScaled(text, places);
    assert.equal(amount.fromScaled(scaled, places), printed, text);
  }
});

test("more decimal places than the column holds is refused, not silently rounded", () => {
  assert.throws(() => amount.toScaled("1.234", 2), /decimal places/);
  assert.throws(() => amount.toQuantityScaled("0.00001"), /decimal places/);
});

test("a value that is not a plain decimal is refused", () => {
  for (const bad of ["1,000", "12abc", "", " ", "1.2.3", "1e5", "NaN", Infinity]) {
    assert.throws(() => amount.toScaled(bad, 2), `${String(bad)} must be refused`);
  }
});

test("a negative value is refused where the value is a magnitude", () => {
  assert.throws(() => amount.toQuantityScaled("-1"), /negative/);
  assert.equal(amount.toMoneyMinor("-12.34"), -1234n, "money may be negative");
});

test("cost is quantity × unit cost, rounded once, half up", () => {
  const cost = (q, u) => amount.minorToDecimal(amount.costMinor(amount.toQuantityScaled(q), amount.toUnitCostScaled(u)));
  // The case that used to be a float: 10 × 12.3456 is 123.456, which is not a money amount.
  assert.equal(cost("10", "12.3456"), "123.46");
  assert.equal(cost("3", "12.3456"), "37.04");
  assert.equal(cost("0.3333", "3.00"), "1.00");
  assert.equal(cost("2.5", "10.0067"), "25.02");
  assert.equal(cost("100", "0.10"), "10.00");
});

test("round half up is away from zero on both sides", () => {
  assert.equal(amount.roundDivHalfUp(15n, 10n), 2n);
  assert.equal(amount.roundDivHalfUp(-15n, 10n), -2n);
  assert.equal(amount.roundDivHalfUp(14n, 10n), 1n);
  assert.equal(amount.roundDivHalfUp(-14n, 10n), -1n);
});

test("a sixteen-digit average rounds half up to the stored scale", () => {
  // PostgreSQL returns the weighted average as a long decimal; truncating it instead of
  // rounding it would make the cost disagree with the batch table by a hundredth of a cent.
  assert.equal(amount.scaledToQuantity(amount.toScaledHalfUp("10.0066666666666667", 4)), "10.0067");
  assert.equal(amount.scaledToQuantity(amount.toScaledHalfUp("10.0066666666666666", 4)), "10.0067");
  assert.equal(amount.scaledToQuantity(amount.toScaledHalfUp("10.0064999999999999", 4)), "10.0065");
  assert.equal(amount.scaledToQuantity(amount.toScaledHalfUp("10", 4)), "10.0000");
});

test("a long cost does not lose a digit in the intermediate product", () => {
  // 9_999_999_999.9999 × 123_456.7891 would overflow a double's exact integer range.
  const q = amount.toQuantityScaled("9999999999.9999");
  const u = amount.toUnitCostScaled("123456.7891");
  const total = amount.costMinor(q, u);
  // 9_999_999_999.9999 × 123_456.7891 = 1_234_567_890_999_987.65432109 → 1_234_567_890_999_987.65
  // (verified against Python's decimal module, not against the same code again)
  assert.equal(total.toString(), "123456789099998765");
});
