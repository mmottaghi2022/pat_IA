//! Idempotency keys: the difference between "retry" and "post twice".
//!
//! An HTTP client that times out does not know whether the posting happened, so it retries.
//! The ledger refuses a second event with the same `(source_ref, event_type)` (Debug_1 H10),
//! which covers the posting itself; this table covers the operations that are not a single
//! event — a whole workflow step, an external submission — where the key belongs to the
//! request rather than to a row.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct IdempotencyKey(String);

impl IdempotencyKey {
    pub fn new() -> Self {
        Self(Uuid::new_v4().to_string())
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        let trimmed = raw.trim();
        if trimmed.len() < 8 || trimmed.len() > 200 {
            return Err("an idempotency key is 8–200 characters".into());
        }
        Ok(Self(trimmed.to_string()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl Default for IdempotencyKey {
    fn default() -> Self {
        Self::new()
    }
}

impl std::fmt::Display for IdempotencyKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_a_trivially_short_key() {
        assert!(IdempotencyKey::parse("abc").is_err());
    }

    #[test]
    fn accepts_a_uuid() {
        assert!(IdempotencyKey::parse(&IdempotencyKey::new().to_string()).is_ok());
    }
}
