# PPR ledger event identity compatibility report

**Read-only.** No product code, constraint, migration, event payload, PPR behaviour, accounting mapping or M15 change
was modified. Nothing committed or pushed.

Question: is an event-identity change (to allow several physical receipts/deliveries per document) compatible with the
established PPR recovery method, or does it compromise a recovery guarantee?

---

## 1. Existing PPR recovery architecture — what the repository actually contains

The reference design is **not** an event-sourcing architecture. It is: *one PostgreSQL database, one transaction
across `core` + `ledger`, hash-chained immutable ledger events, and a hash-chained audit trail*, with recovery
**designed but not built**.

Source: `documents/PPR_RECOVERY_CAPABILITY_MAP.md`, verified against code rather than documentation.

| Capability | Status | Evidence |
|---|---|---|
| Central recovery coordination / state machine | **NOT IMPLEMENTED** | no module, table or function; `PAT_RECOVERY`/`recovery_state` absent |
| PostgreSQL backup / WAL / PITR | **NOT IMPLEMENTED** | no `pg_basebackup`, `pg_dump`, `pg_restore` anywhere |
| Restore orchestration / validation | **NOT IMPLEMENTED** | no restore path; `verify_chain()` exists but is not wired to a restore |
| RTO / RPO measurement | **NOT IMPLEMENTED** | `documents/DISASTER_RECOVERY_ASSESSMENT.md:16` |
| Ledger hash chain + verification | **IMPLEMENTED** | `ledger.chain` (`schema.sql:290`), SQL `ledger.verify_chain()`; `crates/patia-api/src/server.rs:282,480`; CLI `crates/patia-accounting/src/main.rs:64` |
| Audit hash chain | **IMPLEMENTED** | `crates/patia-audit/src/lib.rs`; written for `config.activated`, RAG promotion/rollback |
| Outbox table | **IMPLEMENTED** | `platform.event_outbox`, `migrations/pg/002_platform.sql:170` |
| Outbox consumer | **PARTIAL** | only `crates/patia-retrieval/src/jobs.rs` (indexing). **No accounting producer and no accounting consumer.** |
| Idempotency type | **IMPLEMENTED, now consumed** | `IdempotencyKey` (`patia-persistence/src/idempotency.rs`); M15 stage 1 made it real |
| Document lifecycle recovery | **IMPLEMENTED + VERIFIED** | `tests/recovery.test.js` (7 tests), `documents/pipeline.js` requeue on boot |
| Scoped transactions (`SET LOCAL` tenant/org) | **IMPLEMENTED** | `crates/patia-persistence/src/scoped.rs`, `set_scope` in `posting.rs` |
| Recovery manifest | **DOES NOT EXIST** | `scripts/pat-manifest.sh` is a **service roster**, not a recovery manifest; `tests/fixtures/corpus/manifest.json` is a corpus manifest |

**So the "established recovery method" today consists of exactly three implemented mechanisms:** a single-transaction
boundary, a hash chain you can verify, and idempotent retry keys. Every word about backup, WAL, PITR, manifests and
resume is **design intent**, not behaviour. That matters for the question: a change can only "compromise" a guarantee
that exists.

## 2. Implementation vs. plan

| Claimed by design docs | Actual |
|---|---|
| PPR coordinates restore | no coordinator exists |
| Base backups + WAL/PITR | no code; RPO = "whatever is on disk" |
| Recovery manifests with document hashes | no manifest; `documents/diagnostics.js` records extraction diagnostics only |
| Outbox replay for accounting | outbox exists, accounting never writes to it |
| Cross-database reconciliation | not needed today: single database (`documents/RECOVERY_AUDIT_SUMMARY.md:32`) |
| RAG recovery/rebuild | artifacts + reconciler exist (`documents/index-reconcile.js`, `crates/patia-retrieval/src/jobs.rs`) — this *is* a rebuildable derived store |

## 3. Current PostgreSQL schema and transaction architecture

