//! Money: an exact count of minor units. Never a float, never a string with a decimal point
//! once it is inside the system.
//!
//! The JavaScript core keeps money as decimal strings and computes in BigInt minor units;
//! this is the same model in i64 with the type system doing the remembering. The limits are
//! stated rather than discovered: i64 minor units ≈ 92 trillion units of currency, and any
//! operation that would leave that range returns `MoneyError::Overflow` instead of wrapping.

use serde::{Deserialize, Serialize};
use std::fmt;
use std::ops::{Add, Sub};

use crate::currency::CurrencyCode;
use crate::rounding::{round, RoundingRule};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MoneyError {
    NotANumber(String),
    TooPrecise(String),
    Negative(String),
    Overflow,
    CurrencyMismatch { left: String, right: String },
}

impl fmt::Display for MoneyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            MoneyError::NotANumber(v) => write!(f, "{v:?} is not a decimal amount"),
            MoneyError::TooPrecise(v) => write!(f, "{v:?} has more decimals than the currency carries"),
            MoneyError::Negative(v) => write!(f, "{v:?} is negative where a magnitude is required"),
            MoneyError::Overflow => write!(f, "amount exceeds the supported range"),
            MoneyError::CurrencyMismatch { left, right } => write!(f, "cannot combine {left} with {right}"),
        }
    }
}

impl std::error::Error for MoneyError {}

/// An amount in minor units, tagged with its currency.
///
/// The currency travels with the amount so that "100" can never be added to "100" in a
/// different currency — the mistake the JS core caught at the database, this one catches at
/// the function call.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Money {
    minor: i64,
    currency: CurrencyCode,
}

impl Money {
    pub fn zero(currency: CurrencyCode) -> Self {
        Self { minor: 0, currency }
    }

    pub fn from_minor(minor: i64, currency: CurrencyCode) -> Self {
        Self { minor, currency }
    }

    pub fn minor(&self) -> i64 {
        self.minor
    }

    pub fn currency(&self) -> CurrencyCode {
        self.currency
    }

    pub fn is_zero(&self) -> bool {
        self.minor == 0
    }

    pub fn is_negative(&self) -> bool {
        self.minor < 0
    }

    /// Absolute value, for the places where a leg amount is a magnitude and the side of the
    /// entry carries the direction (as in a stock adjustment).
    pub fn abs(&self) -> Self {
        Self { minor: self.minor.saturating_abs(), currency: self.currency }
    }

    /// Parse a decimal string against a currency's precision.
    ///
    /// Strict on purpose: a comma is a thousands separator, a second decimal point is an
    /// error, and more decimals than the currency carries is refused rather than silently
    /// rounded — a figure that arrives with too many decimals was produced by something that
    /// did not know the currency.
    pub fn parse(raw: &str, currency: CurrencyCode) -> Result<Self, MoneyError> {
        let s = raw.trim();
        if s.is_empty() {
            return Err(MoneyError::NotANumber(raw.to_string()));
        }
        let negative = s.starts_with('-');
        let body = s.trim_start_matches(['-', '+']);

        let mut int_part = String::new();
        let mut frac_part = String::new();
        let mut seen_dot = false;
        for ch in body.chars() {
            match ch {
                '0'..='9' => {
                    if seen_dot {
                        frac_part.push(ch)
                    } else {
                        int_part.push(ch)
                    }
                }
                '.' => {
                    if seen_dot {
                        return Err(MoneyError::NotANumber(raw.to_string()));
                    }
                    seen_dot = true;
                }
                ',' | '\'' | '’' | ' ' | '_' => {
                    if seen_dot {
                        return Err(MoneyError::NotANumber(raw.to_string()));
                    }
                }
                _ => return Err(MoneyError::NotANumber(raw.to_string())),
            }
        }
        if int_part.is_empty() && frac_part.is_empty() {
            return Err(MoneyError::NotANumber(raw.to_string()));
        }
        let precision = currency.precision() as usize;
        if frac_part.len() > precision {
            return Err(MoneyError::TooPrecise(raw.to_string()));
        }
        let int_value: i64 = if int_part.is_empty() {
            0
        } else {
            int_part.parse().map_err(|_| MoneyError::Overflow)?
        };
        let scale = 10i64.pow(precision as u32);
        let mut frac_value: i64 = if frac_part.is_empty() {
            0
        } else {
            format!("{frac_part:0<width$}", width = precision)
                .parse()
                .map_err(|_| MoneyError::Overflow)?
        };
        if precision == 0 {
            frac_value = 0;
        }
        let minor = int_value
            .checked_mul(scale)
            .and_then(|v| v.checked_add(frac_value))
            .ok_or(MoneyError::Overflow)?;
        Ok(Self { minor: if negative { -minor } else { minor }, currency })
    }

    /// Multiply by a rate expressed in millionths (i.e. 1.0850 → 1_085_000).
    ///
    /// This is how a tax rate, an exchange rate or an overhead rate is applied: integer
    /// arithmetic with an explicit rounding rule and no float anywhere in the path.
    pub fn mul_micros(&self, rate_micros: i64, rule: RoundingRule) -> Result<Self, MoneyError> {
        let product = (self.minor as i128) * (rate_micros as i128);
        let minor = round(product, 1_000_000, rule);
        let minor = i64::try_from(minor).map_err(|_| MoneyError::Overflow)?;
        Ok(Self { minor, currency: self.currency })
    }

