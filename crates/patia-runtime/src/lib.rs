//! Platform runtime: one place that knows the configuration, the identity and the
//! permissions of an operation.
//!
//! A business module receives a `PlatformRuntime` handle and an `ExecutionContext`. It does
//! not read environment variables, does not open its own database connection, and does not
//! decide who may do what. Those are the three things that, scattered, produce a system
//! where two modules disagree about the tenant or the rounding rule.

pub mod config;
pub mod context;
pub mod permissions;
pub mod policy;
pub mod runtime;

pub use config::{ConfigError, ConfigSnapshot, PlatformConfig};
pub use context::ExecutionContext;
pub use permissions::{Permission, PermissionSet};
pub use policy::{Action, AccessRequest, AccessScope, PolicyError};
pub use runtime::{PlatformRuntime, RuntimeError};
