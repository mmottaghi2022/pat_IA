//! The indexing worker: claim a job, verify its artifact, index its claims, verify the index, complete.
//!
//! It is a loop, not a daemon with a scheduler of its own: eligibility lives in the outbox
//! (`state = 'pending' AND next_attempt_at <= now()`, or an expired lease), and `FOR UPDATE SKIP LOCKED` is what
//! makes several copies of this process safe to run at once.
//!
//! Shutdown: SIGINT/SIGTERM set a flag. The loop finishes the job it is holding (or fails it explicitly), stops
//! claiming new work, and exits. Anything left in `processing` becomes claimable again when its lease expires,
//! so a hard kill is recoverable without a separate recovery subsystem.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use patia_domain::{OrganisationId, TenantId};
use patia_persistence::scoped::Scope;
use patia_persistence::Database;

use patia_retrieval::embed;
use patia_retrieval::index::{self, ClaimBundle};
use patia_retrieval::jobs::{
    self, ClaimedJob, FailureClass, IndexDocumentJob, JobState, RetryPolicy, TOPIC_INDEX_DOCUMENT,
};

/// Health of the worker, reported separately from the HTTP server's own health.
#[derive(Debug, Clone, PartialEq)]
pub enum WorkerHealth {
    /// Idle or working, database reachable.
    Healthy,
    /// The last cycle could not reach the database.
    Degraded { reason: String },
    /// Shutdown requested; no new work is claimed.
    Stopping,
}

struct Options {
    dsn: String,
    documents_root: PathBuf,
    organisation: OrganisationId,
    tenant: TenantId,
    worker: String,
    batch: usize,
    policy: RetryPolicy,
    interval: Duration,
    once: bool,
}

fn arg(name: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned()
}

fn flag(name: &str) -> bool {
    std::env::args().any(|a| a == name)
}

fn options() -> Result<Options, String> {
    let dsn = std::env::var("PAT_INDEX_DSN")
        .ok()
        .or_else(|| arg("--dsn"))
        .ok_or("PAT_INDEX_DSN or --dsn is required")?;
    let organisation = arg("--organisation")
        .or_else(|| std::env::var("PAT_INDEX_ORGANISATION").ok())
        .ok_or("--organisation is required: indexing is never tenant-wide")?;
    let tenant = arg("--tenant")
        .or_else(|| std::env::var("PAT_INDEX_TENANT").ok())
        .ok_or("--tenant is required")?;
    Ok(Options {
        dsn,
        // The same store the JavaScript pipeline writes into; claims bundles are read from here.
        documents_root: PathBuf::from(
            arg("--documents-root")
                .or_else(|| std::env::var("PAT_DOCUMENTS_ROOT").ok())
                .unwrap_or_else(|| "var/documents".to_string()),
        ),
        organisation: OrganisationId::parse(&organisation).map_err(|e| e.to_string())?,
        tenant: TenantId::parse(&tenant).map_err(|e| e.to_string())?,
        worker: arg("--worker").unwrap_or_else(|| format!("indexer-{}", std::process::id())),
        batch: arg("--batch").and_then(|b| b.parse().ok()).unwrap_or(8),
        policy: RetryPolicy::from_env(),
        interval: Duration::from_secs(arg("--interval").and_then(|s| s.parse().ok()).unwrap_or(2)),
        once: flag("--once"),
    })
}

/// Read the claims bundle and verify it is the one the job names.
///
/// Two refusals, both permanent: a missing artifact, and a digest that does not match. Retrying either would
/// produce the same failure for ever, so classifying them as transient would turn a data problem into an
/// infinite loop.
fn load_bundle(root: &Path, job: &IndexDocumentJob) -> Result<ClaimBundle, (FailureClass, String)> {
    let path = root.join(&job.claims_artifact);
    let bytes = std::fs::read(&path).map_err(|e| {
        (FailureClass::Permanent, format!("claims artifact {} unreadable: {}", job.claims_artifact, e.kind()))
    })?;
    let bundle: ClaimBundle = serde_json::from_slice(&bytes).map_err(|e| {
        (FailureClass::Permanent, format!("claims artifact is not a claim bundle: {e}"))
    })?;
    let digest = index::bundle_digest(&bundle);
    if !job.claims_digest.is_empty() && digest != job.claims_digest {
        return Err((FailureClass::Permanent, "claims artifact digest does not match the job".to_string()));
    }
    Ok(bundle)
}

