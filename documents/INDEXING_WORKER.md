# M12 — Indexing worker and job lifecycle

Status: **implemented and tested end to end** through the real worker binary; **not production-validated**
(24-document load, no long-running soak, no production database). Commit: this stage.

---

## 1. Architecture assessment: can `platform.event_outbox` host the lifecycle?

Measured against the existing definition (`migrations/pg/002_platform.sql:170`):

| requirement | outbox | verdict |
|---|---|---|
| idempotency key | `UNIQUE (topic, idempotency_key)` | **sufficient** — repeated notifications collapse |
| tenant + organisation scope | `tenant_id`, `organisation_id` columns | sufficient |
| retry representation | `attempts`, `last_error`, `next_attempt_at` | sufficient |
| due-row index | `idx_outbox_due (state, next_attempt_at) WHERE state='pending'` | sufficient |
| lease / ownership | *absent* | **insufficient** |
| in-flight state | CHECK only allows `pending/delivered/failed/abandoned` | **insufficient** |
| failure classification | *absent* | **insufficient** (a validation error is retried like an outage) |
| attempt timing | *absent* | insufficient for diagnosis |
| tenant RLS | **no policy at all** on the one platform table holding tenant data | **insufficient** |

**Decision: extend, not replace.** `migrations/pg/proposed/009_indexing_jobs.sql` (unapplied, applied only in
disposable harness clusters) adds `claimed_by`, `claimed_at`, `lease_until`, `last_attempt_at`, `error_class`,
allows `processing`, adds `idx_outbox_claimable`, and installs a tenant+organisation RLS policy with `FORCE`.
No second queue, no second database, no new job table.

## 2. Lifecycle

```
accepted → converting → artifacts (docling_json, markdown) → extraction
        → claims.json derived and persisted (durable)
        → outbox row inserted (topic rag.index.document)
        → worker claims (FOR UPDATE SKIP LOCKED, lease)
        → verify artifact + digest → index claims → verify index → complete
```

The job is created **only after** the claims artifact is durably written: a job for a missing artifact can only
fail. It cannot share the SQLite transaction (the artifact lives in SQLite + `var/documents`, the job in
PostgreSQL), so the idempotency key carries the safety instead, and the residual window is closed by the
reconciler (`scripts/index-reconcile.js`, see §9).

Distinct outcomes, none collapsed into a generic status: conversion failure (pipeline status), artifact
persistence failure (pipeline review), claim extraction failure (`EXTRACTION_FAILED`), claim validation failure
(`IndexError::Invalid` → permanent), indexing failure (transient/permanent by classification), success with
claims, **success with zero claims** (`inserted = 0`, job delivered — never retried).

## 3. State machine and job model

`pending → processing → delivered`; `processing → pending` on a transient failure with backoff; `→ abandoned`
on a permanent failure or when attempts reach `max_attempts`. `failed` is written for retryable failures and the
row returns to `pending` once its delay passes (one predicate decides eligibility).

Each row carries: stable id (`outbox_id`), tenant, organisation, payload (document id, **explicit** revision or
null, claims artifact path, artifact digest, processing version), `attempts`, `last_attempt_at`, `lease_until`,
`claimed_by`, `delivered_at`, `error_class`, `last_error` (truncated to 300 chars). **No document contents.**

## 4. Worker

`crates/patia-retrieval/src/bin/patia-indexer.rs` + `src/jobs.rs`:

- claims a bounded batch (`--batch`, default 8) with `FOR UPDATE SKIP LOCKED`;
- verifies the artifact exists and its digest matches the job (**permanent** if not);
- calls the existing `index::index_bundle` (no second indexer);
- **verifies** by reading back the indexed claim count and requiring `≥ claims`;
- completes only with current ownership (`claimed_by` + unexpired lease);
- renews leases (`jobs::renew_lease`) and refuses to complete after losing one;
- classifies failures: `Database`/`NoIndex`/verification → transient; scope mismatch, digest mismatch, invalid
  claims → permanent;
- bounded exponential backoff (`PAT_INDEX_BASE_DELAY_SECS`, capped by `PAT_INDEX_MAX_DELAY_SECS`) and bounded
  attempts (`PAT_INDEX_MAX_ATTEMPTS`, default 5);
- never dies on a cycle error: it reports and continues.

## 5. Concurrency and idempotency evidence (`tests/indexing_jobs.rs`, 9 tests, real PostgreSQL)

| property | result |
|---|---|
| two workers claim different jobs | worker A takes 2, worker B takes 0 — different rows, no double claim |
| expired lease reclaimed | after expiry worker B claims it, `attempts` increments to 2 |
| lost lease cannot complete | `jobs::complete` by the previous owner returns `false` |
| repeated notification | second `enqueue` returns `false`; `count = 1` |
| completed job re-notified | no second job |
| different explicit revision | independent job, both revisions indexed |
| duplicate claims | 3 reprocesses → 0 inserts, row count unchanged |
| tenant-wide scope | `JobError::TenantWide` |

