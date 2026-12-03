//! Rounding is a policy, not an implementation detail.
//!
//! A ledger that rounds half-up in one place and truncates in another will disagree with
//! itself by cents, and cents are what people reconcile. The rule is named, applied in one
//! function, and can be recorded alongside a posting so a later reader knows which rule
//! produced the figure.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RoundingRule {
    /// 0.5 rounds away from zero. The default for tax and for money in this platform.
    #[default]
    HalfUp,
    /// 0.5 rounds to the even neighbour (banker's rounding), for allocations.
    HalfEven,
    /// Towards zero: used for quantities, never for money.
    Down,
}

/// Round `numerator / denominator` to an integer, using `rule`.
///
/// Integer-only: the division is done with i128 so the intermediate cannot overflow, and
/// no float ever appears. `denominator` must be positive.
pub fn round(numerator: i128, denominator: i128, rule: RoundingRule) -> i128 {
    debug_assert!(denominator > 0, "denominator must be positive");
    let quotient = numerator / denominator;
    let remainder = numerator % denominator;
    if remainder == 0 {
        return quotient;
    }
    let negative = numerator < 0;
    let magnitude = remainder.abs();
    let round_away = match rule {
        RoundingRule::Down => false,
        RoundingRule::HalfUp => magnitude * 2 >= denominator,
        RoundingRule::HalfEven => {
            let doubled = magnitude * 2;
            doubled > denominator || (doubled == denominator && quotient % 2 != 0)
        }
    };
    let step = if round_away { 1 } else { 0 };
    // Away from zero on both sides: a negative amount rounds to the same magnitude as its
    // absolute value, which is what "half up" means for money.
    if negative {
        quotient - step
    } else {
        quotient + step
    }
}

impl RoundingRule {
    /// Parse the name used in configuration and in an operation payload.
    ///
    /// An unknown name is refused: defaulting to half-up would mean a caller's typo silently
    /// chooses the rounding rule for the books.
    pub fn from(name: &str) -> Result<Self, String> {
        match name.trim().to_ascii_lowercase().replace(['-', ' '], "_").as_str() {
            "half_up" | "halfup" => Ok(RoundingRule::HalfUp),
            "half_even" | "halfeven" | "bankers" => Ok(RoundingRule::HalfEven),
            "down" | "truncate" => Ok(RoundingRule::Down),
            other => Err(format!(
                "{other:?} is not a rounding rule (known: half_up, half_even, down)"
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn half_up_rounds_away_from_zero() {
        assert_eq!(round(15, 10, RoundingRule::HalfUp), 2);
        assert_eq!(round(-15, 10, RoundingRule::HalfUp), -2);
        assert_eq!(round(14, 10, RoundingRule::HalfUp), 1);
    }

    #[test]
    fn half_even_goes_to_the_even_neighbour() {
        assert_eq!(round(25, 10, RoundingRule::HalfEven), 2);
        assert_eq!(round(35, 10, RoundingRule::HalfEven), 4);
    }

    #[test]
    fn down_truncates_towards_zero() {
        assert_eq!(round(19, 10, RoundingRule::Down), 1);
        assert_eq!(round(-19, 10, RoundingRule::Down), -1);
    }

    #[test]
    fn exact_division_is_never_altered() {
        assert_eq!(round(20, 10, RoundingRule::HalfUp), 2);
        assert_eq!(round(-20, 10, RoundingRule::Down), -2);
    }

}
