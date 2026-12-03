//! HTTP surface of the posting service (Debug_1 D-CORE-1d, phase 3).
//!
//! Two modules: `http` (a small, defended HTTP/1.1 reader and writer) and `server` (four
//! routes, one bearer token, one connection pool). The binary in `main.rs` is a thin wrapper
//! so the routes can be tested without a socket or a supervisor.

pub mod http;
pub mod identity;
pub mod server;

pub use http::{bind, handle_connection, Response};
pub use identity::{resolve, verify, ContextError, ContextToken, ResolvedContext};
pub use server::{App, Pool};
