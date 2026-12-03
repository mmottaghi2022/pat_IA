//! Quantities: exact decimals with four places, matching `NUMERIC(18,4)`.
//!
//! This type exists because the JavaScript core does this:
//!
//! ```js
//! const avgCost = Number(avgRes.rows[0].avg_cost);      // numeric → float
//! totalCost = op.quantity * avgCost;                    // float × float
//! totalCost += take * Number(b.unit_cost);              // and again, per batch
//! ```
//!
//! PostgreSQL computed the average exactly, and then it was converted to a binary float and
//! multiplied — so a FIFO cost could be wrong in the seventh decimal, and the error depended
//! on how many batches were consumed. Nothing in the ledger could detect it, because the
//! result looked like a plausible number. That is the same failure family as H12 and K6.
//!
//! The Rust core reads `numeric` values as **text** and parses them here, so no float exists
//! anywhere on the path. Quantity is a scaled integer (`value × 10^4`), cost is `Money`
//! (minor units), and the product is computed in `i128` and rounded by an explicit rule.

use std::fmt;

use serde::{Deserialize, Serialize};

use crate::currency::CurrencyCode;
use crate::money::Money;
use crate::rounding::RoundingRule;

/// Four decimal places, because the schema is `NUMERIC(18,4)` and a quantity that cannot be
/// stored must not be computable.
pub const SCALE: i64 = 10_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Quantity(i64);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QuantityError {
    NotANumber(String),
    TooPrecise(String),
    Negative(String),
    Overflow,
}

impl fmt::Display for QuantityError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            QuantityError::NotANumber(s) => write!(f, "{s:?} is not a quantity"),
            QuantityError::TooPrecise(s) => {
                write!(f, "{s:?} has more than four decimal places; the column is NUMERIC(18,4)")
            }
            QuantityError::Negative(s) => write!(f, "{s:?} is negative and quantity is a magnitude"),
            QuantityError::Overflow => write!(f, "quantity is out of range"),
        }
    }
}

impl std::error::Error for QuantityError {}

/// A cost per unit, at the same four decimal places the batch table stores.
///
/// Not `Money`: `core.batches.unit_cost` is `NUMERIC(18,4)`, and a 12.3456 unit cost would
/// become 12.35 the moment it were forced into two minor digits — after which every FIFO
/// total computed from it disagrees with the batch it came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct UnitCost(i64);

impl UnitCost {
    pub fn zero() -> Self {
        UnitCost(0)
    }

    pub fn from_scaled(scaled: i64) -> Self {
        UnitCost(scaled)
    }

    pub fn scaled(&self) -> i64 {
        self.0
    }

    /// Parse a stored unit cost exactly, four decimal places, same rules as `Quantity`.
    pub fn parse(raw: &str) -> Result<Self, QuantityError> {
        Quantity::parse(raw).map(|q| UnitCost(q.scaled()))
    }

    pub fn from_money(money: &Money) -> Self {
        UnitCost(money.minor() * 100)
    }

    pub fn to_sql(&self) -> String {
        Quantity::from_scaled(self.0).to_sql()
    }

    /// The unit cost in the currency's minor unit, rounded by a named rule.
    pub fn to_money(&self, currency: CurrencyCode, rule: RoundingRule) -> Money {
        let rounded = crate::rounding::round(self.0 as i128, 100, rule);
        Money::from_minor(rounded as i64, currency)
    }
}

impl fmt::Display for UnitCost {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", Quantity::from_scaled(self.0))
    }
}

impl Quantity {
    pub fn zero() -> Self {
        Quantity(0)
    }

    pub fn from_scaled(scaled: i64) -> Self {
        Quantity(scaled)
    }

    /// The integer part, as minor-multiple: `3.5` → 3 is 30_000 scaled.
    pub fn scaled(&self) -> i64 {
        self.0
    }

    /// Parse a decimal string exactly. Separators (`,` `_` and spaces) are refused here on
    /// purpose: a quantity in a stock movement comes from a database column or a validated
    /// document field, and a thousands separator means the caller passed the wrong value.
    pub fn parse(raw: &str) -> Result<Self, QuantityError> {
        let text = raw.trim();
        if text.is_empty() {
            return Err(QuantityError::NotANumber(raw.to_string()));
        }
        let negative = text.starts_with('-');
        let body = text.trim_start_matches(['-', '+']);
        let mut parts = body.split('.');
        let whole = parts.next().unwrap_or("");
        let fraction = parts.next().unwrap_or("");
        if parts.next().is_some() {
            return Err(QuantityError::NotANumber(raw.to_string()));
        }
        if !whole.chars().all(|c| c.is_ascii_digit()) || !fraction.chars().all(|c| c.is_ascii_digit()) {
            return Err(QuantityError::NotANumber(raw.to_string()));
        }
        if fraction.len() > 4 {
            return Err(QuantityError::TooPrecise(raw.to_string()));
        }
        if negative {
            return Err(QuantityError::Negative(raw.to_string()));
        }
        let whole: i64 = if whole.is_empty() { 0 } else { whole.parse().map_err(|_| QuantityError::Overflow)? };
        let mut frac: i64 = if fraction.is_empty() { 0 } else { fraction.parse().map_err(|_| QuantityError::Overflow)? };
        // "3.5" is 3 units and 5000/10000, not 5/10000.
        for _ in fraction.len()..4 {
            frac *= 10;
        }
        let scaled = whole.checked_mul(SCALE).and_then(|v| v.checked_add(frac)).ok_or(QuantityError::Overflow)?;
        Ok(Quantity(scaled))
    }

