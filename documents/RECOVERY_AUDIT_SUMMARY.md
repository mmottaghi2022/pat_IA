# Recovery audit — executive assessment

Read-only audit. Seven findings documents: `RECOVERY_ARCHITECTURE_AUDIT.md`,
`PPR_RECOVERY_CAPABILITY_MAP.md`, `DATABASE_TRANSACTION_BOUNDARIES.md`, `LEDGER_IMMUTABILITY_AND_RECOVERY.md`,
`DISASTER_RECOVERY_ASSESSMENT.md`, `MULTI_DATABASE_RECOVERY_DESIGN.md`, `DATABASE_ENGINE_COMPARISON.md`.
No database, migration, schema, code, configuration or service was changed.

---

## 1. What recovery capabilities already exist in PPR?

**Identity, scope and audit** — not recovery. The runtime provides `ExecutionContext` + `AccessScope` +
policy, transaction-scoped tenant isolation (`crates/patia-persistence/src/scoped.rs`), and a hash-chained
audit writer (`crates/patia-audit`). It has **no** backup, restore, recovery coordination, recovery state,
dependency-aware startup, retry policy, or connection registry. `GET /health` reports database reachability
and chain validity on demand — that is monitoring, not recovery.

One genuine recovery capability exists outside PPR: **document-ingestion crash recovery** (requeue on boot,
idempotent, observable) with 7 tests in `tests/recovery.test.js`. It is a template worth copying; it is not
database recovery.

## 2. Can PPR recover the current PostgreSQL and SQLite architecture?

**No.** Measured: no `pg_dump`/`pg_basebackup`/`pg_restore` anywhere in the repository; live cluster
`archive_mode = off`, `archive_command = (disabled)`, no replication slot, no backup destination, no
manifest, no restore path, no restore test. `pat.db` has no snapshot mechanism and `var/documents` (3 MB) has
no copy. **A lost `pat.db` loses the document workflow, Xdoc catalogue, mail archive, procedures and traces;
a lost PG data directory loses the ledger and stock.** Neither is recoverable today.

## 3. Is PostgreSQL sufficient for Pat_IA's transaction requirements?

**Yes, as one database.** The code already commits one transaction across `core` + `ledger` (movement,
batches, consumption, journal entry, follow-up) and across `rag` + `platform` (promotion + audit). PostgreSQL
gives every guarantee the platform relies on: per-currency balance triggers, append-only enforcement, hash
chain under an advisory lock, idempotency by unique index, and serializable isolation if a future feature
needs it. What it does **not** provide is cross-database atomicity — and the code never needs it today.

## 4. Which data must remain in one atomic PostgreSQL database?

`ledger` + `core` (stock, batches, parties, items) — because a stock movement and its posting are one commit
in the current handler, and splitting them would allow inventory moved with no ledger entry. That is the
single hard requirement. Audit and configuration can be in the same database or a second one (the audit
writer is already transactional with its subject where it matters); the RAG index is derived and can live
anywhere.

## 5. Does the existing platform support coordinated multi-database recovery?

**No.** No manifests, no coordinated recovery points, no cross-database reconciliation, no ordered restart.
The outbox table that such a design hinges on exists (`platform.event_outbox`, with a unique idempotency key
and due-row index) and has **no producer and no consumer** — measured. Option B is designed and not built;
option C is unavailable (`max_prepared_transactions = 0`) and has no coordinator.

## 6. Is two-phase commit implemented or justified?

**Not implemented, and not justified.** No `PREPARE TRANSACTION` in the code; the live cluster disables
prepared transactions (`max_prepared_transactions = 0`); there is no coordinator and no durable log of
prepared ids. The failure mode — an unresolved prepared transaction holding row locks until an operator
resolves it by hand — is worse for this platform than the eventual consistency an outbox would give.

## 7. What is missing for production-grade recovery?

1. **WAL archiving + a base backup** (`archive_mode = on`) — without it there is no restore point between
   file copies, and a hash chain cannot tell you what it lost.
2. **`pg_dump -Fc` on a schedule, restored and chain-verified automatically** — a backup that has never been
   restored is a hope.
3. **`pat.db` backup using the SQLite backup API** + `PRAGMA integrity_check`.
4. **`var/documents` copy + manifest**, cross-checked against `documents.sha256`.
5. **A backup credential and destination separate from the application DSN** (and the live cluster currently
   runs as a superuser, which also means the ledger's immutability triggers are not a defence against
   privilege).
6. **A recovery state machine** (proposed in `DATABASE_ENGINE_COMPARISON.md` §6) and `Permission::Recover`.
7. **The live ledger is unchained**: `core@:5432` has no `ledger.chain` (5 ledger tables, no chain), so
   `migrations/upgrades/001_wave3_invariants.sql` has never been applied there. This is the most urgent data
   gap, and it is a migration, not a backup.

## 8. Recommended database architecture, based on the implementation

**Two stores, one of them PostgreSQL, plus the filesystem:**

* `pat_core` — **one PostgreSQL database** containing `ledger`, `core` (stock/master data), workflow,
  and `platform` (identity, config, audit, outbox). This preserves the one property the code depends on:
  movement + posting commit together. Schemas provide the isolation; `004`–`006` already design the RLS.
* SQLite `pat.db` — the cognitive layer (intake, Xdoc catalogue, mail, procedures, traces), as documented in
  `DATA_STORES.md`.
* `var/documents` — artifacts.

Split `platform` out only when RLS must span more than one database; split `rag` only when its size justifies
it, and only with a documented rebuild procedure.

## 9. What must be completed before RAG ingestion and production activation?

| # | Item | Why it blocks |
|---|---|---|
| 1 | Backup + restore-tested procedure for PostgreSQL, SQLite and documents | ingesting documents into a system that cannot be restored multiplies what a failure destroys |
| 2 | `migrations/upgrades/001_wave3_invariants.sql` applied to the live ledger | a live ledger with no chain cannot be verified after any restore |
| 3 | The evaluation harness (Stage 6) producing held-out `rag.eval_run` rows | promotion is gated on measurements that nothing yet produces |
| 4 | An embedding-provider decision (local model, or lexical-only declared) | ingestion without it is lexical-only, and every packet says so |
| 5 | The outbox consumer, if any second database is introduced | otherwise a cross-database write has no recovery path |
| 6 | `Permission::Recover` + recovery state | a restore must be authorised and auditable, like a promotion |

---

## Status summary

| Capability | Status |
|---|---|
| Ledger immutability, chain, idempotency, per-currency balance | **IMPLEMENTED AND VERIFIED** |
| Document crash recovery (requeue) | **IMPLEMENTED AND VERIFIED** |
| Scoped transactions, tenant isolation | **IMPLEMENTED AND VERIFIED** |
| Audit writer + chain verification | **IMPLEMENTED AND VERIFIED** |
| Health reporting | **PARTIALLY IMPLEMENTED** (on demand, no thresholds) |
| Migration recovery (SQLite) | **IMPLEMENTED AND VERIFIED** |
| Migration recovery (PostgreSQL) | **PARTIALLY IMPLEMENTED** (no per-file transaction) |
| PPR recovery coordination / state / authorisation | **NOT IMPLEMENTED** |
| PostgreSQL backup / WAL / PITR | **NOT IMPLEMENTED** |
| SQLite / document-store backup | **NOT IMPLEMENTED** |
| Multi-database coordinated recovery | **NOT IMPLEMENTED** (outbox table only) |
| Two-phase commit | **NOT IMPLEMENTED / NOT JUSTIFIED** |
