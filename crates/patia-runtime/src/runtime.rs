//! PlatformRuntime: the object a module is given, and the only place configuration is
//! swapped.
//!
//! Activation is a three-step contract, and the order matters:
//!
//!   1. read the candidate version from `platform.platform_config_versions`;
//!   2. validate and build an immutable snapshot — an invalid candidate never becomes one;
//!   3. record the change in the audit trail, then swap the pointer.
//!
//! The audit event is written *before* the swap: if the audit write fails, the new rules never
//! take effect. A configuration change nobody recorded is not a change this platform makes.
//!
//! Readers (`snapshot()`) take a cloned `Arc`, so an operation that started under version 4
//! keeps reading version 4 while version 5 becomes active. There is no window in which a
//! posting sees half of each.
//!
//! ## Locks
//!
//! Two locks, both held briefly and never nested:
//!
//!   * `database` — guards the connection, because `postgres::Client` needs `&mut self`;
//!   * `snapshot` — guards the active pointer.
//!
//! No lock is held across the other, and none is held across a network round trip. The first
//! draft of this file held the database lock in `load` and re-took it in `activate`; the tests
//! hung instead of printing an error, which is what a self-deadlock looks like in Rust. Every
//! database access now goes through `with_scope`, which both bounds the lock and declares the
//! tenant inside the transaction — the two properties that make row-level security effective.

use std::sync::{Arc, RwLock};

use patia_audit::{event_hash, AuditEvent};
use patia_domain::TenantId;
use patia_persistence::scoped::Scope;
use patia_persistence::{Database, DbError};

use crate::config::{ConfigError, ConfigSnapshot, PlatformConfig};

#[derive(Debug)]
pub enum RuntimeError {
    Database(DbError),
    Config(ConfigError),
    /// No configuration has ever been activated. The runtime refuses to guess: it serves the
    /// documented defaults only when a caller constructs them explicitly.
    NotConfigured,
    Audit(String),
    /// A lock was poisoned, which means another thread panicked while holding it. The runtime
    /// stops rather than serving a snapshot whose provenance is unknown.
    Poisoned(&'static str),
}

impl std::fmt::Display for RuntimeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RuntimeError::Database(e) => write!(f, "{e}"),
            RuntimeError::Config(e) => write!(f, "{e}"),
            RuntimeError::NotConfigured => write!(f, "no configuration version has been activated"),
            RuntimeError::Audit(m) => write!(f, "audit write failed: {m}"),
            RuntimeError::Poisoned(what) => write!(f, "the {what} lock was poisoned by a panic"),
        }
    }
}

impl std::error::Error for RuntimeError {}

impl From<DbError> for RuntimeError {
    fn from(err: DbError) -> Self {
        RuntimeError::Database(err)
    }
}

impl From<ConfigError> for RuntimeError {
    fn from(err: ConfigError) -> Self {
        RuntimeError::Config(err)
    }
}

impl From<postgres::Error> for RuntimeError {
    fn from(err: postgres::Error) -> Self {
        RuntimeError::Database(DbError::from(err))
    }
}

impl From<RuntimeError> for DbError {
    fn from(err: RuntimeError) -> Self {
        match err {
            RuntimeError::Database(e) => e,
            other => DbError::Query(other.to_string()),
        }
    }
}

pub struct PlatformRuntime {
    database: RwLock<Database>,
    snapshot: RwLock<Option<Arc<ConfigSnapshot>>>,
}

impl PlatformRuntime {
    /// Connect, with no active configuration. `load` must succeed before a module can ask for
    /// one.
    pub fn new(dsn: &str) -> Result<Self, RuntimeError> {
        Ok(Self {
            database: RwLock::new(Database::connect(dsn)?),
            snapshot: RwLock::new(None),
        })
    }