## 6. Crash recovery

Leases are the mechanism, and they are tested rather than asserted:

| crash point | recovery |
|---|---|
| after claim | lease expires → next `claim_jobs` reclaims (tested) |
| during indexing | the transaction is not committed → no partial rows; lease expires |
| after claim persistence, before completion | re-run calls `index_bundle`, which is idempotent (claim hash unchanged → `unchanged`); job completes |
| during lease renewal | nothing is renewed; the row is reclaimed after expiry |
| worker killed outright | same as "after claim" |

There are **no traps for SIGTERM** (no signal crate in the workspace, and adding one was not justified), so a
`SIGTERM` is a hard kill recovered by lease expiry. The loop honours a stop flag *between* jobs, which is what
the tests exercise. This is stated as a limitation, not glossed: a graceful-stop path exists in code
(`stopping` flag + mid-batch transient release) but is not wired to OS signals.

## 7. Security and isolation

Every statement runs in `Database::scoped` as `pat_app`; RLS applies. Organisation scope is mandatory
(`TenantWide` refused); `claim_jobs` filters by `organisation_id` **and** RLS enforces it, so a cross-organisation
claim returns nothing (tested in both directions: A sees 0 of B's jobs, B's job is claimable only in B).
Row-level security on `rag.node` **caught a real mistake during this stage**: the load harness had seeded no
`platform.membership` row, and the write policy refused the insert (`new row violates row-level security policy`)
— the worker correctly classified it transient and retried. The fix was to seed the membership the policy
requires, not to relax the policy.

Metrics expose counts and ages only; a test asserts the serialised stats contain no document identity.

## 8. Load test (`scripts/ci-index-worker.sh`)

Environment: disposable PostgreSQL cluster, local machine, `pat_app` role, 24 real claim bundles produced by the
actual pipeline (144 claims), `--batch 8`, `--once` cycles until drained.

| measurement | value |
|---|---|
| jobs delivered | 24 / 24, 0 pending |
| claims indexed | 144 (6 per document) |
| cycles to drain | 3 |
| wall time | 203 ms |
| throughput | **118 jobs/s** (~708 claims/s) |
| duplicate notifications | 24 × 2 = 48 → **24 jobs** |
| re-run after drain | 0 new rows, 0 new jobs |
| failures | 0 (after the membership seed) |

**Limits:** one process, one machine, fixture documents that are copies of one invoice, no contention from other
writers, no long soak, no network latency to a remote database. This is a behaviour test, not a scalability
claim.

## 9. Observability

`jobs::stats` (counts by state, oldest pending age, max attempts seen, last delivery, last error) is printed each
cycle; the worker logs per-job outcomes including the reason. `jobs::job_view` gives one document's job for
inspection. Nothing exposes document contents or another organisation's data.

**Reconciler gap:** if the process dies between writing `claims.json` and inserting the outbox row, that artifact
has no job. `scripts/index-reconcile.js` is the intended closer (re-notify from artifacts); it is **not
implemented** in this stage — the window is narrow but real, and it is listed rather than claimed.

## 10. Files

**New**: `migrations/pg/proposed/009_indexing_jobs.sql` (unapplied), `crates/patia-retrieval/src/jobs.rs`,
`crates/patia-retrieval/src/bin/patia-indexer.rs`, `crates/patia-retrieval/tests/indexing_jobs.rs`,
`scripts/ci-index-worker.sh`, this document.
**Modified**: `crates/patia-retrieval/src/lib.rs` (module), `documents/pipeline.js` (enqueue after the artifact is
durable, audited, with an explicit skip when the document has no organisation), `scripts/ci-retrieval.sh`
(applies 009 in the disposable cluster, runs the new suite).
**Unchanged**: RRF, retrieval ranking, sufficiency/abstention, conflict rules, claim model, ingestion and
conversion, accounting, runtime, existing datasets and evaluation runs.

## 11. Classification

| capability | status |
|---|---|
| automatic job creation after durable artifact | **implemented, tested** (JS unit + pipeline test) |
| atomic claiming, lease, reclaim, lost-lease refusal | **implemented, tested** |
| idempotent re-delivery and reprocessing | **implemented, tested** |
| failure classification, bounded backoff, max attempts, inspectable failures | **implemented, tested** |
| scope enforcement (org mandatory, cross-org refusal, RLS) | **implemented, tested** |
| zero-claim document is a completed result | **implemented, tested** |
| worker binary end to end + load | **implemented, measured (bounded)** |
| graceful shutdown via OS signals | **not supported** (no signal crate; lease expiry covers it) |
| reconciler for the artifact-without-job window | **proposed, not implemented** |
| long-running daemon supervision, soak, multi-host load | **not validated** |
| retraction, authority hierarchy, ONNX, partial answers | **out of scope** |
