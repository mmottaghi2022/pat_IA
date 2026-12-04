# Recovery architecture audit — what exists, verified against code

**Scope:** read-only inspection. Nothing was created, migrated, restored or activated.
**Method:** grep across `*.sh|*.js|*.rs|*.sql`, reading the named files, reading live cluster settings with
`SHOW`/`pg_settings`, and reading the tests that claim each property. **No capability is credited on the
strength of a comment or a README line.**

---

## 1. Headline

| Area | Status |
|---|---|
| PostgreSQL backup, WAL archiving, PITR, restore testing | **NOT IMPLEMENTED** (no code, no script, no configuration) |
| SQLite backup/restore | **NOT IMPLEMENTED** (`pat.db` is a file; nothing copies or verifies it) |
| Recovery manifests, snapshots, checkpoints, orchestration | **NOT IMPLEMENTED** |
| Document-ingestion crash recovery (requeue on boot) | **IMPLEMENTED AND VERIFIED** — `tests/recovery.test.js`, 7 tests |
| Ledger immutability + integrity verification | **IMPLEMENTED AND VERIFIED** — triggers + `ledger.verify_chain()` + contract tests |
| Migration recovery (SQLite) | **IMPLEMENTED AND VERIFIED** — one transaction per migration, `user_version` guard |
| Migration recovery (PostgreSQL) | **PARTIALLY IMPLEMENTED** — stops on error, but no per-file transaction (see §5) |
| Recovery state machine | **NOT IMPLEMENTED** |
| Recovery audit events | **PARTIALLY IMPLEMENTED** — `platform.audit_event` exists and is hash-chained; only config activation and RAG promotion write to it |
| Recovery approval/authorisation controls | **NOT IMPLEMENTED** (no recovery action exists to authorise) |

---

## 2. Evidence for each capability

### 2.1 PostgreSQL backup / WAL / PITR — NOT IMPLEMENTED

```
$ grep -rliE "pg_dump|pg_basebackup|pg_restore|archive_mode|restore_command|point.in.time|pitr" \
        --include="*.sh" --include="*.js" --include="*.rs" --include="*.sql" .   →   (no files)
```

Live cluster (`:5432`, read via `pg_settings`):

| Setting | Value | Consequence |
|---|---|---|
| `wal_level` | `replica` | WAL is sufficient for a physical base backup |
| `archive_mode` | **`off`** | **no WAL archiving → no point-in-time recovery** |
| `archive_command` | `(disabled)` | same |
| `max_prepared_transactions` | **`0`** | two-phase commit is **disabled** (see `DATABASE_ENGINE_COMPARISON.md` §3) |
| `default_transaction_isolation` | `read committed` | never overridden anywhere (grep: no `SET TRANSACTION`/`ISOLATION LEVEL` in any file) |
| `pg_prepared_xacts` | 0 rows | nothing prepared, and nothing could be |
| replication slots | 0 | no standby |

`scripts/ci-postgres.sh`, `pg-runtime-check.sh`, `ci-isolation.sh`, `ci-retrieval.sh` create throwaway
clusters; **none of them is a backup, and none restores one**. `scripts/ci-cleanup.sh` *deletes* clusters.

### 2.2 Document lifecycle recovery — IMPLEMENTED AND VERIFIED (different thing)

`tests/recovery.test.js` is real and thorough, and it is about **documents, not databases**:

| Test | Property |
|---|---|
| "a document queued when the process died is converted on the next boot" | startup recovery of an intake queue |
| "a conversion abandoned mid-flight is requeued and finished" | crash recovery of a long operation |
| "a conversion that is genuinely in flight is not reaped" | the reaper does not steal live work |
| "an upload interrupted before its original was registered fails loudly" | partial write is detected, not silently accepted |
| "recovery is idempotent — a second call changes nothing" | re-running recovery is safe |
| "setup() reports recovery in its return value" | recovery is observable |
| "a queued document with no original artifact fails cleanly" | corrupt state is reported |

Source: `documents/pipeline.js` (`setup({migrate, watch})` performs the requeue), `documents/intake.js`.
This is genuine crash recovery — for one subsystem, in SQLite + the filesystem. It is not database
recovery and does not survive losing `pat.db`.

### 2.3 Integrity verification — IMPLEMENTED AND VERIFIED