| Fact | Evidence |
|---|---|
| One database, schemas `platform`, `ledger`, `core`, `rag` | `schema.sql`, `migrations/pg/002_platform.sql`, `proposed/004_rag_joint_index.sql` |
| One transaction across `core` + `ledger` | `ledger/posting.js:321-323`, `767-769`: `BEGIN` … `COMMIT` around movement + journal; `postJournalEntry(client, …)` takes the caller's client |
| Rust path: transaction per operation module | `crates/patia-accounting/src/posting.rs` `apply_scoped` (commit fixed in M15) |
| SQLite is not authoritative for money/inventory | `server.js:34` pool → PostgreSQL `core`; `server.js:50` SQLite `pat.db` |
| **Deviation found** | SQLite holds `platform_settings` (jurisdiction) — config, not financial state; `settings/jurisdiction.js:57` |
| **Deviation found** | RAG index and diagnostics also live in SQLite-side tables and `var/` files while `rag` exists in PostgreSQL — retrieval data is split across stores |
| **Deviation found** | `ledger.events` has **no `tenant_id` / `organisation_id`** columns, so ledger-level uniqueness is platform-global |

## 4. What `uq_events_source_ref_type` actually guarantees

`schema.sql:95`:

```sql
CREATE UNIQUE INDEX uq_events_source_ref_type ON ledger.events (source_ref, event_type)
    WHERE source_ref IS NOT NULL;
```

`ledger.events` columns: `event_id UUID PK DEFAULT gen_random_uuid()`, `event_timestamp`, `source_ref TEXT`,
`event_type TEXT`, `description`, `status`, `created_by`, `confidence`, `prev_hash`, `hash`, `created_at` — no tenant,
no organisation, **no event identity beyond `event_id` itself**.

What it guarantees today, precisely:

1. **At most one posting per (document reference, event class), platform-wide.** Not per tenant.
2. It is the **only** duplicate guard on the JavaScript posting path. `ledger/posting.js` has no operation identity —
   `postJournalEntry` inserts and relies on this index.
3. It is what makes "retry after an uncertain commit" safe on that path: the retry's `INSERT` fails `23505`, so no
   second journal entry exists even though the caller never saw success.
4. The Rust path has a **second, independent** guard: `platform.operation` `UNIQUE (tenant_id, organisation_id,
   idempotency_key)` (`migrations/pg/proposed/011_operation_identity.sql`), used by `claim_operation`/`find_operation`
   in `patia-persistence/src/idempotency.rs`. On that path the ledger index is a backstop, not the primary key.

**It is not free-standing duplicate prevention: it is the crash-window safety net for the JS path.** That is the
recovery-relevant property, and any replacement must reproduce it exactly.

Nothing in PPR depends on it beyond that: `verify_chain()` does not read it; the outbox keys on
`UNIQUE (topic, idempotency_key)`; no reconciliation job exists; no manifest references it.

## 5. Partial receipt / delivery conflict analysis

Scenario PO-G1, receipts 40 and 60, then a retry of each.

| Step | Today | After an event-identity change |
|---|---|---|
| Receipt A posts | one event, `source_ref='PO-G1'`, type `stock_movement_receipt` | same |
| Receipt B posts | **refused**: `23505` on `uq_events_source_ref_type` (measured in M15 test G) | allowed: distinct event identity |
| Retry A | identity layer replays (Rust path); JS path gets `23505` | must replay, not duplicate |
| Retry B | n/a | must replay, not duplicate |
| Cumulative received | 40, not 100 | 100 |

**The recovery sequence is not the constraint on this scenario — the write path is.** If both rows existed, recovery
would handle them: they are separate `event_id`s in the same WAL stream, each hash-chained, each inside one committed
transaction with its movement. Nothing in the recovery sequence distinguishes "one document, two events" from "two
documents, one event each".

Same for multiple partial sales deliveries (`movement_type='issue'`, `context='sales'`): the identity layer already
distinguishes them (M15 test J), the ledger index is what refuses the second.

## 6. Compatibility matrix for identity alternatives