    /// The exact text a `NUMERIC` column should receive.
    pub fn to_sql(&self) -> String {
        format!("{}.{:04}", self.0 / SCALE, (self.0 % SCALE).abs())
    }

    pub fn is_zero(&self) -> bool {
        self.0 == 0
    }

    pub fn is_positive(&self) -> bool {
        self.0 > 0
    }

    pub fn checked_add(&self, other: &Quantity) -> Option<Quantity> {
        self.0.checked_add(other.0).map(Quantity)
    }

    /// `self - other`, saturating at zero. Consumption arithmetic asks "is there anything
    /// left to take?" and a negative remainder is a bug, not a state.
    pub fn saturating_sub(&self, other: &Quantity) -> Quantity {
        Quantity((self.0 - other.0).max(0))
    }

    pub fn min(&self, other: &Quantity) -> Quantity {
        Quantity(self.0.min(other.0))
    }

    /// Multiply a quantity by a unit cost, exactly, and round to the currency's minor unit.
    ///
    /// `scaled × minor / 10^4`, computed in `i128` so an 18-digit quantity against a 15-digit
    /// cost cannot overflow before the division. Rounded by the platform's declared rule, not
    /// by truncation: three units at 12.3456 is 37.0368, and the cents must come from a rule
    /// somebody can name.
    pub fn total_cost(&self, unit_cost: &UnitCost, currency: CurrencyCode, rule: RoundingRule) -> Result<Money, QuantityError> {
        // scaled(1e4) × unit cost scaled(1e4) = minor × 1e8; one division by 1e8 would lose
        // the hundredth of a cent that the unit cost carries. Divide by 1e6 first so the
        // result is minor units with the unit cost's extra precision already applied.
        let numerator = (self.0 as i128) * (unit_cost.scaled() as i128);
        let rounded = crate::rounding::round(numerator, 1_000_000, rule);
        let minor = i64::try_from(rounded).map_err(|_| QuantityError::Overflow)?;
        Ok(Money::from_minor(minor, currency))
    }

    /// The unit cost implied by a total, rounded to the currency's minor unit.
    pub fn unit_cost(&self, total: &Money, rule: RoundingRule) -> Result<Money, QuantityError> {
        if self.0 == 0 {
            return Err(QuantityError::NotANumber("a unit cost cannot be derived from zero units".into()));
        }
        let numerator = (total.minor() as i128) * (SCALE as i128);
        let rounded = crate::rounding::round(numerator, self.0 as i128, rule);
        let minor = i64::try_from(rounded).map_err(|_| QuantityError::Overflow)?;
        Ok(Money::from_minor(minor, total.currency()))
    }
}

impl fmt::Display for Quantity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let whole = self.0 / SCALE;
        let frac = (self.0 % SCALE).abs();
        if frac == 0 {
            write!(f, "{whole}")
        } else {
            let text = format!("{frac:04}");
            write!(f, "{whole}.{}", text.trim_end_matches('0'))
        }
    }
}