| Mechanism | File | Test |
|---|---|---|
| Event content hash + chain append under an advisory lock | `schema.sql:303` (`compute_event_hash`), `schema.sql:333` (`append_chain`) | `tests/pg-posting-contract.test.js` — "H8: the event hash must be computed over the entry content", "H8: a chain verifier must exist" |
| Chain verification (SQL) | `migrations/upgrades/001_wave3_invariants.sql:143` (`ledger.verify_chain()`) | same file, plus `ledger.verify_chain()` called by `crates/patia-api/src/server.rs:282` |
| Chain verification (Rust over `platform.audit_event`) | `crates/patia-runtime/src/runtime.rs:242` (`verify_audit_chain`) | `crates/patia-runtime/tests/platform_runtime.rs` — "the audit chain verifies and a second activation extends it" |
| Per-currency balance | `schema.sql:209` (`check_event_balance`) | "H7: a cross-currency event must not be accepted" |
| Document hashes | `documents.sha256`, `documents/auditfile.js` (export with hashes) | `tests/house-secretary.test.js`, `tests/retention.test.js` |

**What integrity verification is not:** it detects a modified chain after a restore; it does not tell you
*when* the restore point was, and it cannot detect a restore that silently lost the tail — because the
truncated chain is still internally consistent. That is a backup-manifest problem, not a hash problem.

### 2.4 Recovery checkpoints / orchestration / state machine — NOT IMPLEMENTED

No table, module or script records "a backup was taken", "a restore is in progress", or "the system is in
recovery". `platform.event_outbox` (`migrations/pg/002_platform.sql:170`) is the closest durable-work table
and it has **no producer and no consumer**:

```
$ grep -rn "INSERT INTO platform.event_outbox|FROM platform.event_outbox" --include=*.js --include=*.rs .  →  (none)
```

### 2.5 Rollback / disaster recovery — NOT IMPLEMENTED

No rollback path for a PostgreSQL migration exists. The only documented reversal is in
`documents/M12_P0A_REPORT.md` §4: `ALTER TABLE … NO FORCE ROW LEVEL SECURITY` + `DROP ROLE pat_app` —
an RLS rollback, not a schema or data rollback.

---

## 3. Where each capability actually lives

| Capability | Implementation | Crate / module |
|---|---|---|
| Transaction primitive | `Database::transaction` (commit on Ok, explicit rollback on Err) | `crates/patia-persistence/src/lib.rs:71` |
| Scoped transaction | `Database::scoped` + `ScopedTransaction` (`set_config(..., is_local=>true)`) | `crates/patia-persistence/src/scoped.rs` |
| Audit chain write | `patia_audit::record` (`last_hash` + hash + insert, caller's transaction) | `crates/patia-audit/src/lib.rs` (writer section) |
| Chain verification | `verify_audit_chain` (Rust), `ledger.verify_chain()` (SQL) | runtime + migration 001 |
| Health reporting | `GET /health` (db reachable, chain ok, uptime, connections served) | `crates/patia-api/src/server.rs` (`fn health`) |
| Ledger immutability | `block_mutation`, `block_closed_event_entries` triggers | `schema.sql:261`, `schema.sql:402` |
| Idempotency (ledger) | `uq_events_source_ref_type` unique index | `schema.sql:95` |
| Idempotency (type only) | `IdempotencyKey` — **declared, never used** (`grep IdempotencyKey crates/` → only its own file) | `crates/patia-persistence/src/idempotency.rs` |
| Outbox | table + indexes only | `migrations/pg/002_platform.sql:170` |
| Document crash recovery | requeue on `setup()` | `documents/pipeline.js` |

---

## 4. Findings that matter for the database plan

1. **No database can be recovered today.** Losing `pat.db` loses the document workflow, the Xdoc catalogue,
   the mail archive, the procedures and the agent traces. Losing the PG cluster loses the ledger and the
   stock records. Neither has a backup, and WAL archiving is off, so neither can be restored to a point in
   time even from a filesystem snapshot of the live directory.
2. **`archive_mode=off` is the single highest-value setting to change** for a system that already keeps a
   hash chain: without WAL you can only restore to a file copy, which is exactly the case a chain cannot
   help with.
3. **Document crash recovery is a template worth copying for database recovery**: requeue + idempotency +
   "recovery is observable". The same three properties are what a recovery state machine needs.
4. **PG migrations are not run in a per-file transaction.** `scripts/*.sh` use `psql -f` with
   `ON_ERROR_STOP=1` but never `-1`; a failure halfway through `schema.sql` leaves a partial schema and no
   record of how far it got (0 of 12 scripts use `-1`). Not fatal — every object is `IF NOT EXISTS` — but it
   means "the migration failed" is not the same as "nothing was applied".