| Option | PPR / chain | Backup-WAL | Replay after crash | Outbox | Reconciliation | Tenant isolation | Historical data | Partials | Atomicity |
|---|---|---|---|---|---|---|---|---|---|
| **A** globally unique event id + tenant ownership on the event row | compatible (`event_id` already unique; adding tenant columns is additive). Chain unchanged | compatible | safe **only if** retries derive a stable id | compatible | improves (can scope by tenant) | **best** (fixes the global index) | needs backfill of tenant/org on existing rows | yes | unchanged |
| **B** composite identity `(tenant, org, event_type, source_operation_id)` with `source_ref` kept as parent | compatible | compatible | safe when derived from a stable `source_operation_id` | compatible | compatible | improved **if** tenant columns are added; otherwise partial | additive column, NULL for history | **yes** | unchanged |
| **C** parent event + child physical events (new table) | compatible but new join path; chain must cover children or the parent only | compatible | safe | needs new outbox topics | more complex reconciliation | as per child table | requires a backfill mapping | yes | unchanged, but two-table writes |
| **D** immutable event-identity registry linked to `ledger.events` | compatible; an extra table + FK | compatible | safe | compatible | extra reconciliation surface | separate RLS needed | backfill required | yes | unchanged but wider write set |
| **E** keep `(source_ref, event_type)` and make each delivery its own `source_ref` (e.g. `PO-G1/RC-2`) | compatible, zero schema change | compatible | safe | compatible | breaks "cumulative per document" queries unless the parent is parsed out of a string | no change | none | **only by convention** | unchanged |

**Would any option compromise an existing recovery guarantee?** Only if it removes the uniqueness guard **on the JS
path without replacing it**, or if it lets a retry derive a *different* identity than the original attempt (then the
crash-window net has a hole). Options A–D keep the guarantee provided the identity is derived deterministically from
stable inputs; option E keeps it trivially but corrupts document-level reconciliation.

Option B is the smallest that is a real identity rather than a string convention. It can be expressed
**backward-compatibly** as `(source_ref, event_type, COALESCE(source_event_id,''))`: existing rows have NULL, so
every existing document-unique event keeps exactly today's behaviour (a second invoice posting is still refused), and
only receipts/deliveries that supply a physical-event id gain a second slot.

## 7. Database recovery versus event reconstruction

**PPR does not reconstruct the database from events.** Evidence:

- Business truth lives in `core.*` (`items`, `batches`, `stock_movements`, `documents`, parties, chart of accounts) and
  `ledger.events`/`ledger.journal_lines` hold the accounting side. Both are ordinary tables, written in one
  transaction.
- `ledger.events` cannot even be scoped to a tenant, so it cannot serve as the sole authority for per-tenant
  reconstruction.
- `documents/RECOVERY_AUDIT_SUMMARY.md:32`: *"Yes, as one database. The code already commits one transaction across
  `core` + `ledger`."* The design deliberately avoids distributed recovery by not splitting.

| Question | Answer |
|---|---|
| Does PPR need the ledger stream to rebuild the DB? | **No.** |
| Does it restore authoritative PG state and use events for replay/reconciliation? | **Yes** — that is the design; the restore half is unimplemented. |
| Which derived stores are rebuildable? | RAG embeddings/index (artifacts → `documents/index-reconcile.js`, `patia-retrieval` jobs), registers/views, statement aggregates, the hash chain itself (`verify_chain()` recomputes) |
| Which state needs the original backup? | everything in `core`/`ledger`/`platform` — movements, batches, parties, chart, journal, outbox, audit chain |
| What must remain immutable for replay? | `event_id`, `prev_hash`/`hash`, `platform.operation.idempotency_key` + fingerprint, outbox `(topic, idempotency_key)`, and now the physical-event identity |
| Can the ledger stream alone reconstruct inventory movements? | **No** — and that is a deliberate boundary, not a gap. Single-database atomicity makes it unnecessary. |

So: adding an event identity does **not** turn PPR into event sourcing, and must not be justified that way.

## 8. Crash-window and replay analysis

| # | Window | Today | With an event identity |
|---|---|---|---|
| 1 | Crash before commit | transaction aborts; nothing written | same |
| 2 | Crash after commit, before the caller sees the response | row exists; retry hits the unique guard → no duplicate | row exists; retry derives the **same** identity → `platform.operation` replay or `23505` → no duplicate **iff** derivation is stable |
| 3 | Retry after an uncertain commit | JS: `23505`; Rust: `find_operation` → `replayed:true` | same, with the same dependency |
| 4 | Crash during outbox publication | outbox row is `pending`; **no accounting producer exists**, so no exposure today | unchanged |
| 5 | Crash during replay | outbox replay is idempotent by `(topic, idempotency_key)`; retrieval jobs use leases | unchanged |
| 6 | Restore from backup + WAL | **unimplemented**; `verify_chain()` would be the validator | unchanged |
| 7 | Reconciliation after an older recovery point | no reconciliation job exists | unchanged |
| 8 | Duplicate/conflicting identity during replay | `23505` surfaces as an error, not as "already done" on the JS path | must map `23505` on the event index to a replay outcome, not a failure |

