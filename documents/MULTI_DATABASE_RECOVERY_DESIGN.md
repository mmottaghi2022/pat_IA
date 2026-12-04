# Multi-database recovery — what the proposed split would require

**These are proposed boundaries, not authorised databases.** Nothing was created.

Proposed: `pat_core` (business, ledger, workflow, outbox) · `pat_platform` (identity, config) ·
`pat_audit` (audit archive) · `pat_rag` (retrieval) · `pat_runtime` (durable runtime state).

---

## 1. Which store is authoritative — the only decision that recovery can be built on

| Data | Authoritative in | Rebuildable? |
|---|---|---|
| Journal entries, events, chain | **`pat_core`** (`ledger`) | **no** — this is the record |
| Stock movements, batches, consumption | **`pat_core`** (`core`) | **no** |
| Parties, items, BOMs, warehouses | `pat_core` | **no** (master data) |
| Proposals, approvals, workflows, follow-ups | `pat_core` (if moved) or SQLite today | partially: approval *decisions* are the record |
| Identity, membership, roles, permissions | **`pat_platform`** | **no** (who may act is a legal fact) |
| Config versions, jurisdiction basis, tax rates | **`pat_platform`** | no (versioned governance) |
| Audit events | **`pat_audit`** | **no** — and it cannot be rebuilt from anywhere |
| RAG index (`rag.*`) | `pat_rag` | **yes, entirely** — it is derived from `pat_core` + `pat_platform` + documents |
| Document intake metadata, extractions, reviews | SQLite today | no (evidence chain) |
| Document bytes | filesystem | no (originals) |
| Agent traces, conversations | SQLite | yes (telemetry) |

**The rule that follows:** a backup set is *complete* only if it contains `pat_core` + `pat_platform` +
`pat_audit` + the document store. `pat_rag` may be absent and rebuilt; `pat_runtime` may be absent and
re-initialised. That ranking is what makes a coordinated manifest possible — and nothing in the repository
currently expresses it.

## 2. What coordinated recovery would require

| Requirement | Present? | What it needs |
|---|---|---|
| Independent per-database backups | **no** | one backup job per database, each with its own manifest row |
| Coordinated recovery manifest | **no** | a table (in `pat_platform`, the smallest store) listing: store, backup id, taken_at, checksum, schema version, `restore_tested_at` |
| Compatible recovery points | **no** | the backups of `pat_core` and `pat_platform` must be from windows that do not interleave a cross-store operation |
| Cross-database event reconciliation | **no** | needs the outbox (§3) and a reconciliation query |
| Outbox replay | **no** — the table exists, unused | a consumer that claims due rows with `FOR UPDATE SKIP LOCKED`, applies them idempotently, and records the outcome |
| Ledger ↔ business reconciliation | **partially** | `core.stock_movements.ledger_event_id` exists and can be checked for NULL; no reconciliation job |
| Audit integrity verification | **partially** | `verify_audit_chain` (Rust) and `ledger.verify_chain()` (SQL) exist; not wired to a restore |
| RAG reconstruction | **partially** | `crates/patia-retrieval` can read the sources; no rebuild job writes a full index version from scratch |
| Document object recovery | **no** | hashes exist (`documents.sha256`); no restore or hash-verify job |
| Ordered service restart | **no** | `scripts/start.sh` starts in a fixed order without readiness checks |

## 3. The outbox is the hinge

Every multi-database design in `DATABASE_ENGINE_COMPARISON.md` needs the same primitive: **a durable record
of intent written in the same transaction as the state change, applied later, idempotently**. The table
exists (`platform.event_outbox`, `002_platform.sql:170`) with `UNIQUE (topic, idempotency_key)`, state
(`pending|delivered|failed|abandoned`), `attempts`, `last_error`, `next_attempt_at`, and a partial index for
due rows. **There is no producer and no consumer** — measured:

```
grep -rn "INSERT INTO platform.event_outbox|FROM platform.event_outbox" --include=*.js --include=*.rs .  →  none
```

So the schema for the mechanism is complete and the mechanism is absent. That is the honest state: option B
(multi-database + outbox) is *designed* and not *implemented*.

## 4. What a `pat_core`-only design would avoid

If the split stopped at **two** databases — `pat_core` (business + ledger + workflow + outbox) and
`pat_platform` (identity + config + audit) — then:

* every business operation stays inside one transaction (the movement + posting case is already one
  transaction across `core` and `ledger`, `DATABASE_TRANSACTION_BOUNDARIES.md` §2);
* the only cross-database write is "business event → audit record", which the outbox can carry and which is
  already how `patia-audit` is called (in-transaction) — so the outbox needs one producer, not many;
* reconciliation reduces to "every audit event has its subject" and "no outbox row is pending for more than
  N minutes";
* recovery is two backups plus one manifest.

That is materially simpler than five databases, and it preserves the one property that matters most: **the
ledger and the stock movement commit together**.

## 5. Recommendation (for approval, not applied)

1. Keep `pat_core` as **one** database containing `ledger`, `core`, `workflow`, `outbox` — the transaction
   boundary in §4 is the reason.
2. Add `pat_platform` only when identity must be enforced by RLS across more than one database — which is the
   next milestone anyway.
3. Keep `pat_audit` in the same database as `pat_core` until the audit volume justifies its own store; the
   chain spans a tenant, not a database, and separating it early only adds a coordination problem.
4. Build the outbox consumer **before** any second database exists, so the mechanism is proven where a bug is
   cheap.
5. `pat_rag` may be separate from day one (it is derived), but it needs a documented rebuild procedure — which
   does not exist yet.
