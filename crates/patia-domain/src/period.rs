//! Accounting periods. A posting belongs to exactly one, and the period is what a lock,
//! a VAT return and a statement all refer to.

use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct AccountingPeriod {
    pub year: i32,
    /// 1–12.
    pub month: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeriodError(pub String);

impl fmt::Display for PeriodError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl AccountingPeriod {
    pub fn new(year: i32, month: u8) -> Result<Self, PeriodError> {
        if !(1..=12).contains(&month) {
            return Err(PeriodError(format!("month {month} is not between 1 and 12")));
        }
        if !(1900..=9999).contains(&year) {
            return Err(PeriodError(format!("year {year} is out of range")));
        }
        Ok(Self { year, month })
    }

    /// `YYYY-MM`, the form the database and the API use.
    pub fn parse(raw: &str) -> Result<Self, PeriodError> {
        let (year, month) = raw
            .split_once('-')
            .ok_or_else(|| PeriodError(format!("{raw:?} is not YYYY-MM")))?;
        let year: i32 = year.parse().map_err(|_| PeriodError(format!("{raw:?} has no year")))?;
        let month: u8 = month.parse().map_err(|_| PeriodError(format!("{raw:?} has no month")))?;
        Self::new(year, month)
    }

    /// The period an ISO date falls in (`2026-02-29` is not a date; the caller's parser
    /// decides that, this only takes the first seven characters).
    pub fn from_iso_date(date: &str) -> Result<Self, PeriodError> {
        if date.len() < 7 {
            return Err(PeriodError(format!("{date:?} is not an ISO date")));
        }
        Self::parse(&date[..7])
    }

    pub fn next(&self) -> Self {
        if self.month == 12 {
            Self { year: self.year + 1, month: 1 }
        } else {
            Self { year: self.year, month: self.month + 1 }
        }
    }

    pub fn key(&self) -> String {
        format!("{:04}-{:02}", self.year, self.month)
    }
}

impl fmt::Display for AccountingPeriod {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.key())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_prints() {
        let p = AccountingPeriod::parse("2026-02").unwrap();
        assert_eq!((p.year, p.month), (2026, 2));
        assert_eq!(p.to_string(), "2026-02");
        assert_eq!(AccountingPeriod::from_iso_date("2026-02-28").unwrap().key(), "2026-02");
    }

    #[test]
    fn refuses_an_impossible_month() {
        assert!(AccountingPeriod::parse("2026-13").is_err());
        assert!(AccountingPeriod::parse("2026").is_err());
        assert!(AccountingPeriod::parse("nonsense").is_err());
    }

    #[test]
    fn rolls_over_the_year() {
        assert_eq!(AccountingPeriod::parse("2026-12").unwrap().next().key(), "2027-01");
    }
}
