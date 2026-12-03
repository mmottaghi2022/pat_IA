//! `ScopedTransaction` — the only way this platform should touch tenant-scoped data.
//!
//! The audit's finding was blunt: the platform's row-level security is decoration, because the
//! application connects as a superuser and the policies are `ENABLE`d without `FORCE`. Two things fix
//! that, and they only work together:
//!
//!   1. a `NOSUPERUSER NOBYPASSRLS` role for the application (`scripts/provision-app-role.sh`);
//!   2. a transaction that **declares its tenant before it reads anything**, with `SET LOCAL` so the
//!      declaration dies at `COMMIT` and a pooled connection cannot carry one tenant into the next
//!      request.
//!
//! Three rules this type enforces, because each is a way the setting leaks or lies:
//!
//!   * **The scope is required.** No `Option<TenantId>`, no default. A caller without a tenant cannot
//!     open one — the alternative is a query that silently reads zero rows and looks like "not found".
//!   * **One transaction, one tenant.** Changing the scope inside a transaction is refused rather than
//!     attempted: `SET LOCAL` would move every subsequent statement, which is how an aggregation ends
//!     up spanning two tenants.
//!   * **The scope comes from the server.** `TenantId`/`OrganisationId` are typed ids produced by the
//!     session or the runtime's `ExecutionContext`; a string from a request body cannot become one
//!     without going through `TenantId::parse`, and the call sites do not do that with request data.
//!
//! What this type cannot do is prove that the caller's tenant is the *right* tenant for that user.
//! That is `patia_runtime::policy`'s job (and the session's); this type only guarantees that whatever
//! scope the policy produced is the scope the database sees, transactionally.

use patia_domain::{OrganisationId, TenantId};
use postgres::Transaction;

use crate::{Database, DbError, Result};

/// The tenant (and optionally the organisation) a transaction acts for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Scope {
    tenant: TenantId,
    organisation: Option<OrganisationId>,
}

impl Scope {
    /// A tenant-wide scope. Reading across all of a tenant's organisations is a legitimate scope —
    /// and, per the audit, one a user is not automatically entitled to. That entitlement is decided by
    /// the policy layer before a `Scope` is built.
    pub fn tenant(tenant: TenantId) -> Self {
        Scope { tenant, organisation: None }
    }

    pub fn organisation(tenant: TenantId, organisation: OrganisationId) -> Self {
        Scope { tenant, organisation: Some(organisation) }
    }

    pub fn tenant_id(&self) -> TenantId {
        self.tenant
    }

    pub fn organisation_id(&self) -> Option<OrganisationId> {
        self.organisation
    }
}

impl std::fmt::Display for Scope {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.organisation {
            Some(org) => write!(f, "{}/{}", self.tenant, org),
            None => write!(f, "{}/<tenant-wide>", self.tenant),
        }
    }
}

/// A transaction that has declared its tenant.
///
/// It derefs to `postgres::Transaction`, so an existing query does not change shape — but it can only
/// be obtained from `Database::scoped`, which is what makes "did this query set a tenant?" a property
/// of the type rather than a review question.
pub struct ScopedTransaction<'a> {
    tx: Transaction<'a>,
    scope: Scope,
}

impl<'a> ScopedTransaction<'a> {
    pub fn scope(&self) -> &Scope {
        &self.scope
    }

    /// Refuse a scope change mid-transaction. Callers that need another tenant need another
    /// transaction — which is also what keeps `SET LOCAL` honest under pooling.
    pub fn assert_scope(&self, other: &Scope) -> Result<()> {
        if &self.scope != other {
            return Err(DbError::Unscoped(format!(
                "transaction is scoped to {} but the caller asked for {}: one transaction, one tenant",
                self.scope, other
            )));
        }
        Ok(())
    }

    pub fn commit(self) -> Result<()> {
        self.tx.commit().map_err(|e| DbError::Query(e.to_string()))
    }

    pub fn rollback(self) -> Result<()> {
        self.tx.rollback().map_err(|e| DbError::Query(e.to_string()))
    }
}

impl<'a> std::ops::Deref for ScopedTransaction<'a> {
    type Target = Transaction<'a>;
    fn deref(&self) -> &Self::Target {
        &self.tx
    }
}

impl<'a> std::ops::DerefMut for ScopedTransaction<'a> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.tx
    }
}

