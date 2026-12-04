# PPR recovery capability map

The question: what does the Rust Platform Runtime **already** provide for recovery, and what do individual
services do for themselves? Verified against source; no capability credited from documentation.

---

## 1. Capability map

| Capability | Status | Evidence |
|---|---|---|
| Central recovery coordination | **NOT IMPLEMENTED** | no module, table or function mentions recovery outside the document pipeline |
| Database lifecycle management | **PARTIALLY IMPLEMENTED** | `PlatformRuntime::new(dsn)` connects; `Database::connect` (`crates/patia-persistence/src/lib.rs:57`). No create/migrate/verify/retire lifecycle. |
| Database connection registry | **NOT IMPLEMENTED** | each consumer connects its own: `patia-runtime` (`runtime.rs:101`), `patia-api` (`server.rs:56` pool), `patia-accounting` CLI (`main.rs:30`). Four independent connection points, no registry. |
| Database health monitoring | **PARTIALLY IMPLEMENTED** | `GET /health` reports `database.reachable`, `ledger_chain.ok`, uptime, connections served (`crates/patia-api/src/server.rs`, `fn health`). It is on-demand, not monitored; no thresholds, no alerting, no degraded state. |
| Backup scheduling / orchestration | **NOT IMPLEMENTED** | grep: no `pg_dump`/`pg_basebackup` anywhere |
| Restore orchestration | **NOT IMPLEMENTED** | grep: no `pg_restore`, no restore path |
| Recovery state tracking | **NOT IMPLEMENTED** | no table; `platform.audit_event` records actions, not states |
| Dependency-aware service startup | **NOT IMPLEMENTED** | `scripts/start.sh` starts processes in a fixed order with `sleep`; no readiness dependency (`platform.module_registry` exists in `002_platform.sql:112` and is unused) |
| Retry / idempotency management | **PARTIALLY IMPLEMENTED** | ledger: `uq_events_source_ref_type` (`schema.sql:95`) makes a repeat post fail; outbox: `UNIQUE (topic, idempotency_key)` (`002_platform.sql:184`); `IdempotencyKey` type exists and has **no consumer**. No retry loop anywhere: grep for `40001`/`40P01`/serialization retry returns nothing. |
| Recovery after partial failures | **PARTIALLY IMPLEMENTED** | transactions roll back cleanly (`Database::transaction`, `scoped`); document intake requeues on boot (`documents/pipeline.js`); no cross-store recovery (SQLite proposal + PG posting are separate commits) |
| Recovery audit events | **PARTIALLY IMPLEMENTED** | `patia_audit::record` writes hash-chained events for config activation (`runtime.rs`, action `config.activated`) and RAG promotion/rollback (`crates/patia-retrieval/src/promotion.rs`). No recovery event exists because no recovery action exists. |
| Recovery approval/authorisation | **NOT IMPLEMENTED** | `Permission` has no recovery verb (`crates/patia-runtime/src/permissions.rs`); nothing to approve |
| Restore validation (chain after restore) | **PARTIALLY IMPLEMENTED** | `verify_audit_chain` and `ledger.verify_chain()` could validate a restore, and are not wired to one |

---

## 2. What is genuinely centralised

Three things, and only three:

1. **`ExecutionContext` + `AccessScope` + policy** (`crates/patia-runtime/src/{context,policy}.rs`) — identity
   and authority are decided in one place and passed down.
2. **Scoped transactions** (`crates/patia-persistence/src/scoped.rs`) — the tenant/organisation declaration is
   a type, not a convention.
3. **Hash-chained audit** (`crates/patia-audit`) — one writer, one canonical payload, one chain per tenant.

Recovery is **not** on that list. There is no recovery object in the runtime, and the runtime has no notion of
a database being unavailable other than returning `DbError`.

## 3. What services do for themselves

| Service | Its own recovery behaviour |
|---|---|
| Document pipeline (JS) | requeues interrupted conversions on `setup()`; `tests/recovery.test.js` (7 tests) |
| Mail intake (JS) | leaves a message pending when attachment processing fails so a retry reprocesses it (`mail/intake.js:186`) |
| Ledger (JS + Rust) | transaction rollback; idempotency by `source_ref`; immutability triggers |
| `patia-api` | refuses a posting with `503` when the database is unreachable, and reports it in `/health` |
| RAG promotion | refuses to promote without a held-out eval run; writes the audit event in the same transaction |

Each is defensible in isolation. Together they are **seven independent answers to "what happens if this step
fails"**, with no shared notion of a recovery point, and no way to ask the platform "is the data consistent
right now?" beyond two chain verifiers.

## 4. Minimal gaps to close in PPR (recommendation, not authorised work)

1. A **recovery state row** (`platform.recovery_state`: scope, state, since, actor, reason) — the state
   machine in `DATABASE_ENGINE_COMPARISON.md` §5 is data, not code.
2. **`Permission::Recover`** plus policy wiring, so a restore is authorised like a promotion.
3. An **outbox consumer** — the table exists and nothing reads it, which is the whole mechanism a
   multi-database design would need.
4. A **readiness probe** beside `/health` that distinguishes "database unreachable" from "chain broken" from
   "index missing", so a supervisor can act on it.

None of these is required for a single-database deployment to be *correct*; all of them are required before
the platform can be *recovered*.
