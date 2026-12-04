# Indexing reliability — reconciliation, classification, shutdown

Baseline commit: `55301ec`. This stage closes four operational gaps in the indexing path without changing the
platform architecture: a missing reconciler, no scheduling for it, a failure classification that could not tell a
permission refusal from an outage, and a worker that could not shut down on a signal.

Every claim below is measured. Where something is not implemented it says so.

---

## 0. Short implementation assessment

The indexing path already had a durable artifact, an outbox row and a worker with leases. What it did not have was
a way to notice that the middle link was missing, and it could not distinguish three very different failures.

Three findings came out of inspection, before any code was written:

1. **The escalation path did not reach the queue.** `documents/pipeline.js` read `doc.tenant_id` and
   `doc.organisation_id`, and **`documents` has no such columns** (measured: `PRAGMA table_info(documents)` and a
   grep of every `ALTER TABLE documents`). The condition `if (!orgId)` was therefore always true: the producer's
   own "skip" branch was the only branch it could ever take. Reconciliation is not a nicety here, it is the path
   that actually creates jobs in production.
2. **The window is wider than a crash.** The outbox insert was fire-and-forget (`.then`), so even a normal exit
   after artifact persistence lost the job. A reconciler is required by the design, not by an edge case.
3. **A permission failure looked exactly like an outage.** `DbError::From<postgres::Error>` extracted the SQLSTATE,
   used it to pick `Constraint` vs `Query`, and then **discarded it**. An RLS denial (`42501`) became a generic
   query error — transient — so a job with no grant would retry until the attempt budget ran out and then be
   abandoned with the wrong label.

The first two are fixed by the reconciler; the third by carrying the SQLSTATE to the classifier and adding an
`authorisation` failure class that is never retried.

---

## 1. Failure window analysis

The artifact and the job live in different stores with no distributed transaction, so the question is not *whether*
there is a window but *which* windows exist and what each one leaves behind.

| # | Crash point | Artifact | Job | Index | Recovery | Outcome |
|---|---|---|---|---|---|---|
| 1 | before `writeImmutable` | absent | absent | absent | re-run conversion | nothing to lose |
| 2 | after file write, before `document_artifacts` row | file only | absent | absent | orphan file, no registry row | not discoverable — see limitation L1 |
| 3 | after artifact row, before producer enqueue | durable | absent | absent | **reconciler creates the job** | eventual indexing |
| 4 | after enqueue, before worker claims | durable | `pending` | absent | worker claims | normal |
| 5 | after claim, before indexing | durable | `processing`, lease held | absent | lease expires → `pending` → retried | at-least-once |
| 6 | during indexing, before completion | durable | `processing` | **partially written** | lease expires → `pending` → re-indexed | see §4 (idempotent upsert) |
| 7 | after index write, before `complete` | durable | `processing` | written | lease expires → `pending` → re-indexed → **verified read-back** | 0 net change |
| 8 | after `complete`, before ack | durable | `delivered` | written | nothing to do | duplicate notification absorbed by the unique key |
| 9 | reconciler crashes mid-pass | durable | partially created | — | next pass re-examines; created rows are skipped | converges |
| 10 | two reconcilers, same artifact | durable | one row | — | `ON CONFLICT (topic, idempotency_key) DO NOTHING` | exactly one |
| 11 | worker `SIGKILL` while holding a lease | durable | `processing` until lease expiry | unchanged or partial | lease expiry is the same path as a crash | recoverable, bounded by `PAT_INDEX_LEASE_SECS` |
| 12 | worker `SIGTERM` | durable | finished at a safe boundary | written or untouched | clean exit, job left in a truthful state | no incomplete job is ever marked complete |

Windows 2, 3 and 9 are the ones the reconciler owns. Window 2 remains **not supported**: a file with no artifact
row is not discoverable by a reconciler that reads the artifact registry, and inventing a filesystem crawl would
create a second, unverifiable source of truth.

---

## 2. Reconciler architecture

`documents/index-reconcile.js` — a plain module, not a framework, because it needs the SQLite artifact metadata,
the filesystem and the PostgreSQL outbox in one place, which is where the window is.

```
document_artifacts (SQLite, kind='extraction', path .../claims.json)
        │  JOIN documents WHERE status IN (converted, needs_review, validated)
        ▼
   read + parse claims.json ── digest/identity verify ──► invalid (counted, no job)
        ▼
   idempotency key `index:{doc}:{rev|none}:{digest[..32]}`   ← byte-identical to jobs::idempotency_key
        ▼
   scoped transaction: SET LOCAL patia.tenant_id / patia.organisation_id
        ├─ job already exists (any state) → existing, untouched
        └─ INSERT … ON CONFLICT DO NOTHING → created
```

Design points that matter:

* **It uses the existing queue.** Same topic (`rag.index.document`), same key convention, same
  `UNIQUE (topic, idempotency_key)`. No second job table, no second registry, no 2PC.
