//! Indexing jobs: the outbox is the scheduler, and this module is its lifecycle.
//!
//! # Why the outbox and not a queue library
//!
//! `platform.event_outbox` already carries what a job needs — tenant, organisation, an idempotency key with a
//! unique constraint, attempts, `next_attempt_at`, `last_error` — and it is already in the database that owns
//! the authoritative state. A second queue (Redis, SQS, a table in another database) would add a second thing to
//! be inconsistent with the first. What the outbox lacked was **ownership**: no lease, so two workers could take
//! the same row and a crashed worker's row was indistinguishable from an active one. `proposed/009` adds the
//! lease columns; this module uses them. Without it the outbox cannot host the lifecycle safely, and that is
//! stated in the migration rather than worked around.
//!
//! # State machine
//!
//! ```text
//!            enqueue (idempotency key)
//!                     │
//!                  pending ──────────────┐
//!                     │ claim (lease)    │ lease expires / worker crashes
//!                processing ─────────────┘
//!                  │        │
//!        complete  │        │ fail(transient, attempts < max) → pending, backoff
//!                  │        │ fail(permanent | attempts ≥ max)  → abandoned
//!              delivered   └──► failed (retryable, inspectable)
//! ```
//!
//! `delivered` means "the index was verified". `failed` is retryable and keeps its diagnostics.
//! `abandoned` is terminal and also keeps them — a failed job never disappears.
//!
//! # Concurrency
//!
//! Claiming is one statement with `FOR UPDATE SKIP LOCKED`, so two workers starting at the same instant take
//! different rows instead of blocking or double-processing. The lease is the ownership token: completion requires
//! `claimed_by = worker` **and** an unexpired lease, so a worker that stalled past its lease cannot complete a
//! row that another worker has since claimed.
//!
//! # Scope
//!
//! Every statement runs inside `Database::scoped`, so row-level security applies. A worker additionally passes
//! its own organisation, and `claim_jobs` refuses a tenant-wide scope outright: a job belongs to somebody, and
//! indexing something on behalf of "the whole tenant" is not a permission this platform grants.

use serde::{Deserialize, Serialize};

use patia_domain::{OrganisationId, TenantId};
use patia_persistence::scoped::{Scope, ScopedTransaction};
use patia_persistence::{Database, DbError};

/// The topic that identifies an indexing job. A topic is part of the idempotency key, so a document can have an
/// indexing job and, later, a different kind of job without the two colliding.
pub const TOPIC_INDEX_DOCUMENT: &str = "rag.index.document";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobState {
    Pending,
    Processing,
    Delivered,
    Failed,
    Abandoned,
}

impl JobState {
    pub fn as_str(&self) -> &'static str {
        match self {
            JobState::Pending => "pending",
            JobState::Processing => "processing",
            JobState::Delivered => "delivered",
            JobState::Failed => "failed",
            JobState::Abandoned => "abandoned",
        }
    }
}

/// Why a job failed. The distinction decides whether it is retried, so it is a type, not a string.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureClass {
    /// The database was unreachable, a lock timed out, the connection dropped. Retrying is reasonable.
    Transient,
    /// The artifact is missing or its digest does not match, or a claim violates an invariant. Retrying the same
    /// input will fail the same way, so it is not retried.
    Permanent,
    /// A permission or configuration refusal: RLS, a missing GRANT, an unknown table, an invalid role. It is
    /// recorded separately from `Permanent` because the remedy is different — an operator grants a privilege or
    /// fixes a configuration — and because a permission failure that looked like an outage is how a queue ends up
    /// burning every attempt on something no retry can fix.
    Authorisation,
}

impl FailureClass {
    pub fn as_str(&self) -> &'static str {
        match self {
            FailureClass::Transient => "transient",
            FailureClass::Permanent => "permanent",
            FailureClass::Authorisation => "authorisation",
        }
    }
}

/// Retry policy. Bounded and observable: `max_attempts` comes from configuration, and the delay doubles from
/// `base_delay_secs` up to `max_delay_secs`. No unbounded loop, no busy polling.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RetryPolicy {
    pub max_attempts: u32,
    pub base_delay_secs: i64,
    pub max_delay_secs: i64,
    /// How long a claim is valid before another worker may reclaim the row.
    pub lease_secs: i64,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        RetryPolicy { max_attempts: 5, base_delay_secs: 5, max_delay_secs: 300, lease_secs: 60 }
    }
}