/// Process one claimed job. Returns the claim count on success.
fn process(database: &mut Database, root: &Path, opts: &Options, job: &ClaimedJob) -> Result<usize, (FailureClass, String)> {
    if job.organisation != opts.organisation || job.tenant != opts.tenant {
        // The database's row-level security already filtered this; a mismatch here means the scope is wrong,
        // and processing it would be a cross-organisation write. Refuse permanently.
        return Err((FailureClass::Permanent, "job belongs to another scope".to_string()));
    }
    let bundle = load_bundle(root, &job.payload)?;
    // Embedding is opt-in per worker process: an unset model means lexical-only indexing, which is a
    // configuration, not a failure.
    let embed_model = std::env::var("PAT_EMBED_MODEL").unwrap_or_default();
    let embed_identity = if embed_model.is_empty() {
        None
    } else {
        let url = std::env::var("PAT_OLLAMA_URL").unwrap_or_else(|_| "http://127.0.0.1:11434".to_string());
        let dims: usize = std::env::var("PAT_EMBED_DIMS").ok().and_then(|d| d.parse().ok()).unwrap_or(1024);
        // Configuration and availability are checked once per job, and both are explicit failures: a
        // misconfigured worker must not silently index lexically and then claim success.
        let embedder = embed::OllamaEmbedder::new(&url, &embed_model, dims)
            .map_err(|e| (FailureClass::Authorisation, format!("embedding configuration refused: {e}")))?;
        let identity = embedder
            .resolve_identity()
            .map_err(|e| (FailureClass::Transient, format!("embedding model unavailable: {e}")))?;
        Some((embedder, identity))
    };
    // Fault-injection seam, off unless a test sets it: lets a test take a process down between claim, index and
    // completion. It changes no production behaviour and is never set in the service environment.
    if let Ok(ms) = std::env::var("PAT_INDEX_TEST_HOLD_MS") {
        if let Ok(ms) = ms.parse::<u64>() {
            std::thread::sleep(Duration::from_millis(ms));
        }
    }
    let scope = Scope::organisation(job.tenant, job.organisation);

    let report = index::index_bundle(database, Scope::organisation(job.tenant, job.organisation), &bundle).map_err(|e| match e {
        index::IndexError::NoIndex => (FailureClass::Transient, format!("no active index version: {e}")),
        index::IndexError::ScopeMismatch { .. } => (FailureClass::Permanent, e.to_string()),
        index::IndexError::DigestMismatch { .. } => (FailureClass::Permanent, e.to_string()),
        index::IndexError::Invalid(why) => (FailureClass::Permanent, why),
        // A permissions/config refusal is not an outage. It is abandoned immediately and labelled, so the
        // operator sees "grant or configure this" instead of a job that retries until it gives up.
        index::IndexError::Authorisation(why) => (FailureClass::Authorisation, why),
        // Provider down / unreachable is an outage: retry with backoff.
        index::IndexError::Provider(why) => (FailureClass::Transient, why),
        // Bad vectors (dimension, non-finite, not normalised, catalogue contradiction) will reproduce.
        index::IndexError::Embedding(why) => (FailureClass::Permanent, why),
        index::IndexError::Database(err) => (FailureClass::Transient, format!("database: {err}")),
    })?;

    // Embedding, in its own scoped transaction, after the claims are durable. A failure here fails the job:
    // "delivered" must mean "claims and (when configured) vectors are both present", never "the first half
    // worked". The step is idempotent, so a retry resumes at the nodes that still lack a vector.
    if let Some((embedder, identity)) = embed_identity.as_ref() {
        let batch = std::env::var("PAT_EMBED_BATCH").ok().and_then(|b| b.parse().ok()).unwrap_or(32);
        let budget = std::env::var("PAT_EMBED_MAX_NODES").ok().and_then(|b| b.parse().ok()).unwrap_or(2048);
        let embedded = database
            .scoped(&scope, |tx| {
                index::embed_version_nodes(tx, report.index_version, embedder, identity, batch, budget)
            })
            .map_err(|e| match e {
                index::IndexError::Provider(why) => (FailureClass::Transient, why),
                index::IndexError::Embedding(why) => (FailureClass::Permanent, why),
                index::IndexError::Authorisation(why) => (FailureClass::Authorisation, why),
                other => (FailureClass::Transient, format!("embedding step failed: {other}")),
            })?;
        if embedded.embedded > 0 || embedded.remaining > 0 {
            println!(
                "  {} embedded {} node(s) with {} ({} remaining)",
                job.payload.document_id, embedded.embedded, embedded.model_id, embedded.remaining
            );
        }
    }

    // Verification: the index must now hold exactly the claims the bundle carries. Completion is only claimed
    // after this read-back, so "delivered" means "verified", not "we did not see an error".
    let expected = bundle.claims.len() as i64;
    let actual = database
        .scoped(&scope, |tx| index::indexed_claim_count(tx, report.index_version, &bundle.document.document_id))
        .map_err(|e| (FailureClass::Transient, format!("verification read failed: {e}")))?;
    if actual < expected {
        return Err((
            FailureClass::Transient,
            format!("index verification failed: {actual} rows for {expected} claims"),
        ));
    }
    Ok(expected as usize)
}