**Gap exposed by this analysis (independent of partial events):** on the JS path a duplicate is an *error*, not a
replay, so a client that retries after an uncertain commit cannot distinguish "already posted" from "failed". The
Rust path already answers this correctly (`replayed:true`). Aligning the JS path is a prerequisite for a clean
identity change — otherwise window 2 stays ambiguous.

## 9. Tenant isolation

- `ledger.events` has **no tenant/organisation columns**; the unique index is global. Two tenants using the same
  document reference collide today. Recorded as limitation **L5** in M15 and as D8 in the orchestration design.
- M15 proves the *identity* layer is tenant-scoped (same key text, two tenants → two rows). The ledger index does not
  participate in that isolation.
- Any option that adds tenant columns to the index must backfill existing rows; any option that does not leaves the
  cross-tenant collision in place.

## 10. Historical data and migration implications

| Change | Effect on history |
|---|---|
| Add a nullable `source_event_id` + replace the index with `(source_ref, event_type, COALESCE(source_event_id,''))` | **no data rewrite**; all existing rows behave exactly as today; only new receipts/deliveries using an event id get a second slot |
| Add tenant/org columns + include them in the index | **backfill required** from `core.documents`/`platform` where derivable; rows that cannot be attributed stay ambiguous — needs a decision |
| New parent/child table (option C) or registry (option D) | backfill of every existing movement/journal pair; reconciliation window while both exist |
| Hash chain | unaffected — it chains `event_id` and content, not the uniqueness key. Adding a column changes the canonical payload **only if** the chain hashes the whole row; `ledger.chain` hashing must be checked before adding a column. |

## 11. Recommended design that preserves PPR

**Option B, backward-compatible, staged:**

1. **Do not touch PPR.** No recovery coordinator, no event sourcing, no second store.
2. Add a nullable, immutable `source_event_id TEXT` to `ledger.events` (the physical event: receipt/delivery id), and
   replace the index with `UNIQUE (source_ref, event_type, COALESCE(source_event_id, ''))`. Existing rows keep NULL →
   identical behaviour for invoices/payments.
3. Derive `source_event_id` from the same stable input as the operation identity (`source_operation_id`), so a retry
   produces the same value — the crash-window guarantee is preserved, not moved.
4. Keep `event_id` as the immutable global identity; the chain and `verify_chain()` are untouched.
5. Make the JS path map `23505` on this index to a **replay** outcome (return the existing `event_id`) rather than a
   hard error, so windows 2/3 are unambiguous on both paths.
6. Defer tenant columns on `ledger.events` to a separate milestone (L5/D8) — it is a backfill problem, not an identity
   problem, and mixing them would make the migration unreviewable.

## 12. Required tests before any migration is authorised

1. Two receipts (40 + 60) on one document: two events, two distinct `event_id`s, cumulative 100.
2. Retry of each resolves to its own original event; no third event; cumulative still 100.
3. **No weakening:** a second `invoice`/`payment` posting for the same `(source_ref, event_type)` with no
   `source_event_id` is still refused (`23505`).
4. `ledger.verify_chain()` ok after two events on one `source_ref`.
5. Crash-window rehearsal: post, `kill -9` before the response, retry → exactly one event (both JS and Rust paths).
6. Chain-payload compatibility: hash computed before and after adding the column is identical for old rows.
7. Outbox replay idempotency unchanged.
8. Tenants sharing a document reference: document the current collision, and assert the chosen behaviour explicitly.
9. M15 matrix (10 cases) stays green; conformance A/B unchanged.

## 13. Unresolved risks

| # | Risk |
|---|---|
| R1 | `ledger.events` has no tenant columns → cross-tenant collision (L5) survives this fix. |
| R2 | The JS posting path has no operation identity; its only guard is this index. Relaxing it without the replay mapping (step 5) widens the crash window. |
| R3 | Backup/WAL/PITR are unimplemented, so "recovery" claims cannot be tested end-to-end today; the compatibility analysis is against the *designed* sequence plus the implemented chain/idempotency. |
| R4 | No recovery manifest exists; document-hash verification during restore is unbuilt. |
| R5 | `ledger.chain` hashing must be inspected before adding a column; if it hashes the full row, old and new rows could chain differently. |
| R6 | Option E (per-event `source_ref` strings) would work today with zero migration and would silently break document-level reconciliation — the tempting wrong answer. |

