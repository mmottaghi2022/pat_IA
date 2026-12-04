# Database engine and topology comparison

Question: one database, several databases with an outbox, or several databases with two-phase commit — for
*this* implementation, as measured.

---

## 1. What the code already proves

* **One transaction across schemas works and is used**: a stock movement writes `core.stock_movements`,
  `core.batches`, `core.movement_batch_consumption`, `ledger.events`, `ledger.entries` and `core.followups` in
  one transaction (`ledger/posting.js` `handleStockMovement`; Rust `crates/patia-accounting/src/stock.rs`).
  RAG promotion writes `rag.index_version` + `platform.audit_event` in one transaction
  (`crates/patia-retrieval/src/promotion.rs`).
* **No cross-database transaction is possible** — not a Pat_IA limitation, a PostgreSQL one.
* **Idempotency is already database-enforced** where it matters: `uq_events_source_ref_type` (`schema.sql:95`).
* **No retry, no savepoints, no 2PC coordinator** (grep: `PREPARE TRANSACTION` → none;
  `max_prepared_transactions = 0` on the live cluster).

---

## 2. Option A — one database, several schemas

| | |
|---|---|
| Consistency | single ACID transaction across all of it |
| Recovery | one backup, one restore, one recovery point |
| Isolation | schema-level `GRANT`s + RLS (already designed: `004`–`006`) |
| Complexity | lowest |
| Fit | **exactly what the code does today** |
| Risk | blast radius: one corrupted database is everything; mitigated only by backups that do not exist |

**Verdict: correct for now, and the only option that requires no new mechanism.**

## 3. Option C — several databases, two-phase commit

PostgreSQL offers `PREPARE TRANSACTION`, `COMMIT PREPARED`, `ROLLBACK PREPARED`, but it must be enabled:

* `max_prepared_transactions > 0` (measured: **0**, i.e. disabled);
* requires `wal_level >= replica` (measured: `replica`, so that part is satisfied);
* prepared transactions survive a crash and are resolved after recovery from `pg_prepared_xacts`.

Failure scenarios, and they are the reason this option is a poor trade here:

1. **A prepared transaction left unresolved holds row locks** and blocks vacuum: the affected rows are
   frozen until someone intervenes. A single crashed coordinator can stall the whole database.
2. **No automatic resolution.** PostgreSQL does not time out prepared transactions; `max_prepared_transactions`
   is a count, not a timeout. Resolution is an operator running `COMMIT PREPARED`/`ROLLBACK PREPARED` by id
   after deciding what the right answer is.
3. **Recovery needs a coordinator that is itself recoverable.** The coordinator must know, after *its* crash,
   which transactions it prepared — i.e. it needs its own durable log, which is the outbox problem again,
   one level lower and in a log nobody can query with SQL.
4. **Operational visibility is poor**: `pg_prepared_xacts` is transient; there is no history, no audit trail,
   no approval gate.
5. Pat_IA has **no transaction coordinator** and building one would be a new distributed-systems component
   with its own recovery problem — explicitly out of scope and not justified by any current requirement.

**Verdict: NOT IMPLEMENTED, and not recommended.** The measured `max_prepared_transactions = 0` is also the
right default: it makes the option unavailable by accident-proofing.

## 4. Option B — several databases, outbox + idempotent consumers

| | |
|---|---|
| Consistency | **eventual** between databases; atomic within each |
| Recovery | per-database backup + manifest + replay from the outbox |
| Complexity | medium: needs producer, consumer, idempotency, dead-letter, monitoring |
| Fit | the table and its unique key already exist (`platform.event_outbox`), the consumer does not |
| Risk | a cross-database business invariant becomes a reconciliation job: "did the ledger catch up?" is a query, not a guarantee |

**Verdict: the only sound multi-database option, and only after the consumer exists and is tested.** It
cannot give the property the movement+posting case needs (one atomic commit), so it must not be used to split
the ledger from stock.

## 5. Recommendation

| Data | Where | Why |
|---|---|---|
| `ledger`, `core` (stock/parties/items), workflow, outbox | **one database (`pat_core`)** | one atomic commit for movement + posting; the code already relies on it |
| `platform` (identity, config, audit) | same database initially; separate later if needed | RLS already isolates it by schema; a second database adds coordination before it adds value |
| `rag` | same database (or separate when it is large) | derived, rebuildable, needs cross-schema joins to be useful |
| documents (SQLite) + artifacts | separate by design | workflow layer, single-writer |

**Two databases, not five. Two-phase commit: no.**

---

## 6. Recovery state model (proposed; NOT implemented)

There is no durable recovery state today. If one is added, the smallest useful model:

```
HEALTHY ──backup──▶ BACKUP_IN_PROGRESS ──▶ BACKUP_VERIFICATION ──ok──▶ HEALTHY
                                              └──fail──▶ RECOVERY_REQUIRED
HEALTHY ──incident──▶ RECOVERY_REQUIRED ──approve──▶ RESTORE_IN_PROGRESS ──▶ REPLAY_IN_PROGRESS
                       ──▶ RECONCILIATION ──▶ INTEGRITY_VERIFICATION ──▶ RECOVERY_APPROVAL ──▶ OPERATIONAL
                                                                              └──reject──▶ RECOVERY_REQUIRED
OPERATIONAL ≡ HEALTHY (a recovered system is a healthy one)
```

Required properties, each of which has a precedent in the code:

| Property | Precedent |
|---|---|
| durable state | `platform.audit_event` is already append-only and hash-chained; state lives beside it |
| who moved it | `AuditRecord::actor` + `authority` (`crates/patia-audit`) |
| approval before restore | the propose→approve pattern (`ledger/proposals.js`), and `Permission::RagPromote` as a model for `Permission::Recover` |
| state survives the business database | it must not live only in `pat_core`: put it in `pat_platform`, or in a small local file, so a restore of `pat_core` cannot erase the record of the restore |
| idempotent transitions | the recovery *actions* (restore, replay, verify) must be re-runnable; `documents/pipeline.js`'s "recovery is idempotent" test is the template |

**Not implemented, by instruction.** The model is recorded so that the next milestone can implement it
against a decision rather than an improvisation.