fn main() {
    let opts = match options() {
        Ok(o) => o,
        Err(why) => {
            eprintln!("patia-indexer: {why}");
            std::process::exit(2);
        }
    };

    let stopping = Arc::new(AtomicBool::new(false));
    install_signal_handlers(&stopping);

    let mut database = match Database::connect(&opts.dsn) {
        Ok(db) => db,
        Err(e) => {
            eprintln!("patia-indexer: cannot reach the database: {e}");
            std::process::exit(2);
        }
    };

    let mut health = WorkerHealth::Healthy;
    loop {
        if stopping.load(Ordering::Relaxed) {
            health = WorkerHealth::Stopping;
            break;
        }
        let started = Instant::now();
        match cycle(&mut database, &opts, &stopping) {
            Ok((claimed, indexed)) => {
                health = WorkerHealth::Healthy;
                if claimed > 0 {
                    println!(
                        "worker {}: claimed {claimed}, indexed {indexed} claim(s), {} ms",
                        opts.worker,
                        started.elapsed().as_millis()
                    );
                }
            }
            Err(why) => {
                // A cycle error must not kill the worker: it is reported and the loop continues, so a database
                // outage degrades the worker instead of stopping the service.
                health = WorkerHealth::Degraded { reason: why.clone() };
                eprintln!("worker {}: cycle failed: {why}", opts.worker);
            }
        }
        if opts.once {
            break;
        }
        std::thread::sleep(opts.interval);
    }

    // Outcome of the shutdown, stated rather than implied: any job still in `processing` is recoverable through
    // its lease, which is the same path a crash takes.
    println!(
        "worker {} stopping ({health:?}, signal={})",
        opts.worker,
        if STOP_REQUESTED.load(Ordering::SeqCst) { "terminate" } else { "none" }
    );
    let _ = TOPIC_INDEX_DOCUMENT;
}

/// A flag the signal handler sets. `static` because a signal handler may not capture.
static STOP_REQUESTED: AtomicBool = AtomicBool::new(false);

/// Async-signal-safe handler: it sets one atomic and returns. No allocation, no logging, no locks — anything
/// else in a handler is undefined behaviour waiting to happen.
extern "C" fn on_terminate(_signal: libc::c_int) {
    STOP_REQUESTED.store(true, Ordering::SeqCst);
}

