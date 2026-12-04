# Ledger immutability and recovery

Verified against `schema.sql`, `migrations/upgrades/001_wave3_invariants.sql`, `ledger/posting.js`,
`crates/patia-accounting/`, and the tests that exercise each property.

| Question | Status | Evidence |
|---|---|---|
| Can posted entries be updated or deleted? | **NO — IMPLEMENTED AND VERIFIED** | `ledger.block_mutation()` raises on any UPDATE/DELETE of `ledger.events`/`ledger.entries` (`schema.sql:261`), attached as `trg_block_entries_mutation` / `trg_block_events_mutation` (`schema.sql:267–274`) |
| Can a line be added to a posted event? | **NO — IMPLEMENTED AND VERIFIED** | `trg_block_closed_event_entries` (`schema.sql:402`) raises "Event % is closed — a correction is a new offsetting event"; contract test "H9: no line may be inserted into a posted event" |
| Are reversals supported? | **YES — IMPLEMENTED AND VERIFIED** | `ledger/posting.js` `reverse()`; Rust `posting::reversal`; conformance corpus case `reversal`; `tests/pg-posting-core.test.js` |
| Is posting atomic? | **YES — IMPLEMENTED AND VERIFIED** | `post_event` runs inside the caller's transaction; entries + chain commit together; `Database::transaction` rolls back on error |
| Are integrity checks present? | **YES — IMPLEMENTED AND VERIFIED** | `compute_event_hash` (`schema.sql:303`), `append_chain` under `pg_advisory_xact_lock` (`schema.sql:333`), `ledger.verify_chain()` (`001_wave3_invariants.sql:143`), Rust `verify_audit_chain`, API `GET /api/ledger/verify-chain` |
| Is the debit/credit balance independently verified? | **YES — IMPLEMENTED AND VERIFIED** | `ledger.check_event_balance()` per currency (`schema.sql:209`); also in `patia-accounting` (`check_balance`) and `ledger/amount.js` in JS; contract test "H7" |
| Do posting IDs and idempotency keys prevent duplicates? | **YES — IMPLEMENTED AND VERIFIED** | `uq_events_source_ref_type` (`schema.sql:95`); contract test "H10"; live: duplicate `C-005` refused in the conformance corpus |
| Is ledger history verifiable after a restore? | **PARTIALLY** | the chain verifier would catch a restored database whose events and `ledger.chain` disagree; it cannot detect a restore that lost the tail consistently. No restore path exists to test this. |
| Does backup/restore preserve complete history? | **NOT IMPLEMENTED** | no backup exists (§`DISASTER_RECOVERY_ASSESSMENT.md`) |

## Missing database-level enforcement

1. **`ledger.chain` is absent from the live database** (`core@:5432` has `ledger` 5 tables, no `chain`): the
   live ledger is currently **unchained**. `migrations/upgrades/001_wave3_invariants.sql` has never been
   applied there. This is the single most important immutability gap in the running system.
2. **An event can be posted with zero entries** at the statement level; the deferred
   `trg_check_event_balance` catches it at commit (`schema.sql:237` commentary). IMPLEMENTED.
3. **Reversal is a convention, not a constraint**: nothing forces a reversing event to reference the event it
   reverses. `reverses_id` exists for Xdocs (`documents/xdoc-catalog.js` COMMON), but the ledger's reversal
   links by `source_ref`/`linked_operation_id` rather than a foreign key to the reversed event. A reversal of
   a non-existent event would be caught by the account mapping only if the caller passes an id that resolves.
4. **`period_locks` is SQLite** (`migrations/010`), while the ledger is PostgreSQL: a locked period is
   enforced by application code (the filing gate), not by a database constraint on `ledger.events`. Worth
   naming: an append-only ledger whose period lock lives in a different store can be posted to directly by
   anyone with SQL access.

## What "immutable" does and does not mean here

* It means **no row of a posted event changes** — enforced by triggers, verified by tests, and the reason a
  correction is always a new event.
* It does **not** mean the database file cannot be replaced. A restore that installs an older snapshot
  produces a perfectly valid, perfectly chained ledger that is missing later events. Immutability protects
  the record's content; it cannot protect its completeness. That is what WAL archiving and restore manifests
  are for, and neither exists.
