//! Compatibility shim over `patia_domain::Money`.
//!
//! Money is defined once, in `patia-domain`. This module exists because the posting core
//! historically took a currency-less `i64`, and changing every call site at once would have
//! made the workspace migration and the arithmetic change the same diff. The functions here
//! delegate: there is no second parser, no second formatter and no second rounding rule.

use patia_domain::{CurrencyCode, Money};

/// Parse a decimal string as USD minor units.
///
/// Kept for call sites that have no currency at hand. New code should use
/// `Money::parse(raw, currency)` and carry the currency, because that is what stops "100"
/// in one currency being added to "100" in another.
pub fn parse_minor(raw: &str) -> Option<i64> {
    let usd = CurrencyCode::parse("USD").ok()?;
    Money::parse(raw, usd).ok().map(|m| m.minor())
}

pub fn format_minor(minor: i64) -> String {
    let usd = CurrencyCode::parse("USD").unwrap_or_else(|_| unreachable!("USD is a declared currency"));
    Money::from_minor(minor, usd).to_string()
}