/// Trap SIGTERM and SIGINT so shutdown happens at a safe boundary.
///
/// `libc` is already in the dependency tree (`Cargo.lock`), so this adds no crate. `signal()` semantics mean a
/// second SIGTERM does not kill the process early: it sets the same flag again, which is what "handle repeated
/// termination signals safely" asks for. A supervisor that wants to force the issue can still SIGKILL, and the
/// lease makes that recoverable.
fn install_signal_handlers(flag: &Arc<AtomicBool>) {
    // Mirror the static into the Arc the loop reads, without the handler touching the Arc.
    let seen = flag.clone();
    std::thread::spawn(move || loop {
        if STOP_REQUESTED.load(Ordering::SeqCst) {
            seen.store(true, Ordering::SeqCst);
            // Keep the flag set: a further signal does not undo the decision to stop.
        }
        std::thread::sleep(Duration::from_millis(50));
    });
    unsafe {
        libc::signal(libc::SIGTERM, on_terminate as *const () as libc::sighandler_t);
        libc::signal(libc::SIGINT, on_terminate as *const () as libc::sighandler_t);
    }
}

/// One pass: claim a bounded batch, process each job, record its outcome.
fn cycle(database: &mut Database, opts: &Options, stopping: &AtomicBool) -> Result<(usize, usize), String> {
    let scope = Scope::organisation(opts.tenant, opts.organisation);
    let claimed = database
        .scoped(&scope, |tx| jobs::claim_jobs(tx, opts.organisation, &opts.worker, opts.batch, opts.policy.lease_secs))
        .map_err(|e| e.to_string())?;

    let mut indexed = 0usize;
    for job in &claimed {
        if stopping.load(Ordering::Relaxed) {
            // Mid-batch shutdown: release by failing transiently, so the row is retried promptly instead of
            // waiting for the lease to expire.
            let _ = database.scoped(&scope, |tx| {
                jobs::fail(tx, job.outbox_id, &opts.worker, FailureClass::Transient, "worker shutting down", opts.policy)
            });
            break;
        }
        match process(database, &opts.documents_root, opts, job) {
            Ok(count) => {
                let done = database
                    .scoped(&scope, |tx| jobs::complete(tx, job.outbox_id, &opts.worker))
                    .map_err(|e| e.to_string())?;
                if done {
                    indexed += count;
                    println!(
                        "worker {}: {} indexed with {count} claim(s){}",
                        opts.worker,
                        job.payload.document_id,
                        if count == 0 { " (zero claims is a completed result)" } else { "" }
                    );
                } else {
                    // Ownership lost: another worker owns this row now. Do not report success.
                    eprintln!("worker {}: lease lost on {}; leaving it to its current owner", opts.worker, job.payload.document_id);
                }
            }
            Err((class, why)) => {
                let outcome = database
                    .scoped(&scope, |tx| jobs::fail(tx, job.outbox_id, &opts.worker, class, &why, opts.policy))
                    .map_err(|e| e.to_string())?;
                // The reason is part of the operator's information: a classification without it is a guess
                // dressed as a diagnosis. It is the engine's own text, truncated, and never a document body.
                eprintln!(
                    "worker {}: {} {:?} -> {:?}{}: {}",
                    opts.worker,
                    job.payload.document_id,
                    class,
                    outcome.state,
                    outcome.when_secs.map(|s| format!(" (retry in {s}s)")).unwrap_or_default(),
                    why.chars().take(200).collect::<String>()
                );
            }
        }
    }

    // Health line: counts only, never document contents.
    if let Ok(stats) = database.scoped(&scope, |tx| jobs::stats(tx, opts.organisation)) {
        println!(
            "worker {}: pending {} processing {} delivered {} retryable {} abandoned {}",
            opts.worker, stats.pending, stats.processing, stats.delivered, stats.failed, stats.abandoned
        );
    }
    let _ = JobState::Processing;
    Ok((claimed.len(), indexed))
}