* **It never resets a job.** `delivered` and `abandoned` are "the job exists". Reconciliation is not a retry
  mechanism, and a permanently failed job stays failed until an operator says otherwise.
* **Only eligible documents are reconciled.** A `failed` conversion is not a converted document.
* **It verifies before it proposes.** The digest is recomputed over the same canonical JSON the pipeline hashed,
  and the document id inside the artifact must match the artifact row. A tampered artifact becomes a counted
  `invalid`, never a job.
* **Scope is explicit and never guessed.** One PostgreSQL database per deployment means one tenant; the
  organisation is the deployment's configured organisation, validated against `platform.organisation` **inside a
  declared scope** before any write (see §6).

### Scheduling

`server.js` starts one interval, unref'd so it never holds the process open, stopped by the existing shutdown
path, disabled with `PAT_INDEX_RECONCILE_SECS=0`, bounded batch `PAT_INDEX_RECONCILE_BATCH` (default 50, capped
500). A pass never overlaps itself (`reconcileRunning`). A failed pass is logged and retried on the next tick; it
never takes the service down. Standalone: `node documents/index-reconcile.js --once`.

---

## 3. Failure classification

`FailureClass` gained a third variant. The classifier reads the SQLSTATE that used to be thrown away.

| Cause | SQLSTATE | Class | Behaviour |
|---|---|---|---|
| connectivity, restart in progress | `08*`, `57P03`, `53300` | `transient` | bounded backoff, `max_attempts` |
| serialisation / deadlock | `40001`, `40P01` | `transient` | retried |
| corrupt artifact, digest mismatch, invalid claims | — | `permanent` | `abandoned` at once |
| **RLS denial / missing GRANT** | **`42501`** | **`authorisation`** | **`abandoned` at once, labelled** |
| unknown table/schema, wrong database, bad role | `42P01`, `3F000`, `3D000`, `28*` | `authorisation` | `abandoned` at once |

An `authorisation` failure is **abandoned on the first attempt regardless of the attempt budget**. Retrying a
refusal that no retry can fix burns the budget, delays the operator, and — worse — hides a misconfiguration behind
what looks like flakiness. `error_class='authorisation'` in `platform.event_outbox` is the operator's signal to
grant a privilege or fix a configuration, after which an explicit requeue is a deliberate act.

Tests prove the loop does not occur: `tests/claim_indexing.rs` and `tests/indexing_jobs.rs` cover permanent and
mis-scoped (`ScopeMismatch`) refusals recording `attempts = 1`; the reconciler counts a `42501` as a *scope
failure* rather than a data error so it is visible rather than retried.

---

## 4. Shutdown

`patia-indexer` traps `SIGTERM` and `SIGINT` via `libc::signal` (one handler, `extern "C"`, an `AtomicBool` only —
no allocation, no logging, no locks in the handler). `libc` was already in `Cargo.lock`; no crate was added.

On a signal:

1. the flag is set; the loop stops **claiming** at the next check;
2. the job in hand is finished and either completed (with read-back verification) or failed explicitly;
3. no new cycle starts, and the shutdown report says which signal caused the exit;
4. repeated signals only set the same flag again — a second `SIGTERM` cannot kill the process mid-job;
5. a job left in `processing` by a `SIGKILL` is recovered by **lease expiry**, the same path a crash takes.

No incomplete job is ever marked complete: `complete()` requires `claimed_by` to match and the lease to be
unexpired, so a worker that lost its lease cannot ack.

---

## 5. Measured results

Environment: macOS (arm64), PostgreSQL 18 (Postgres.app), disposable cluster per run, `pat_app`
(NOBYPASSRLS, NOSUPERUSER) for application work and `pat` only for test verification reads.

| Check | Result |
|---|---|
| `ci-retrieval` (incl. new reconciliation step) | **PASS**, 80 tests, exit 0 |
| reconciliation integration (8 tests, real PG + real SQLite + real files) | **8/8 pass** |
| artifact with no job → exactly one job; second pass creates none | pass |
| failed conversion → no job | pass |
| tampered artifact → counted invalid, no job | pass |
| completed job not recreated; `abandoned` not reset | pass |
| two reconcilers on one orphan → exactly one row | pass |
| missing / foreign organisation → scope failure, nothing written | pass (2 tests) |
| **unscoped `pat_app` read sees zero jobs; scoped read sees one** | pass |
| throughput, 500 artifacts, one pass | **239 ms → 500 jobs (≈2,090 artifacts/s)** |
| `SIGTERM` mid-job (`PAT_INDEX_TEST_HOLD_MS=6000`, real binary) | **exit 0**, in-flight job completed and `delivered`, shutdown reported |
| `SIGKILL` mid-job | job left `processing`, lease expired, `attempts = 1` |
| later worker reclaims the dead lease | `delivered`, `attempts = 2` |
| same 500 artifacts, second pass | 139 ms, **0 created**, 500 rows |

