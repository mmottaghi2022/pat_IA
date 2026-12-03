//! Money is an integer count of minor units. Never a float.
//!
//! The JavaScript side keeps money as decimal strings and does arithmetic in BigInt
//! minor units; this is the same model in i64. The parser is deliberately the same
//! shape: strip separators, keep the sign, refuse anything that is not a number, and
//! round the third decimal away rather than guessing.
//!
//! i64 (not BigInt) is a real limit: 9.22e16 minor units ≈ 92 trillion. A ledger entry
//! that large is not a number problem, it is an incident, so the type is fine — but it
//! is stated here rather than discovered later.

/// Parse a decimal string into minor units (2 dp), half-up on the third decimal.
pub fn parse_minor(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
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
            // A comma is a thousands separator, never a decimal one: a German document
            // printing "1.250,00" is ambiguous enough that guessing is worse than refusing,
            // and the corpus writes ISO amounts. A second decimal point is a typo, not a
            // number — "12.3.4" must not become 12.34.
            '.' => {
                if seen_dot {
                    return None;
                }
                seen_dot = true;
            }
            ',' | '\'' | '’' | ' ' | '_' => {
                if seen_dot {
                    return None;
                }
            }
            _ => return None,
        }
    }
    if int_part.is_empty() && frac_part.is_empty() {
        return None;
    }
    let int_value: i64 = if int_part.is_empty() {
        0
    } else {
        match int_part.parse() {
            Ok(v) => v,
            Err(_) => return None,
        }
    };
    let mut frac = frac_part.clone();
    frac.truncate(3);
    while frac.len() < 2 {
        frac.push('0');
    }
    let cents: i64 = match frac[..2].parse() {
        Ok(v) => v,
        Err(_) => return None,
    };
    // half-up on the third decimal
    let round_up = frac.len() == 3 && frac.as_bytes()[2] >= b'5';
    let mut minor = int_value.checked_mul(100)?.checked_add(cents)?;
    if round_up {
        minor = minor.checked_add(1)?;
    }
    Some(if negative { -minor } else { minor })
}

/// Render minor units as a decimal string with two places.
pub fn format_minor(minor: i64) -> String {
    let negative = minor < 0;
    let abs = minor.unsigned_abs();
    let s = format!("{}.{:02}", abs / 100, abs % 100);
    if negative {
        format!("-{s}")
    } else {
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_shapes_a_document_prints() {
        assert_eq!(parse_minor("1250.00"), Some(125000));
        assert_eq!(parse_minor("1,250.00"), Some(125000));
        assert_eq!(parse_minor(" 1'250.50 "), Some(125050));
        assert_eq!(parse_minor("-3.00"), Some(-300));
        assert_eq!(parse_minor("0.005"), Some(1)); // half-up
        assert_eq!(parse_minor("0.004"), Some(0));
        assert_eq!(parse_minor(""), None);
        assert_eq!(parse_minor("abc"), None);
        assert_eq!(parse_minor("12.3.4"), None);
    }

    #[test]
    fn rounds_trip() {
        assert_eq!(format_minor(125000), "1250.00");
        assert_eq!(format_minor(-300), "-3.00");
        assert_eq!(format_minor(7), "0.07");
    }
}