    /// Run one closure inside a transaction scoped to `tenant`, releasing the connection on return.
    ///
    /// Every tenant-scoped read and write goes through here: with `FORCE` row-level security and a
    /// non-superuser role, a statement that has not declared its tenant reads zero rows (or is refused),
    /// so an unscoped access is not "permissive by accident" but broken by design.
    fn with_scope<T>(
        &self,
        tenant: TenantId,
        f: impl FnOnce(&mut postgres::Transaction<'_>) -> std::result::Result<T, RuntimeError>,
    ) -> Result<T, RuntimeError> {
        let mut guard = self.database.write().map_err(|_| RuntimeError::Poisoned("database"))?;
        let result = guard.scoped(&Scope::tenant(tenant), |tx| f(tx).map_err(DbError::from))?;
        Ok(result)
    }

    /// The active snapshot, as a pointer copy.
    pub fn snapshot(&self) -> Result<Arc<ConfigSnapshot>, RuntimeError> {
        let guard = self.snapshot.read().map_err(|_| RuntimeError::Poisoned("snapshot"))?;
        match guard.as_ref() {
            Some(snapshot) => Ok(Arc::clone(snapshot)),
            None => Err(RuntimeError::NotConfigured),
        }
    }

    /// The active snapshot, or the documented defaults when nothing has been activated.
    ///
    /// This is explicit at the call site: a module that wants defaults has to say so, which is
    /// how a deployment that forgot to configure itself gets noticed.
    pub fn snapshot_or_defaults(&self) -> Arc<ConfigSnapshot> {
        match self.snapshot() {
            Ok(snapshot) => snapshot,
            Err(_) => Arc::new(ConfigSnapshot::new(0, PlatformConfig::default()).expect("the documented defaults are valid")),
        }
    }

    /// Load the newest validated configuration for a tenant from PostgreSQL and activate it.
    ///
    /// The candidate is validated *after* reading it, because the database is authoritative
    /// about what was saved, not about whether it is coherent.
    pub fn load(&self, tenant: TenantId, actor: Option<String>) -> Result<Arc<ConfigSnapshot>, RuntimeError> {
        let (version, config_json) = self.with_scope(tenant, |tx| {
            let row = tx
                .query_opt(
                    "SELECT version, config::text FROM platform.platform_config_versions
                      WHERE tenant_id = $1 AND state = 'active'
                      ORDER BY version DESC LIMIT 1",
                    &[&tenant.as_uuid()],
                )
                .map_err(|e| RuntimeError::Database(DbError::from(e)))?;
            match row {
                Some(r) => Ok((r.get::<_, i64>(0), r.get::<_, String>(1))),
                None => Err(RuntimeError::NotConfigured),
            }
        })?;

        let config: PlatformConfig = serde_json::from_str(&config_json).map_err(|e| {
            RuntimeError::Config(ConfigError(format!(
                "config version {version} is not valid JSON for PlatformConfig: {e}"
            )))
        })?;
        let snapshot = Arc::new(ConfigSnapshot::new(version, config)?);
        self.activate(tenant, snapshot.clone(), actor)?;
        Ok(snapshot)
    }

    /// Record and then publish a snapshot.
    fn activate(&self, tenant: TenantId, snapshot: Arc<ConfigSnapshot>, actor: Option<String>) -> Result<(), RuntimeError> {
        // Steps 1 and 2 happen under one database scope, so the previous hash and the event
        // that extends it are read and written together.
        let payload = serde_json::json!({
            "version": snapshot.version(),
            "config": snapshot.config(),
            "actor": actor,
        });
        self.with_scope(tenant, |tx| {
            let previous_hash = tx
                .query_opt(
                    "SELECT hash FROM platform.audit_event WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 1",
                    &[&tenant.as_uuid()],
                )
                .map_err(|e| RuntimeError::Database(DbError::from(e)))?
                .map(|r| r.get::<_, String>(0))
                .unwrap_or_else(|| "GENESIS".to_string());

            let hash = event_hash(
                &previous_hash,
                &tenant,
                "config.activated",
                &snapshot.version().to_string(),
                &payload,
            );
            let event = AuditEvent {
                event_id: uuid::Uuid::new_v4().to_string(),
                tenant_id: tenant,
                organisation_id: None,
                actor_id: None,
                request_id: None,
                action: "config.activated".to_string(),
                subject: snapshot.version().to_string(),
                payload,
                previous_hash,
                hash,
                recorded_at: "now".to_string(),
            };

            let event_uuid = uuid::Uuid::parse_str(&event.event_id)
                .map_err(|e| RuntimeError::Audit(format!("event id {} is not a uuid: {e}", event.event_id)))?;
            tx.execute(
                    "INSERT INTO platform.audit_event
                       (event_id, tenant_id, organisation_id, actor_id, request_id, action, subject, payload, previous_hash, hash)
                     VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6,$7,$8::jsonb,$9,$10)",
                    &[
                        &event_uuid,
                        &event.tenant_id.as_uuid(),
                        &event.organisation_id.map(|o| o.as_uuid()),
                        &event.actor_id.map(|u| u.as_uuid()),
                        &event.request_id.map(|r| r.as_uuid()),
                        &event.action,
                        &event.subject,
                        &event.payload,
                        &event.previous_hash,
                        &event.hash,
                    ],
                )
                .map_err(|e| RuntimeError::Audit(e.to_string()))?;
            Ok(())
        })?;

        // Step 3: publish. No lock is held here, so a reader either sees the old snapshot or
        // the new one, never a half-applied one.
        let mut guard = self.snapshot.write().map_err(|_| RuntimeError::Poisoned("snapshot"))?;
        *guard = Some(snapshot);
        Ok(())
    }

    /// Verify the audit chain for a tenant: each event's hash must be the one its predecessor
    /// produced, and each payload must still hash to the value recorded.
    ///
    /// A hash chain is not a signature — whoever can write the table can recompute the chain.
    /// It makes silent edits and deletions detectable, which is the property the brief asks
    /// for; key infrastructure would be a separate decision.
    pub fn verify_audit_chain(&self, tenant: TenantId) -> Result<usize, RuntimeError> {
        self.with_scope(tenant, |tx| {
            let rows = tx
                .query(
                    "SELECT event_id, action, subject, payload, previous_hash, hash
                       FROM platform.audit_event WHERE tenant_id = $1 ORDER BY seq ASC",
                    &[&tenant.as_uuid()],
                )
                .map_err(|e| RuntimeError::Database(DbError::from(e)))?;
            let mut expected_previous = "GENESIS".to_string();
            let mut verified = 0usize;
            for row in rows {
                let previous_hash: String = row.get(4);
                let recorded_hash: String = row.get(5);
                if previous_hash != expected_previous {
                    return Err(RuntimeError::Audit(format!(
                        "event {} does not follow the chain: expected previous {expected_previous}, found {previous_hash}",
                        row.get::<_, uuid::Uuid>(0)
                    )));
                }
                let recomputed = event_hash(
                    &previous_hash,
                    &tenant,
                    &row.get::<_, String>(1),
                    &row.get::<_, String>(2),
                    &row.get::<_, serde_json::Value>(3),
                );
                if recomputed != recorded_hash {
                    return Err(RuntimeError::Audit(format!(
                        "event {} payload no longer hashes to its recorded digest",
                        row.get::<_, uuid::Uuid>(0)
                    )));
                }
                expected_previous = recorded_hash;
                verified += 1;
            }
            Ok(verified)
        })
    }
}
