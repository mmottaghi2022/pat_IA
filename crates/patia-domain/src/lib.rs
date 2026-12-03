//! Canonical domain model — one definition per business concept.
//!
//! Every module imports these types. The point is not elegance: it is that two
//! representations of "money" or "tenant" is how a platform ends up with two answers to
//! the same question. If a concept is not here, it is local to one module and must not
//! appear in another.
//!
//! Nothing in this crate performs I/O, reads configuration or knows about a database.

pub mod currency;
pub mod ids;
pub mod jurisdiction;
pub mod money;
pub mod period;
pub mod quantity;
pub mod rounding;
pub mod tax;

pub use currency::CurrencyCode;
pub use ids::{DocumentId, EntryId, InvoiceId, OrganisationId, RequestId, TenantId, UserId};
pub use jurisdiction::{Basis, Jurisdiction, JurisdictionError, JurisdictionTag, Requirement, Resolution};
pub use money::{Money, MoneyError};
pub use period::AccountingPeriod;
pub use quantity::{weighted_average, Quantity, QuantityError, UnitCost};
pub use rounding::{round, RoundingRule};
pub use tax::TaxRate;