impl Database {
    /// Open a transaction and declare its scope before the caller can run a statement.
    ///
    /// `set_config(..., is_local => true)` is the parameterised form of `SET LOCAL`: the value cannot
    /// be injected, and it is discarded at `COMMIT`/`ROLLBACK`, so the pooled connection returns to the
    /// pool unscoped. A session-scoped `SET` here would be a cross-tenant data leak waiting for the
    /// next request on that connection.
    pub fn scoped<T, E, F>(&mut self, scope: &Scope, f: F) -> std::result::Result<T, E>
    where
        E: From<DbError>,
        F: FnOnce(&mut ScopedTransaction<'_>) -> std::result::Result<T, E>,
    {
        let mut tx = self.client.transaction().map_err(|e| E::from(DbError::from(e)))?;
        let tenant = scope.tenant_id().to_string();
        let organisation: Option<String> = scope.organisation_id().map(|o| o.to_string());
        if let Err(err) = tx.execute(
            "SELECT set_config('patia.tenant_id', $1, true), set_config('patia.organisation_id', $2, true)",
            &[&tenant, &organisation],
        ) {
            let _ = tx.rollback();
            return Err(E::from(DbError::Unscoped(format!("could not declare the transaction scope: {err}"))));
        }

        let mut scoped = ScopedTransaction { tx, scope: scope.clone() };
        match f(&mut scoped) {
            Ok(value) => {
                scoped.commit().map_err(E::from)?;
                Ok(value)
            }
            Err(err) => {
                let _ = scoped.rollback();
                Err(err)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Database;

    /// These tests need a database; they are gated the same way the other PostgreSQL tests are and are
    /// executed by `scripts/ci-isolation.sh` against a throwaway cluster with the restricted role.
    fn dsn() -> Option<String> {
        std::env::var("PAT_TEST_PG").ok()
    }

    fn scope_a() -> Scope {
        Scope::tenant(TenantId::parse("11111111-1111-1111-1111-111111111111").unwrap())
    }

    fn scope_b() -> Scope {
        Scope::tenant(TenantId::parse("22222222-2222-2222-2222-222222222222").unwrap())
    }

    #[test]
    fn a_scope_carries_the_tenant_the_database_will_see() {
        let mut db = match dsn() {
            Some(dsn) => Database::connect(&dsn).expect("connect"),
            None => return,
        };
        let seen: String = db
            .scoped(&scope_a(), |tx| -> Result<String> {
                let row = tx.query_one("SELECT current_setting('patia.tenant_id')", &[])?;
                Ok(row.get::<_, String>(0))
            })
            .expect("scoped transaction");
        assert_eq!(seen, scope_a().tenant_id().to_string());
    }

    #[test]
    fn the_scope_dies_at_commit_so_a_pooled_connection_cannot_leak_it() {
        let mut db = match dsn() {
            Some(dsn) => Database::connect(&dsn).expect("connect"),
            None => return,
        };
        db.scoped(&scope_a(), |_tx| -> Result<()> { Ok(()) }).expect("first transaction");
        // Same connection, no scope: the setting must be gone. `current_setting(..., true)` returns
        // NULL when absent — which is what makes an unscoped query read zero rows instead of everything.
        let after: Option<String> = db
            .transaction(|tx| {
                let row = tx.query_one("SELECT NULLIF(current_setting('patia.tenant_id', true), '')", &[])?;
                Ok(row.get::<_, Option<String>>(0))
            })
            .expect("unscoped transaction");
        assert_eq!(after, None, "SET LOCAL must not survive COMMIT");
    }

    #[test]
    fn one_transaction_cannot_change_tenant() {
        let mut db = match dsn() {
            Some(dsn) => Database::connect(&dsn).expect("connect"),
            None => return,
        };
        let err = db
            .scoped(&scope_a(), |tx| -> Result<()> {
                tx.assert_scope(&scope_b())?;
                Ok(())
            })
            .expect_err("switching tenant inside one transaction must be refused");
        assert!(matches!(err, DbError::Unscoped(_)), "{err}");
        assert!(err.to_string().contains("one transaction, one tenant"));
    }

    #[test]
    fn the_scope_is_validated_before_any_statement_runs() {
        // A `TenantId` cannot be built from junk at all, which is the first line of defence: the
        // session's resolved tenant is the only source. This test states the property at the type level.
        assert!(TenantId::parse("not-a-uuid").is_err());
        assert!(TenantId::parse("").is_err());
    }
}
