# Database transaction boundaries

What the implementation actually does, per operation, with the transaction that contains it.

---

## 1. The primitive

```rust
// crates/patia-persistence/src/lib.rs:71
pub fn transaction<T, F>(&mut self, f: F) -> Result<T>   // commit on Ok, explicit rollback on Err
// crates/patia-persistence/src/scoped.rs
pub fn scoped<T, E, F>(&mut self, scope: &Scope, f: F)   // + set_config('patia.tenant_id'|'organisation_id'|'user_id', …, is_local => true)
```

* `set_config(..., is_local => true)` is transaction-local: it dies at `COMMIT`/`ROLLBACK`, so a pooled
  connection cannot carry a tenant into the next request. **IMPLEMENTED AND VERIFIED** —
  `crates/patia-persistence/src/scoped.rs` tests (`the_scope_dies_at_commit_so_a_pooled_connection_cannot_leak_it`,
  `one_transaction_cannot_change_tenant`), and `tests/tenant-isolation.test.js` (15 tests) including a
  25-round concurrent A/B run.
* **Isolation level:** never set. Measured `default_transaction_isolation = read committed` on the live
  cluster; grep for `SET TRANSACTION`/`ISOLATION LEVEL`/`SERIALIZABLE` → **none**.
* **Nested transactions / savepoints:** absent (grep: no `SAVEPOINT`). A failed inner step aborts the outer
  transaction.
* **Deadlock / serialization retry:** absent (grep for `40001`, `40P01`, `deadlock` → no handler). A
  serialization failure surfaces as an error to the caller.

## 2. Boundaries per operation

| Operation | Transaction | Tables written | Atomic? |
|---|---|---|---|
| Journal entry | one (`postJournalEntry`) | `ledger.events`, `ledger.entries` (+ chain via trigger) | ✅ |
| Invoice / payment / reversal | one per operation | `ledger.*`, `core.documents` (JSONB operation) | ✅ |
| **Stock movement** | **one** | `core.stock_movements`, `core.batches`, `core.movement_batch_consumption`, `ledger.events`, `ledger.entries`, `core.followups`, `UPDATE core.stock_movements` | ✅ **across `core` and `ledger`** |
| FX boundary posting | one | `ledger.entries` (8 measurement columns) | ✅ |
| Proposal → approval | proposal in SQLite; posting in PG on approval | `ledger_proposals` (SQLite) then `ledger.*` (PG) | ❌ **two stores, two commits** |
| Document intake → proposal | SQLite only | `documents`, `document_*`, `ledger_proposals` | ✅ within SQLite |
| Config activation (PPR) | one scoped | `platform.audit_event` + in-memory snapshot swap | ✅ (audit before swap) |
| RAG promotion | one scoped | `rag.index_version` + `platform.audit_event` | ✅ |
| RAG retrieval | one scoped, read-only | none | ✅ |

**The important answer: one atomic transaction across multiple *schemas* in the same database is already
used in production paths** (`core` + `ledger` in one movement; `rag` + `platform` in one promotion). That is
a property of the code as written, exercised by `tests/pg-posting-core.test.js` (17, incl. FIFO consumption),
`tests/fx-boundary.test.js` (13) and the conformance gate.

## 3. Cross-database reality

PostgreSQL has no cross-database transaction — a transaction is bound to one database, full stop. With two
databases you get, at best:

* two commits, ordered by application code (what the SQLite↔PG boundary already does today), and
* a window in which the first committed and the second did not.

The ledger already defends against the dangerous direction of that window: `uq_events_source_ref_type`
(`schema.sql:95`) makes a second posting for the same `source_ref` fail, so a retry after a crash cannot
double-post — **IMPLEMENTED AND VERIFIED** (contract test "H10: the same source reference must not post twice",
and live: a duplicate `C-005` in the conformance corpus is refused).

The opposite direction — inventory moved, ledger not posted — has no guard: a `core.stock_movements` row can
exist with `ledger_event_id IS NULL` if the process dies between the insert and the update. That is within
one transaction in the current code (so it cannot happen), but it *would* happen if movements and postings
were split across databases. Worth stating plainly, because it is the argument against splitting them.

## 4. Limitations to record

1. No retry policy: a deadlock or serialization failure is a user-visible error, not a retried operation.
   Acceptable at the current concurrency (single backend, `pat_app`), not at higher load.
2. No savepoints: a partially failed multi-step handler aborts everything and the caller must retry the whole
   operation — which is safe only because of idempotency keys.
3. `IdempotencyKey` is a type with no storage and no consumer; the *real* idempotency is the unique index on
   the ledger and the outbox's unique constraint.
