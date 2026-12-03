//! Identifiers are newtypes, not strings.
//!
//! `TenantId` and `UserId` are both UUIDs, and a function that takes `&str` accepts
//! either. The newtype costs one line and makes that class of mix-up a compile error.
//! They serialise as plain UUID strings, so the wire format stays obvious.

use serde::{Deserialize, Serialize};
use std::fmt;
use uuid::Uuid;

macro_rules! identifier {
    ($name:ident, $what:literal) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name(pub Uuid);

        impl $name {
            pub fn new() -> Self {
                Self(Uuid::new_v4())
            }
            pub fn parse(raw: &str) -> Result<Self, uuid::Error> {
                Ok(Self(Uuid::parse_str(raw)?))
            }
            pub fn as_uuid(&self) -> Uuid {
                self.0
            }
        }

        impl Default for $name {
            fn default() -> Self {
                Self::new()
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "{}", self.0)
            }
        }

        impl std::str::FromStr for $name {
            type Err = uuid::Error;
            fn from_str(s: &str) -> Result<Self, Self::Err> {
                Self::parse(s)
            }
        }

        impl From<$name> for Uuid {
            fn from(value: $name) -> Uuid {
                value.0
            }
        }

        impl $name {
            pub const KIND: &'static str = $what;
        }
    };
}

identifier!(TenantId, "tenant");
identifier!(OrganisationId, "organisation");
identifier!(UserId, "user");
identifier!(RequestId, "request");
identifier!(DocumentId, "document");
identifier!(InvoiceId, "invoice");
identifier!(EntryId, "accounting entry");

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_through_text() {
        let tenant = TenantId::new();
        assert_eq!(TenantId::parse(&tenant.to_string()).unwrap(), tenant);
    }

    #[test]
    fn refuses_a_non_uuid() {
        assert!(TenantId::parse("acme").is_err());
    }

    #[test]
    fn serialises_as_a_plain_uuid_string() {
        let id = TenantId::new();
        let json = serde_json::to_string(&id).unwrap();
        assert_eq!(json, format!("\"{id}\""), "the wire format is the uuid, not a wrapper object");
    }
}