---

## Recovery sequence, with the participants marked

```
                 ┌──────────────────────────────────────────────────────────────┐
  designed,      │  1. restore PG to a consistent point (base backup + WAL/PITR) │  NOT IMPLEMENTED
  not built      │     → produces schema platform/ledger/core/rag                │
                 └───────────────────────────┬──────────────────────────────────┘
                                             v
                 ┌──────────────────────────────────────────────────────────────┐
  designed       │  2. restore document objects, verify hashes                  │  NOT IMPLEMENTED
                 └───────────────────────────┬──────────────────────────────────┘
                                             v
                 ┌──────────────────────────────────────────────────────────────┐
  PARTIAL        │  3. replay pending outbox                                    │
                 │     platform.event_outbox  UNIQUE(topic, idempotency_key)     │  consumer = retrieval only
                 │     -> accounting has NO producer/consumer today              │
                 └───────────────────────────┬──────────────────────────────────┘
                                             v
                 ┌──────────────────────────────────────────────────────────────┐
  NOT IMPLEMENTED│  4. reconcile ledger <-> inventory <-> projections            │  no job exists
                 └───────────────────────────┬──────────────────────────────────┘
                                             v
                 ┌──────────────────────────────────────────────────────────────┐
  IMPLEMENTED    │  5. validate: ledger.verify_chain(), patia_audit::verify       │  API /health, CLI
                 │     checks event_id + prev_hash/hash, NOT the unique index     │
                 └───────────────────────────┬──────────────────────────────────┘
                                             v
                 ┌──────────────────────────────────────────────────────────────┐
  IMPLEMENTED    │  6. resume: scripts/start.sh (fixed order), pipeline requeue    │  7 recovery tests
                 └──────────────────────────────────────────────────────────────┘

  Participants in the identity question:
    ledger.events ──── event_id (immutable, PK)  ─────────────► chain, replay, audit
                  └── (source_ref, event_type) UNIQUE ─────────► JS-path crash-window net only
    platform.operation ─ idempotency_key + fingerprint ────────► Rust-path replay (M15)
    platform.event_outbox ─ (topic, idempotency_key) ──────────► indexing replay only
    NEITHER store ───── physical event identity ───────────────► MISSING (the actual gap)
```

---

## Final answers

1. **Compatible.** An event-identity change does not touch any implemented recovery mechanism (single transaction, hash
   chain, retry keys). The only guarantee at risk is the JS path's duplicate guard, and only if it is replaced without
   an equivalent stable identity.
2. **It protects a real guarantee but at the wrong granularity.** It is the JS-path crash-window net *and* it conflates
   parent-document identity with physical-event identity. Both statements are true; it is not "merely" a duplicate
   index.
3. **Yes — once two events can be written.** The recovery sequence is indifferent to "one document, two events": two
   `event_id`s in one WAL stream, chained and verified the same way. Today the second event cannot exist, so the
   limitation is in the write path, not in recovery.
4. **Implemented components depending on it:** the JavaScript posting path (`ledger/posting.js`) and nothing else — not
   `verify_chain()`, not the outbox, not any reconciliation job (none exists). The Rust path depends primarily on
   `platform.operation`.
5. **Smallest safe change:** nullable `source_event_id` on `ledger.events`, index replaced by
   `(source_ref, event_type, COALESCE(source_event_id,''))`, derived from the same stable input as the operation
   identity, plus mapping `23505` on that index to a replay on the JS path. No tenant backfill, no new table, no PPR
   change.
6. **Required tests:** the nine in §12 — above all "two receipts post, cumulative 100" alongside "an invoice/payment
   duplicate is still refused", which is the test that proves nothing was weakened.
7. **Only an event-identity correction.** Repository evidence does not show a flaw in the PPR design; it shows that PPR
   recovery is **largely unbuilt** and that the ledger's uniqueness key predates it and answers a narrower question
   than the one the platform now asks. Preserve the architecture; correct the key.

*No implementation performed. Working tree preserved, including the pre-existing
`documents/ACCOUNTING_DOCUMENTS_REGISTRY.md` modification and the M15 commit fix.*
