//! Tax rates as basis points, applied with an explicit rounding rule.
//!
//! A rate is not a float. 19% is 1900 basis points; 5.5% is 550. Applying it to money is
//! integer arithmetic with a named rounding rule, because the alternative — 0.19 in binary
//! floating point — is exactly the class of error this platform exists to refuse.

use serde::{Deserialize, Serialize};

use crate::money::{Money, MoneyError};
use crate::rounding::{round, RoundingRule};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct TaxRate {
    /// Percent × 100: 19.00% → 1900, 5.50% → 550, 0.00% → 0.
    basis_points: i32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaxRateError(pub String);

impl std::fmt::Display for TaxRateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl TaxRate {
    pub fn from_basis_points(basis_points: i32) -> Result<Self, TaxRateError> {
        if !(0..=100_000).contains(&basis_points) {
            return Err(TaxRateError(format!("{basis_points} basis points is not a tax rate between 0% and 1000%")));
        }
        Ok(Self { basis_points })
    }

    /// Parse a percentage as printed on a document: "19", "19.00", "5.5".
    pub fn parse_percent(raw: &str) -> Result<Self, TaxRateError> {
        let trimmed = raw.trim().trim_end_matches('%').trim();
        let (int_part, frac_part) = trimmed.split_once('.').unwrap_or((trimmed, ""));
        let int: i32 = int_part.parse().map_err(|_| TaxRateError(format!("{raw:?} is not a percentage")))?;
        let mut frac = frac_part.to_string();
        frac.truncate(2);
        while frac.len() < 2 {
            frac.push('0');
        }
        let cents: i32 = frac.parse().map_err(|_| TaxRateError(format!("{raw:?} is not a percentage")))?;
        Self::from_basis_points(int.checked_mul(100).and_then(|v| v.checked_add(cents)).ok_or_else(|| TaxRateError("rate too large".into()))?)
    }

    pub fn basis_points(&self) -> i32 {
        self.basis_points
    }

    pub fn is_zero(&self) -> bool {
        self.basis_points == 0
    }

    /// Tax on a taxable base, at this rate.
    pub fn tax_on(&self, base: &Money, rule: RoundingRule) -> Result<Money, MoneyError> {
        // basis_points (percent × 100) → the divisor is 10_000 for the percentage.
        let product = (base.minor() as i128) * (self.basis_points as i128);
        let minor = i64::try_from(round(product, 10_000, rule)).map_err(|_| MoneyError::Overflow)?;
        Ok(Money::from_minor(minor, base.currency()))
    }

    /// Split a tax-INCLUSIVE amount into (net, tax). The two always add back to the input,
    /// because tax is computed from the net and the net is the remainder.
    pub fn split_inclusive(&self, gross: &Money, rule: RoundingRule) -> Result<(Money, Money), MoneyError> {
        let divisor = 10_000i128 + self.basis_points as i128;
        let net_minor = i64::try_from(round((gross.minor() as i128) * 10_000, divisor, rule)).map_err(|_| MoneyError::Overflow)?;
        let net = Money::from_minor(net_minor, gross.currency());
        let tax = gross.checked_sub(&net)?;
        Ok((net, tax))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::currency::CurrencyCode;

    fn usd() -> CurrencyCode {
        CurrencyCode::parse("USD").unwrap()
    }

    #[test]
    fn parses_the_rates_documents_print() {
        assert_eq!(TaxRate::parse_percent("19").unwrap().basis_points(), 1900);
        assert_eq!(TaxRate::parse_percent("19.00%").unwrap().basis_points(), 1900);
        assert_eq!(TaxRate::parse_percent("5.5").unwrap().basis_points(), 550);
        assert_eq!(TaxRate::parse_percent("0").unwrap().basis_points(), 0);
        assert!(TaxRate::parse_percent("abc").is_err());
    }

    #[test]
    fn computes_tax_on_a_net_base() {
        let base = Money::parse("1000.00", usd()).unwrap();
        let tax = TaxRate::parse_percent("19").unwrap().tax_on(&base, RoundingRule::HalfUp).unwrap();
        assert_eq!(tax.to_string(), "190.00");
    }

    #[test]
    fn splitting_an_inclusive_amount_preserves_the_total() {
        let gross = Money::parse("119.00", usd()).unwrap();
        let (net, tax) = TaxRate::parse_percent("19").unwrap().split_inclusive(&gross, RoundingRule::HalfUp).unwrap();
        assert_eq!(net.to_string(), "100.00");
        assert_eq!(tax.to_string(), "19.00");
        assert_eq!(net.checked_add(&tax).unwrap(), gross, "net + tax must return the gross exactly");
    }

    #[test]
    fn zero_rate_is_not_a_special_case() {
        let (net, tax) = TaxRate::parse_percent("0").unwrap().split_inclusive(&Money::parse("50.00", usd()).unwrap(), RoundingRule::HalfUp).unwrap();
        assert_eq!(net.to_string(), "50.00");
        assert_eq!(tax.to_string(), "0.00");
    }
}
