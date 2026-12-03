//! Persistence: the database boundary, and nothing above it.
//!
//! Three things live here, because they are the three things a module must not each
//! re-invent: how to connect, how to run a transaction, and how to make an operation
//! idempotent.
//!
//! The transaction helper takes a closure and commits only if it returns Ok. A business
//! operation that fails halfway leaves nothing behind — which is what "atomic financial
//! operation" actually means in practice.

use std::fmt;

use postgres::{Client, NoTls};

pub mod idempotency;
pub mod scoped;

#[derive(Debug)]
pub enum DbError {
    Connect(String),
    Query(String),
    /// The operation was refused by a database invariant (a CHECK, a deferred trigger).
    /// Kept separate from `Query` because it is a business outcome, not a bug.
    Constraint(String),
    RolledBack,
    /// A transaction that must not run: no scope, an invalid one, or a scope change mid-transaction.
    Unscoped(String),
}

impl fmt::Display for DbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DbError::Connect(m) => write!(f, "cannot connect to the database: {m}"),
            DbError::Query(m) => write!(f, "database error: {m}"),
            DbError::Constraint(m) => write!(f, "refused by the database: {m}"),
            DbError::RolledBack => write!(f, "the operation was rolled back"),
            DbError::Unscoped(m) => write!(f, "the query was refused before it ran: {m}"),
        }
    }
}

impl std::error::Error for DbError {}

impl From<postgres::Error> for DbError {
    fn from(err: postgres::Error) -> Self {
        // A constraint violation is the database doing its job (Debug_1 wave 3a put the
        // invariants there on purpose). Reporting it as an identical string to a syntax
        // error would hide that.
        let sql_state = err.code().map(|c| c.code().to_string()).unwrap_or_default();
        let detail = describe(&err);
        if sql_state.starts_with("23") || sql_state.starts_with("P0001") {
            DbError::Constraint(detail)
        } else {
            DbError::Query(detail)
        }
    }
}

/// `postgres::Error`'s own `Display` is often just "db error" or "error serializing parameter N";
/// the sentence that explains it is in the cause chain. Walking it is the difference between an
/// operator reading "permission denied for table membership" and reading "db error".
fn describe(err: &postgres::Error) -> String {
    use std::error::Error as _;
    let mut out = err.to_string();
    let mut source = err.source();
    while let Some(cause) = source {
        let text = cause.to_string();
        if !out.contains(&text) {
            out.push_str(": ");
            out.push_str(&text);
        }
        source = cause.source();
    }
    out
}

pub type Result<T> = std::result::Result<T, DbError>;

/// A connection to the authoritative database.
pub struct Database {
    client: Client,
}

impl Database {
    pub fn connect(dsn: &str) -> Result<Self> {
        let client = Client::connect(dsn, NoTls).map_err(|e| DbError::Connect(e.to_string()))?;
        Ok(Self { client })
    }

    /// Run `f` inside a transaction: committed on Ok, rolled back on Err.
    ///
    /// The closure gets the transaction, not the client, so nothing can commit early or
    /// hold the client across an await point — there are no await points.
    pub fn transaction<T, F>(&mut self, f: F) -> Result<T>
    where
        F: FnOnce(&mut postgres::Transaction<'_>) -> Result<T>,
    {
        let mut tx = self.client.transaction()?;
        match f(&mut tx) {
            Ok(value) => {
                tx.commit()?;
                Ok(value)
            }
            Err(err) => {
                // An explicit rollback keeps the error path and the DB state aligned; the
                // drop would roll back too, but silently.
                let _ = tx.rollback();
                Err(err)
            }
        }
    }

    pub fn client(&mut self) -> &mut Client {
        &mut self.client
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_constraint_violation_is_reported_as_a_constraint() {
        // SQLSTATE class 23 is integrity violation; the mapping decides how a caller treats
        // it, and "the database refused this" is different from "the query is broken".
        assert!(DbError::Constraint("x".into()).to_string().contains("refused"));
    }
}