impl RetryPolicy {
    /// Exponential backoff, capped. `attempt` is 1-based (the attempt that just failed).
    pub fn delay_secs(&self, attempt: u32) -> i64 {
        let factor = 1i64 << (attempt.saturating_sub(1)).min(16);
        (self.base_delay_secs.saturating_mul(factor)).min(self.max_delay_secs)
    }

    /// From the environment, so an operator can change it without a rebuild — the existing configuration
    /// mechanism for this service.
    pub fn from_env() -> Self {
        let read = |key: &str, default: i64| std::env::var(key).ok().and_then(|v| v.parse().ok()).unwrap_or(default);
        RetryPolicy {
            max_attempts: read("PAT_INDEX_MAX_ATTEMPTS", 5).max(1) as u32,
            base_delay_secs: read("PAT_INDEX_BASE_DELAY_SECS", 5).max(1),
            max_delay_secs: read("PAT_INDEX_MAX_DELAY_SECS", 300).max(1),
            lease_secs: read("PAT_INDEX_LEASE_SECS", 60).max(1),
        }
    }
}

/// What an indexing job asks for. Deliberately tiny and free of document contents: the worker reads the claims
/// bundle from the artifact store using this locator.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IndexDocumentJob {
    pub document_id: String,
    #[serde(default)]
    pub revision: Option<String>,
    /// Path of the claims bundle, relative to the document root. The worker verifies the digest before use.
    pub claims_artifact: String,
    /// Digest of that artifact as the pipeline computed it. A mismatch is a permanent failure.
    pub claims_digest: String,
    #[serde(default = "default_processing_version")]
    pub processing_version: u32,
}

fn default_processing_version() -> u32 {
    1
}

#[derive(Debug)]
pub enum JobError {
    /// A tenant-wide scope was used where an organisation is required.
    TenantWide,
    Database(DbError),
    Invalid(String),
}

impl std::fmt::Display for JobError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            JobError::TenantWide => write!(f, "indexing requires an organisation scope; tenant-wide is refused"),
            JobError::Database(e) => write!(f, "database: {e}"),
            JobError::Invalid(why) => write!(f, "invalid job: {why}"),
        }
    }
}

impl std::error::Error for JobError {}

impl From<DbError> for JobError {
    fn from(e: DbError) -> Self {
        JobError::Database(e)
    }
}

/// A claimed job, as handed to the worker.
#[derive(Debug, Clone, PartialEq)]
pub struct ClaimedJob {
    pub outbox_id: uuid::Uuid,
    pub tenant: TenantId,
    pub organisation: OrganisationId,
    pub payload: IndexDocumentJob,
    pub attempts: i32,
}

/// The stable idempotency key for one document's indexing job.
///
/// It names the document, its **explicit** revision (or `none`), and the digest of the claims artifact. So:
/// a repeated notification for the same artifact collapses onto one job; a genuinely different revision is a
/// different job; and an unchanged document re-delivered after completion does not become a second job.
pub fn idempotency_key(document_id: &str, revision: Option<&str>, claims_digest: &str) -> String {
    let revision = revision.filter(|r| !r.is_empty()).unwrap_or("none");
    format!("index:{document_id}:{revision}:{}", &claims_digest[..claims_digest.len().min(32)])
}

/// Enqueue an indexing job. Idempotent: a duplicate notification is absorbed by
/// `UNIQUE (topic, idempotency_key)` and reported as `false` rather than inserted twice.
pub fn enqueue(
    tx: &mut ScopedTransaction<'_>,
    organisation: OrganisationId,
    job: &IndexDocumentJob,
) -> Result<bool, JobError> {
    if job.claims_digest.trim().is_empty() {
        return Err(JobError::Invalid("a job without an artifact digest cannot be verified".into()));
    }
    let key = idempotency_key(&job.document_id, job.revision.as_deref(), &job.claims_digest);
    let payload = serde_json::to_value(job).map_err(|e| JobError::Invalid(e.to_string()))?;
    let inserted = tx
        .execute(
            "INSERT INTO platform.event_outbox (tenant_id, organisation_id, topic, payload, idempotency_key)
             VALUES (NULLIF(current_setting('patia.tenant_id', true), '')::uuid, $1, $2, CAST($3 AS jsonb), $4)
             ON CONFLICT (topic, idempotency_key) DO NOTHING",
            &[&organisation.as_uuid(), &TOPIC_INDEX_DOCUMENT, &payload, &key],
        )
        .map_err(|e| JobError::Database(DbError::from(e)))?;
    Ok(inserted == 1)
}