/// Weighted average unit cost from (quantity, unit cost) pairs, exactly.
///
/// `Σ(qty × cost) / Σqty`, computed on scaled integers and rounded once at the end. The
/// JavaScript core asks PostgreSQL for this expression and then converts the answer to a
/// float; here the division happens with an explicit rule.
pub fn weighted_average(pairs: &[(Quantity, UnitCost)], rule: RoundingRule) -> UnitCost {
    let mut total: i128 = 0;
    let mut quantity: i128 = 0;
    for (q, cost) in pairs {
        total += (q.scaled() as i128) * (cost.scaled() as i128);
        quantity += q.scaled() as i128;
    }
    if quantity == 0 {
        return UnitCost::zero();
    }
    // Both sides are scaled by 1e4, so the quotient is already a 1e4-scaled unit cost.
    let rounded = crate::rounding::round(total, quantity, rule);
    UnitCost(rounded as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn usd() -> CurrencyCode {
        CurrencyCode::parse("USD").unwrap()
    }

    #[test]
    fn parses_exactly_and_prints_back() {
        for (text, scaled, printed, sql) in [
            ("3", 30_000, "3", "3.0000"),
            ("3.5", 35_000, "3.5", "3.5000"),
            ("0.0001", 1, "0.0001", "0.0001"),
            ("12.3456", 123_456, "12.3456", "12.3456"),
            ("0", 0, "0", "0.0000"),
        ] {
            let q = Quantity::parse(text).unwrap();
            assert_eq!(q.scaled(), scaled, "{text}");
            assert_eq!(q.to_string(), printed, "{text}");
            // to_sql is fixed-width because it is pasted into a comparison or sent to a
            // NUMERIC column; the display form is for humans and drops trailing zeros.
            assert_eq!(q.to_sql(), sql, "{text}");
        }
    }

    #[test]
    fn refuses_five_decimal_places_instead_of_rounding_them_away() {
        // 0.00001 cannot be stored in NUMERIC(18,4); silently rounding it would make the
        // computed cost disagree with the stored quantity.
        let err = Quantity::parse("0.00001").unwrap_err();
        assert!(matches!(err, QuantityError::TooPrecise(_)), "{err}");
    }

    #[test]
    fn refuses_a_negative_quantity() {
        assert!(matches!(Quantity::parse("-1").unwrap_err(), QuantityError::Negative(_)));
    }

    #[test]
    fn a_thousands_separator_is_not_a_quantity() {
        assert!(Quantity::parse("1,000").is_err(), "the caller passed the wrong value");
        assert!(Quantity::parse("1.2.3").is_err());
        assert!(Quantity::parse("").is_err());
    }

    #[test]
    fn total_cost_is_exact_and_rounded_by_a_named_rule() {
        let q = Quantity::parse("3").unwrap();
        let unit = UnitCost::parse("12.3456").unwrap();
        // 3 × 12.3456 = 37.0368 → 37.04 half-up, 37.03 truncating
        assert_eq!(q.total_cost(&unit, usd(), RoundingRule::HalfUp).unwrap().to_string(), "37.04");
        assert_eq!(q.total_cost(&unit, usd(), RoundingRule::Down).unwrap().to_string(), "37.03");
    }

    #[test]
    fn a_unit_cost_keeps_its_four_decimals() {
        // The batch table stores this value; a Money-shaped round trip would store 12.35 and
        // every FIFO total would drift from the batch it came from.
        let unit = UnitCost::parse("12.3456").unwrap();
        assert_eq!(unit.to_sql(), "12.3456");
        assert_eq!(unit.to_money(usd(), RoundingRule::HalfUp).to_string(), "12.35");
        assert_eq!(unit.to_money(usd(), RoundingRule::Down).to_string(), "12.34");
        assert_eq!(UnitCost::from_money(&Money::parse("7.50", usd()).unwrap()).to_sql(), "7.5000");
    }

    #[test]
    fn a_fractional_quantity_multiplies_without_a_float() {
        // 0.3333 × 3.00 = 0.9999 → 1.00 at half-up, 0.99 when truncating
        let q = Quantity::parse("0.3333").unwrap();
        let unit = UnitCost::parse("3.00").unwrap();
        assert_eq!(q.total_cost(&unit, usd(), RoundingRule::HalfUp).unwrap().to_string(), "1.00");
        assert_eq!(q.total_cost(&unit, usd(), RoundingRule::Down).unwrap().to_string(), "0.99");
    }

    #[test]
    fn weighted_average_matches_a_hand_computation() {
        // 10 @ 2.00 and 10 @ 3.00 → 2.50 exactly
        let pairs = [
            (Quantity::parse("10").unwrap(), UnitCost::parse("2.00").unwrap()),
            (Quantity::parse("10").unwrap(), UnitCost::parse("3.00").unwrap()),
        ];
        assert_eq!(weighted_average(&pairs, RoundingRule::HalfUp).to_string(), "2.5");

        // 1 @ 10.00 and 2 @ 10.01 → (10.00 + 20.02)/3 = 10.006666… → 10.0067 half-up
        let pairs = [
            (Quantity::parse("1").unwrap(), UnitCost::parse("10.00").unwrap()),
            (Quantity::parse("2").unwrap(), UnitCost::parse("10.01").unwrap()),
        ];
        assert_eq!(weighted_average(&pairs, RoundingRule::HalfUp).to_string(), "10.0067");
        assert_eq!(weighted_average(&pairs, RoundingRule::Down).to_string(), "10.0066");
    }

    #[test]
    fn saturating_subtraction_never_goes_negative() {
        let a = Quantity::parse("1").unwrap();
        let b = Quantity::parse("2").unwrap();
        assert!(a.saturating_sub(&b).is_zero());
    }
}
