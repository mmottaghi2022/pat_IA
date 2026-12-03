//! ISO 4217 currency codes, with the precision the code actually has.
//!
//! Assumed precision is an accounting bug waiting to happen: JPY has no minor unit, and
//! posting "100.50 JPY" is a data error, not a rounding question. The table is explicit
//! and small; anything not listed is refused rather than defaulted to 2.

use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct CurrencyCode([u8; 3]);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CurrencyError(pub String);

impl fmt::Display for CurrencyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

/// ISO 4217, precision only. This is not a rate table and deliberately not configurable:
/// a currency's minor unit is a property of the currency.
const PRECISION: &[(&str, u8)] = &[
    ("USD", 2), ("EUR", 2), ("GBP", 2), ("CHF", 2), ("CAD", 2), ("AUD", 2),
    ("MXN", 2), ("SEK", 2), ("NOK", 2), ("DKK", 2), ("PLN", 2), ("CZK", 2),
    ("BRL", 2), ("CNY", 2), ("INR", 2), ("TRY", 2),
    ("JPY", 0), ("KRW", 0),
];

impl CurrencyCode {
    pub fn parse(raw: &str) -> Result<Self, CurrencyError> {
        let upper = raw.trim().to_ascii_uppercase();
        if upper.len() != 3 || !upper.bytes().all(|b| b.is_ascii_uppercase()) {
            return Err(CurrencyError(format!("{raw:?} is not a three-letter currency code")));
        }
        if !PRECISION.iter().any(|(code, _)| *code == upper) {
            // Refusing an unknown code is the point: assuming 2 decimals for a currency we
            // do not know is exactly how a rounding error reaches the ledger.
            return Err(CurrencyError(format!("{upper} has no declared precision in this platform")));
        }
        let bytes = upper.as_bytes();
        Ok(Self([bytes[0], bytes[1], bytes[2]]))
    }

    pub fn as_str(&self) -> &str {
        std::str::from_utf8(&self.0).unwrap_or("???")
    }

    pub fn precision(&self) -> u8 {
        PRECISION
            .iter()
            .find(|(code, _)| *code == self.as_str())
            .map(|(_, p)| *p)
            .unwrap_or(2)
    }
}

impl fmt::Display for CurrencyCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.as_str())
    }
}

impl TryFrom<String> for CurrencyCode {
    type Error = CurrencyError;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        CurrencyCode::parse(&value)
    }
}

impl From<CurrencyCode> for String {
    fn from(value: CurrencyCode) -> String {
        value.as_str().to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_the_precision_it_claims() {
        assert_eq!(CurrencyCode::parse("usd").unwrap().precision(), 2);
        assert_eq!(CurrencyCode::parse("JPY").unwrap().precision(), 0);
    }

    #[test]
    fn refuses_a_currency_it_cannot_represent() {
        assert!(CurrencyCode::parse("XYZ").is_err(), "unknown precision must not default to 2");
        assert!(CurrencyCode::parse("US").is_err());
    }
}