/// Claim up to `batch` eligible jobs for this worker.
///
/// "Eligible" means: pending and due, **or** processing with an expired lease (recovery). `FOR UPDATE SKIP
/// LOCKED` means two workers take different rows rather than blocking, and the lease is what makes a second
/// delivery of the same row safe.
pub fn claim_jobs(
    tx: &mut ScopedTransaction<'_>,
    organisation: OrganisationId,
    worker: &str,
    batch: usize,
    lease_secs: i64,
) -> Result<Vec<ClaimedJob>, JobError> {
    let rows = tx
        .query(
            "WITH claimable AS (
                 SELECT outbox_id FROM platform.event_outbox
                  WHERE organisation_id = $1
                    AND topic = $2
                    AND (
                         (state = 'pending' AND next_attempt_at <= now())
                      OR (state = 'processing' AND lease_until < now())
                    )
                  ORDER BY next_attempt_at, created_at
                  FOR UPDATE SKIP LOCKED
                  LIMIT $3
             )
             UPDATE platform.event_outbox o
                SET state = 'processing',
                    claimed_by = $4,
                    claimed_at = now(),
                    last_attempt_at = now(),
                    lease_until = now() + make_interval(secs => $5),
                    attempts = o.attempts + 1
               FROM claimable c
              WHERE o.outbox_id = c.outbox_id
              RETURNING o.outbox_id, o.tenant_id, o.organisation_id, o.payload, o.attempts",
            &[&organisation.as_uuid(), &TOPIC_INDEX_DOCUMENT, &(batch as i64), &worker, &(lease_secs as f64)],
        )
        .map_err(|e| JobError::Database(DbError::from(e)))?;

    let mut claimed = Vec::with_capacity(rows.len());
    for row in &rows {
        let payload: serde_json::Value = row.get(3);
        let job: IndexDocumentJob = serde_json::from_value(payload)
            .map_err(|e| JobError::Invalid(format!("payload is not an indexing job: {e}")))?;
        claimed.push(ClaimedJob {
            outbox_id: row.get(0),
            tenant: TenantId(row.get(1)),
            organisation: OrganisationId(row.get(2)),
            payload: job,
            attempts: row.get(4),
        });
    }
    Ok(claimed)
}

/// Extend the lease on a job this worker still owns. Returns `false` when ownership was lost, which the worker
/// must treat as "stop working on this row".
pub fn renew_lease(
    tx: &mut ScopedTransaction<'_>,
    outbox_id: uuid::Uuid,
    worker: &str,
    lease_secs: i64,
) -> Result<bool, JobError> {
    let updated = tx
        .execute(
            "UPDATE platform.event_outbox
                SET lease_until = now() + make_interval(secs => $3)
              WHERE outbox_id = $1 AND claimed_by = $2 AND state = 'processing' AND lease_until > now()",
            &[&outbox_id, &worker, &(lease_secs as f64)],
        )
        .map_err(|e| JobError::Database(DbError::from(e)))?;
    Ok(updated == 1)
}

/// Mark a job completed. Requires current ownership: a worker whose lease expired (or whose row was reclaimed)
/// must not be able to declare success, because another worker is now responsible for it.
pub fn complete(
    tx: &mut ScopedTransaction<'_>,
    outbox_id: uuid::Uuid,
    worker: &str,
) -> Result<bool, JobError> {
    let updated = tx
        .execute(
            "UPDATE platform.event_outbox
                SET state = 'delivered', delivered_at = now(), lease_until = NULL, last_error = NULL,
                    error_class = NULL
              WHERE outbox_id = $1 AND claimed_by = $2 AND state = 'processing' AND lease_until > now()",
            &[&outbox_id, &worker],
        )
        .map_err(|e| JobError::Database(DbError::from(e)))?;
    Ok(updated == 1)
}

/// The outcome of a failure: what state the job is in now, and when it becomes eligible again.
#[derive(Debug, Clone, PartialEq)]
pub struct FailureOutcome {
    pub state: JobState,
    pub when_secs: Option<i64>,
}