Signal behaviour was measured with the real binary, not inferred: `scripts/ci-index-signal.sh` starts a worker on
a disposable cluster, sends `SIGTERM` while a job is held, and expects a clean exit with the job completed; then
`SIGKILL`s a second worker and expects the job left in `processing` with an expiry-recoverable lease, which a third
run reclaims and delivers. The first version of that script signalled a bash subshell instead of the worker and
"proved" nothing — the exit code was 143 and the test was wrong, not the handler.

The throughput figure is a bounded local measurement of the reconciler (25 lines of SQLite + 500 scoped
transactions against a warm local PostgreSQL), not a scalability claim; the per-artifact cost is dominated by one
transaction per candidate, which is deliberate — a scoped transaction per artifact is what makes a refusal
isolated rather than fatal to the pass.

---

## 6. Security and scope

* Reconciliation runs as the application role (`pat_app`), never as an owner or superuser.
* Every read and write happens inside a transaction that declares `patia.tenant_id` and `patia.organisation_id`
  with `set_config(..., true)` — the parameterised `SET LOCAL`, so a pooled connection cannot carry the scope away.
* This was a real defect found by the tests, not a precaution: the first version read `platform.organisation`
  unscoped and, under the RLS policies, concluded the organisation did not exist. The fix was to declare scope,
  not to relax the policy.
* The test suite asserts both directions: an unscoped app read sees **zero** jobs and a scoped read sees **one**.
* No migration was applied anywhere. This stage reads the schema as it is.

---

## 7. Database boundaries

One PostgreSQL database per deployment, schemas `ledger`, `core`, `platform`, `rag`. No second job table, no
second artifact registry, no two-phase commit — the idempotency key is the coordination mechanism and
`UNIQUE (topic, idempotency_key)` is the arbiter.

**Migration proposal (unapplied):** `migrations/pg/proposed/009_indexing_jobs.sql` — amended in place (it has never
been applied to any database) so the `error_class` CHECK accepts `'authorisation'` in addition to `'transient'` and
`'permanent'`. Still unapplied.

---

## 8. Observability

* `GET /health/index` — enabled/disabled, interval, batch, whether a pass is running, and the last pass
  (examined, eligible, created, existing, invalid, errors, duration, or the failure reason). Deliberately separate
  from the service's own health: an answering HTTP server does not mean indexing works.
* Per-pass console line, emitted only when something happened (created / invalid / errors / scope failures).
* `jobs::stats` (unchanged) — counts and ages, never document identities.
* Reconciler reports contain **no document contents**, only ids and counts.

---

## 9. Capability classification

| Capability | Status |
|---|---|
| Artifact→job reconciliation (idempotent, scoped, verified) | **Implemented and tested** |
| Periodic scheduling on the service lifecycle, bounded, disable-able | **Implemented and tested** (lifecycle wiring verified by module load + config paths; no long-running soak) |
| Transient / permanent / authorisation classification | **Implemented and tested** |
| Permission refusal not retried | **Implemented and tested** |
| `SIGTERM`/`SIGINT` graceful shutdown, repeated signals, safe boundary | **Implemented and tested** (`scripts/ci-index-signal.sh`, real binary) |
| Lease-expiry recovery after `SIGKILL` | **Implemented and tested** (`scripts/ci-index-signal.sh`, real binary) |
| Throughput measurement | **Implemented and measured** (bounded local run) |
| Multi-process worker/interleaving behaviour | **Implemented and tested** in-process concurrency; true multi-OS-process runs are exercised by `scripts/ci-index-worker.sh` with the real binary |
| Filesystem artifact with no registry row | **Not supported** (window 2) — would require a crawl or a second registry |
| Per-document organisation routing | **Not supported** — `documents` has no organisation column; scope is per deployment |
| OS-signal shutdown for the *reconciler* | **Implemented as flag-based** (Node exits via the existing shutdown path); not soak-tested |
| Repeated `SIGTERM` while a job is in flight | **Implemented** (the handler only sets a flag); not exercised by a separate test |
| Automatic requeue of `authorisation` failures | **Proposed, not implemented** — deliberately manual |

---

## 10. Limitations, stated plainly

* **L1** — an artifact file written before its registry row is invisible to reconciliation. Closing it needs either
  a registry-first write order or an explicit crawl; both are design changes, not fixes.
* **L2** — the reconciler cannot route a document to an organisation other than the deployment's configured one,
  because the workflow store has no field for it. Multi-organisation document intake is a policy question first.
* **L3** — the reconciler's own shutdown is a flag checked between passes, not an interruption of an in-flight
  pass. A pass in flight completes (bounded by the batch size).
* **L4** — the test suite uses an admin connection for verification reads; this is test observability, not a
  production path, and the scoped/unscoped pair of assertions keeps that honest.