    /// Split this amount into `parts` allocations that sum exactly to it (largest remainder).
    ///
    /// Proration that does not add up is how a cent disappears; the last part absorbs the
    /// remainder so the sum always holds.
    pub fn allocate(&self, weights: &[i64]) -> Vec<Self> {
        let total_weight: i64 = weights.iter().sum();
        if weights.is_empty() || total_weight <= 0 {
            return Vec::new();
        }
        let mut out = Vec::with_capacity(weights.len());
        let mut assigned = 0i64;
        for (index, weight) in weights.iter().enumerate() {
            let amount = if index == weights.len() - 1 {
                self.minor - assigned
            } else {
                round((self.minor as i128) * (*weight as i128), total_weight as i128, RoundingRule::HalfUp) as i64
            };
            assigned += amount;
            out.push(Self { minor: amount, currency: self.currency });
        }
        out
    }

    fn same_currency(&self, other: &Self) -> Result<(), MoneyError> {
        if self.currency != other.currency {
            return Err(MoneyError::CurrencyMismatch {
                left: self.currency.to_string(),
                right: other.currency.to_string(),
            });
        }
        Ok(())
    }

    pub fn checked_add(&self, other: &Self) -> Result<Self, MoneyError> {
        self.same_currency(other)?;
        let minor = self.minor.checked_add(other.minor).ok_or(MoneyError::Overflow)?;
        Ok(Self { minor, currency: self.currency })
    }

    pub fn checked_sub(&self, other: &Self) -> Result<Self, MoneyError> {
        self.same_currency(other)?;
        let minor = self.minor.checked_sub(other.minor).ok_or(MoneyError::Overflow)?;
        Ok(Self { minor, currency: self.currency })
    }
}

impl Add for Money {
    type Output = Money;
    /// Adding two different currencies is a panic, not a Result: it is a programming error,
    /// and the JS core learned this the hard way when a currency-less posting defaulted to
    /// USD (Debug_1 H7).
    fn add(self, rhs: Self) -> Money {
        self.checked_add(&rhs).expect("adding different currencies")
    }
}

impl Sub for Money {
    type Output = Money;
    fn sub(self, rhs: Self) -> Money {
        self.checked_sub(&rhs).expect("subtracting different currencies")
    }
}

impl fmt::Display for Money {
    /// Always the currency's own precision: JPY prints "1200", USD prints "1250.00".
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let precision = self.currency.precision();
        let negative = self.minor < 0;
        let abs = self.minor.unsigned_abs();
        if precision == 0 {
            write!(f, "{}{}", if negative { "-" } else { "" }, abs)
        } else {
            let scale = 10u64.pow(precision as u32);
            write!(f, "{}{}.{:0width$}", if negative { "-" } else { "" }, abs / scale, abs % scale, width = precision as usize)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn usd() -> CurrencyCode {
        CurrencyCode::parse("USD").unwrap()
    }
    fn jpy() -> CurrencyCode {
        CurrencyCode::parse("JPY").unwrap()
    }

    #[test]
    fn parses_without_a_float_in_sight() {
        assert_eq!(Money::parse("1250.00", usd()).unwrap().minor(), 125000);
        assert_eq!(Money::parse("1,250.75", usd()).unwrap().minor(), 125075);
        assert_eq!(Money::parse("-3.00", usd()).unwrap().minor(), -300);
        assert_eq!(Money::parse("1200", jpy()).unwrap().minor(), 1200);
    }

    #[test]
    fn refuses_precision_the_currency_does_not_have() {
        assert!(Money::parse("100.5", jpy()).is_err(), "JPY has no minor unit");
        assert!(Money::parse("1.234", usd()).is_err(), "USD carries two decimals");
        assert!(Money::parse("12.3.4", usd()).is_err(), "a second decimal point is a typo");
    }

    #[test]
    fn prints_with_the_currency_precision() {
        assert_eq!(Money::parse("1250.5", usd()).unwrap().to_string(), "1250.50");
        assert_eq!(Money::parse("1200", jpy()).unwrap().to_string(), "1200");
        assert_eq!(Money::parse("-3", usd()).unwrap().to_string(), "-3.00");
    }

    #[test]
    fn refuses_to_add_different_currencies() {
        // EUR, not JPY: JPY has no minor unit, so "10.00" would be refused for precision
        // before the currency check was ever reached — a different (also correct) refusal.
        let eur = CurrencyCode::parse("EUR").unwrap();
        let err = Money::parse("10.00", usd()).unwrap().checked_add(&Money::parse("10.00", eur).unwrap()).unwrap_err();
        assert!(matches!(err, MoneyError::CurrencyMismatch { .. }));
    }

    #[test]
    fn applies_a_rate_exactly() {
        // 19% VAT on 1,000.00 = 190.00
        let base = Money::parse("1000.00", usd()).unwrap();
        let tax = base.mul_micros(190_000, RoundingRule::HalfUp).unwrap();
        assert_eq!(tax.to_string(), "190.00");
        // an FX rate of 1.0850 on 100.00 = 108.50
        assert_eq!(Money::parse("100.00", usd()).unwrap().mul_micros(1_085_000, RoundingRule::HalfUp).unwrap().to_string(), "108.50");
    }

    #[test]
    fn allocation_sums_exactly() {
        let total = Money::parse("100.00", usd()).unwrap();
        let parts = total.allocate(&[1, 1, 1]);
        let sum: i64 = parts.iter().map(|p| p.minor()).sum();
        assert_eq!(sum, total.minor(), "proration must not lose a cent");
        assert_eq!(parts.iter().map(|p| p.to_string()).collect::<Vec<_>>(), vec!["33.33", "33.33", "33.34"]);
    }

    #[test]
    fn overflow_is_an_error_not_a_wrap() {
        let big = Money::from_minor(i64::MAX, usd());
        assert!(big.checked_add(&Money::from_minor(1, usd())).is_err());
    }
}