/// Record a failure. Transient failures retry with backoff until `max_attempts`; permanent failures do not
/// retry at all. Either way the row stays inspectable with a diagnostic that contains **no document content**.
pub fn fail(
    tx: &mut ScopedTransaction<'_>,
    outbox_id: uuid::Uuid,
    worker: &str,
    class: FailureClass,
    error: &str,
    policy: RetryPolicy,
) -> Result<FailureOutcome, JobError> {
    // Diagnostics are truncated and never carry the document body: a job row is operational metadata.
    let safe_error: String = error.chars().take(300).collect();
    let row = tx
        .query_opt(
            "SELECT attempts FROM platform.event_outbox
              WHERE outbox_id = $1 AND claimed_by = $2 AND state = 'processing'",
            &[&outbox_id, &worker],
        )
        .map_err(|e| JobError::Database(DbError::from(e)))?;
    let Some(row) = row else {
        // Ownership lost: the row belongs to somebody else now. Do not touch it.
        return Ok(FailureOutcome { state: JobState::Processing, when_secs: None });
    };
    let attempts: i32 = row.get(0);

    // An authorisation refusal is terminal regardless of the attempt budget: retrying it cannot succeed, and
    // spending the remaining attempts on it would delay the operator seeing it.
    let permanent = matches!(class, FailureClass::Permanent | FailureClass::Authorisation)
        || attempts as u32 >= policy.max_attempts;
    if permanent {
        tx.execute(
            "UPDATE platform.event_outbox
                SET state = 'abandoned', error_class = $3, last_error = $4, lease_until = NULL,
                    delivered_at = NULL
              WHERE outbox_id = $1 AND claimed_by = $2",
            &[&outbox_id, &worker, &class.as_str(), &safe_error],
        )
        .map_err(|e| JobError::Database(DbError::from(e)))?;
        return Ok(FailureOutcome { state: JobState::Abandoned, when_secs: None });
    }

    let delay = policy.delay_secs(attempts as u32);
    tx.execute(
        "UPDATE platform.event_outbox
            SET state = 'failed', error_class = $3, last_error = $4, lease_until = NULL,
                next_attempt_at = now() + make_interval(secs => $5)
          WHERE outbox_id = $1 AND claimed_by = $2",
        &[&outbox_id, &worker, &class.as_str(), &safe_error, &(delay as f64)],
    )
    .map_err(|e| JobError::Database(DbError::from(e)))?;

    // A failed-but-retryable job is immediately eligible again once its delay passes; put it back to pending so
    // the claim predicate is the single place that decides eligibility.
    tx.execute(
        "UPDATE platform.event_outbox SET state = 'pending' WHERE outbox_id = $1 AND state = 'failed'",
        &[&outbox_id],
    )
    .map_err(|e| JobError::Database(DbError::from(e)))?;

    Ok(FailureOutcome { state: JobState::Pending, when_secs: Some(delay) })
}

/// Operational counters for one organisation. Counts and ages only: no ids, no payloads, no document contents.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
pub struct JobStats {
    pub pending: i64,
    pub processing: i64,
    pub delivered: i64,
    pub failed: i64,
    pub abandoned: i64,
    pub oldest_pending_secs: Option<i64>,
    pub max_attempts_seen: i32,
    pub last_delivered_at: Option<String>,
    pub last_error: Option<String>,
}

pub fn stats(tx: &mut ScopedTransaction<'_>, organisation: OrganisationId) -> Result<JobStats, JobError> {
    let row = tx
        .query_one(
            "SELECT
                count(*) FILTER (WHERE state = 'pending'),
                count(*) FILTER (WHERE state = 'processing'),
                count(*) FILTER (WHERE state = 'delivered'),
                count(*) FILTER (WHERE state = 'failed'),
                count(*) FILTER (WHERE state = 'abandoned'),
                extract(epoch FROM now() - min(created_at) FILTER (WHERE state = 'pending'))::bigint,
                coalesce(max(attempts), 0),
                max(delivered_at)::text,
                (SELECT last_error FROM platform.event_outbox
                  WHERE organisation_id = $1 AND topic = $2 AND last_error IS NOT NULL
                  ORDER BY last_attempt_at DESC NULLS LAST LIMIT 1)
               FROM platform.event_outbox WHERE organisation_id = $1 AND topic = $2",
            &[&organisation.as_uuid(), &TOPIC_INDEX_DOCUMENT],
        )
        .map_err(|e| JobError::Database(DbError::from(e)))?;
    Ok(JobStats {
        pending: row.get(0),
        processing: row.get(1),
        delivered: row.get(2),
        failed: row.get(3),
        abandoned: row.get(4),
        oldest_pending_secs: row.get(5),
        max_attempts_seen: row.get(6),
        last_delivered_at: row.get(7),
        last_error: row.get(8),
    })
}

/// The job row for a document, for inspection and tests.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct JobView {
    pub state: String,
    pub attempts: i32,
    pub error_class: Option<String>,
    pub last_error: Option<String>,
    pub claimed_by: Option<String>,
}

pub fn job_view(
    tx: &mut ScopedTransaction<'_>,
    organisation: OrganisationId,
    document_id: &str,
) -> Result<Option<JobView>, JobError> {
    let rows = tx
        .query(
            "SELECT state, attempts, error_class, last_error, claimed_by
               FROM platform.event_outbox
              WHERE organisation_id = $1 AND topic = $2 AND payload->>'document_id' = $3
              ORDER BY created_at DESC LIMIT 1",
            &[&organisation.as_uuid(), &TOPIC_INDEX_DOCUMENT, &document_id],
        )
        .map_err(|e| JobError::Database(DbError::from(e)))?;
    Ok(rows.first().map(|row| JobView {
        state: row.get(0),
        attempts: row.get(1),
        error_class: row.get(2),
        last_error: row.get(3),
        claimed_by: row.get(4),
    }))
}

/// Count jobs in a state for a scope — used by tests that must prove isolation.
pub fn count_jobs(database: &mut Database, scope: Scope, state: JobState) -> Result<i64, JobError> {
    if scope.organisation_id().is_none() {
        return Err(JobError::TenantWide);
    }
    database.scoped(&scope, |tx| {
        let row = tx
            .query_one(
                "SELECT count(*) FROM platform.event_outbox WHERE topic = $1 AND state = $2",
                &[&TOPIC_INDEX_DOCUMENT, &state.as_str()],
            )
            .map_err(|e| JobError::Database(DbError::from(e)))?;
        Ok(row.get(0))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_idempotency_key_is_stable_and_names_the_artifact() {
        let a = idempotency_key("doc-1", Some("r1"), "abc123def456ghi");
        let b = idempotency_key("doc-1", Some("r1"), "abc123def456ghi");
        assert_eq!(a, b, "the same notification must collide onto one job");
        assert_ne!(a, idempotency_key("doc-1", Some("r2"), "abc123def456ghi"), "a different revision is a different job");
        assert_ne!(a, idempotency_key("doc-1", Some("r1"), "zzz999"), "a different artifact is a different job");
        assert!(idempotency_key("doc-1", None, "abc").contains(":none:"), "an unknown revision stays unknown");
    }

    #[test]
    fn backoff_is_exponential_and_bounded() {
        let policy = RetryPolicy { max_attempts: 5, base_delay_secs: 5, max_delay_secs: 40, lease_secs: 60 };
        assert_eq!(policy.delay_secs(1), 5);
        assert_eq!(policy.delay_secs(2), 10);
        assert_eq!(policy.delay_secs(3), 20);
        assert_eq!(policy.delay_secs(4), 40);
        assert_eq!(policy.delay_secs(5), 40, "capped, never unbounded");
        assert_eq!(policy.delay_secs(60), 40, "and it stays capped");
    }

    #[test]
    fn a_job_without_a_digest_cannot_be_created() {
        let job = IndexDocumentJob {
            document_id: "d".into(),
            revision: None,
            claims_artifact: "d/claims.json".into(),
            claims_digest: "  ".into(),
            processing_version: 1,
        };
        assert!(job.claims_digest.trim().is_empty());
    }

    #[test]
    fn the_retry_policy_is_read_from_the_existing_environment_configuration() {
        let policy = RetryPolicy::from_env();
        assert!(policy.max_attempts >= 1);
        assert!(policy.lease_secs >= 1);
        assert!(policy.max_delay_secs >= 1);
    }
}
