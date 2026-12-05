# M15 audit — PPR cross-module execution, event orchestration and idempotency

Read-only audit. No source changes, no migrations, no database mutations, no commits.
Base: `m12-p0a-isolation` at `9701654`.

---

## 1. Architecture as it actually is

```
                    ┌───────────────────────── Node (workflow / cognitive layer) ─────────────────────────┐
  browser / MCP ──► │ server.js  (Express)                                                              │
                    │   ├── /api/mcp  ──► kernel/execute.js ──► executeTool (server.js:~1790) ──┐        │
                    │   ├── /api/pat/proposals/:id/approve ──► ledger/proposals.js:126 ─────────┤        │
                    │   └── handlers for documents, mail, people …                              │        │
                    │            SQLite pat.db: workflow_instances, objects, proposals, outbox- │        │
                    │            producer (indexing only), HIL records                          │        │
                    └───────────────────────────────────────────────┬───────────────────────────┘        │
                                                                    │ HTTP + bearer token (loopback)
                    ┌───────────────────────────────────────────────▼──────────────────────────────┐
                    │ patia-api (Rust)  crates/patia-api/src/server.rs                              │
                    │   /health  /api/context  /api/ledger/apply  /trial-balance  /verify-chain      │
                    │   /api/retrieval  /api/citation/:id                                           │
                    │   gate(): Action → Permission → ResolvedContext  (server.rs:224, 243)          │
                    └───────────────────────────────────────────────┬──────────────────────────────┘
                                                                    │ posting::apply(client, &op)
                    ┌───────────────────────────────────────────────▼──────────────────────────────┐
                    │ patia-accounting   posting.rs:141 dispatches FOUR operation types             │
                    │   journal_entry · invoice · payment · reversal · stock_movement                │
                    │   each opens its OWN transaction (posting.rs:169/211/252/292) and commits     │
                    └───────────────────────────────────────────────┬──────────────────────────────┘
                                                                    │ postgres
                    ┌───────────────────────────────────────────────▼──────────────────────────────┐
                    │ PostgreSQL  ledger.{events,entries,accounts,chain}  core.{items,warehouses,   │
                    │             batches,stock_movements,movement_account_mapping}                 │
                    │             platform.{tenant,organisation,membership,event_outbox}            │
                    │ patia-persistence::scoped  (SET LOCAL patia.tenant_id/organisation_id)        │
                    └──────────────────────────────────────────────────────────────────────────────┘

  Separate, indexing-only worker: patia-retrieval::jobs (outbox claim, FOR UPDATE SKIP LOCKED, leases,
  backoff) driven by the `patia-indexer` binary. It consumes platform.event_outbox — the same table, but only
  the topic `rag.index.document`.
```

Sizes: accounting 1 097 LOC, api 1 364, runtime 1 219, persistence 416, audit 308, retrieval 7 132, domain 1 768.

---

## 2. Capability matrix

| capability | status | evidence |
|---|---|---|
| Operation envelope (`Operation` + `operation_type`) | **implemented and tested** | `crates/patia-accounting/src/model.rs:31`; `posting.rs:141` |
| Per-operation transaction (atomic within one op) | **implemented and tested** | `posting.rs:169/211/252/292` (`client.transaction()` … `tx.commit()`) |
| Cross-module shared transaction | **not implemented** | every op opens its own tx; no `Transaction` is passed between operations |
| Release of an operation by a human (propose → approve → post) | **implemented** | `ledger/proposals.js:126` `approve()` → `core.apply(operation)` at `:185`; route `server.js:1169` with `requireScope("accounting","finance")` |
| HIL gate inside the Rust core | **not implemented** | no approval concept in `patia-accounting` or `patia-api`; approval is a JS table + route |
| Workflow state machine | **implemented in SQLite only** | `server.js:70` (`workflow_instances`), JS handlers; nothing in Rust references workflow state |
| Event publication from a business operation | **not implemented** | `grep -ri "outbox\|publish" crates/patia-accounting/src` → no hits |
| Event subscriptions / handler registry | **not implemented** | no registry anywhere; `grep` for subscribe/handler/dispatch in Rust finds only HTTP route handlers |
| Scheduler / unattended trigger | **not implemented** | no `loop`/`interval`/scheduler in `patia-runtime`; only `patia-indexer`'s own `loop {}` in `src/bin/patia-indexer.rs` |
| Retry with backoff | **implemented for indexing jobs only** | `crates/patia-retrieval/src/jobs.rs:119` `RetryPolicy`, failures classified transient/permanent/authorisation |
| Lease-based recovery | **implemented for indexing jobs only** | `jobs.rs:231` `claim_jobs` (`FOR UPDATE SKIP LOCKED`), `renew_lease`, `complete` requiring `claimed_by` |
| Dead-letter / abandoned | **implemented for indexing jobs only** | `jobs.rs` `fail()` → `abandoned` after `max_attempts` |
| Tenant/organisation context propagation | **implemented** | `patia-runtime::context::ExecutionContext` (`context.rs:45`), `patia-persistence::scoped` (`scoped.rs:125` `SET LOCAL`) |
| Permission gating per action | **implemented and tested** | `patia-runtime::policy` (`Action`, `AccessRequest`), `patia-api` `gate()` at `server.rs:224` |
| Audit trail | **implemented** · | `patia-audit` (canonical JSON + SHA-256 chain), `ledger.chain` + `ledger.verify_chain()` (`schema.sql:290`; `patia-accounting/src/main.rs:152`) |
| Idempotency: ledger events | **implemented, DB-enforced** | `schema.sql:95` `uq_events_source_ref_type (source_ref, event_type) WHERE source_ref IS NOT NULL` |
| Idempotency: stock movements | **not implemented in the DB** | no unique constraint; proposed `010_stock_idempotency.sql` (unapplied). The JS pre-check in `server.js` is non-atomic |
| Idempotency: outbox jobs | **implemented** | `UNIQUE (topic, idempotency_key)` (`009_indexing_jobs.sql:7`), producer key `index:{doc}:{rev}:{digest}` |
| Generic idempotent-command abstraction | **not implemented** | no trait, no `Command` type, no request-hash store in Rust |

---

## 3. Cross-module chains — what exists

### 3.1 Purchase order → GRN → movement → valuation → GRNI → entries → workflow → audit → publication

| step | owner | executable today | trigger | transaction |
|---|---|---|---|---|
| purchase order | JS (`create_order` **disabled** in MCP; `record_pi` exists) | partial | user/agent | SQLite + PG via `record_pi` |
| goods receipt | `record_stock_movement` (JS tool → Rust `stock::apply`) | **yes** | agent call | own tx |
| inventory movement + batch | `stock.rs:153/239` | **yes** | same call | same tx as the event |
| inventory valuation | implicit (`batches.quantity_remaining * unit_cost`) | **yes, but currency-less** | — | — |
| GRNI accounting event | `stock.rs:136` mapping `(movement_type, context)` → accounts | **yes** | same call | same tx |
| journal entries | `stock.rs:197-198` `Entry::new` | **yes** | same call | same tx |
| workflow state update | SQLite `workflow_instances` | **no automatic link** | manual JS | separate store, no transaction |
| audit event | `ledger.chain` (DB trigger/function) | **yes** | per event | same tx |
| downstream publication | — | **no** | — | — |

**Triggering:** step *n+1* is triggered by **JavaScript**, not by an event. There is no subscription that says
"a GRN posted, therefore clear GRNI". The chain exists only as the order of function calls in a JS handler.

### 3.2 Production order → reservation → consumption → WIP → FG → costing → entries → completion
Only **consumption** is executable (`stock_movement` with `context='production'`, mapping `issue|production`).
No reservation, no WIP→FG transfer as a distinct operation, no costing operation, no completion event.

### 3.3 Sales order → availability → issue → valuation → COGS → revenue/AR → completion
Issue is executable (`context='sales'`); revenue/AR exist only through the scalar `invoice` operation, which takes
`direction, party_name, total_amount` and **not** the stock link. Nothing joins the two: a sales issue and the
revenue posting are two independent operations with no shared reference unless the caller sets `source_ref` on
both, and nothing verifies that they match.

**Transaction boundaries:** one operation = one transaction. A "chain" is therefore a **sequence of independent
commits**. If step 3 fails, steps 1–2 remain committed. There is no compensation, no saga, no retry of the chain,
and no record that a chain was in progress.

---

## 4. Event-driven execution and unattended triggers

**There are no business events.** `ledger.events` is an accounting ledger entry, not a message: nothing consumes
it. The only queue is `platform.event_outbox`, and only the indexing worker reads it (`jobs.rs`), for topic
`rag.index.document`.

| property | finding |
|---|---|
| automatic event-triggered execution | **absent** for business operations; present only for indexing jobs |
| subscriptions / handler registry | **absent** |
| trigger conditions / filters | **absent** (the indexing worker filters on `topic` and `state` only) |
| scheduled/delayed execution | **absent** (`next_attempt_at` gives delayed retry for indexing jobs only) |
| dependency-aware sequencing | **absent** |
| multiple handlers per event | **absent** |
| delivery guarantee | **at-least-once** for indexing jobs (lease + read-back verification); **none** for business events because none exist |
| deduplication | `UNIQUE (topic, idempotency_key)` for indexing jobs; nothing for business events |
| handler execution tracking | `attempts`, `claimed_by`, `last_error`, `error_class` for indexing jobs only |
| retry with backoff | indexing jobs only (`RetryPolicy`, 5 s base / 300 s cap) |
| dead-letter | `state='abandoned'` + `error_class` for indexing jobs only |
| restart recovery | lease expiry for indexing jobs only |
| trigger-loop prevention | **absent by construction** — nothing triggers anything |
| repeat-execution prevention | ledger events: unique `(source_ref,event_type)`; stock: **none at DB level** |

So: **an event cannot cause another business operation automatically today.** The infrastructure to do it exists
in one narrow form (outbox + leases + classification) and is not wired to anything but indexing.

---

## 5. Idempotency inventory

| protection | scope | authority | atomic with posting? | concurrency | timeout-after-commit | same key, different params | tenant scoped | bypassable |
|---|---|---|---|---|---|---|---|---|
| `uq_events_source_ref_type` | ledger events, any operation type | **database** | yes (unique index inside the posting tx) | safe | retry is refused (`23505`) | refused (constraint), not returned as the original | **no** (ledger has no tenant columns) | no, if `source_ref` is set |
| stock movement uniqueness | — | **none** | no | duplicate possible | duplicate posted | n/a | n/a | yes |
| JS pre-check in `record_stock_movement` | stock | application | **no** (check then post) | race permits two | returns existing movement | not compared | uses app scope only | yes — a direct `POST /api/ledger/apply` bypasses it |
| outbox `UNIQUE(topic,idempotency_key)` | indexing jobs | **database** | yes (single insert) | safe | same job reused | key differs → new job | organisation column present | only via the outbox route |
| `platform.event_outbox` leases | indexing jobs | **database + worker** | yes | safe (`SKIP LOCKED`) | lease expiry → retry | n/a | yes | worker-only |
| proposal approval (`proposals.js:126`) | postings from proposals | application | check-then-post | race possible | double-post possible | n/a | uses session scope | yes |
| operation identifiers | none | — | — | — | — | — | — | — |
| request hashes | none | — | — | — | — | — | — | — |
| retry tokens | none | — | — | — | — | — | — | — |

**Is there a reusable idempotent-command abstraction in Rust?** No. There is an operation envelope
(`Operation`, `posting::apply`) and there is a durable queue (`jobs.rs`), but no type that says "this command,
with this key, executes at most once, and returns the previous result on replay". The ledger's uniqueness is a
**constraint**, not an abstraction: the second attempt is refused with a database error rather than answered with
the first result, and it does not exist for stock at all.

---

## 6. Transaction and consistency model

- One `posting::apply` call = one transaction (`posting.rs:169` and siblings). Stock movement, its batches, its
  ledger event and its entries share that transaction — **proven** by the receipt trace in §8.
- **No transaction is passed across module boundaries.** `Operation` is a data envelope; there is no
  `&mut Transaction` in its signature, so a caller cannot compose two operations atomically. The only way to get
  both effects atomically is for the Rust side to implement them as one operation type.
- Workflow state lives in **SQLite**, so no Rust transaction can include it. A workflow transition and its
  accounting effect are two independent commits in two databases.
- Event publication is **not** a transactional outbox for business events: nothing writes the outbox from the
  accounting path, so there is no dual-write here — and equally no way to publish an event atomically with a
  posting.
- External document storage (Docling artifacts, SQLite) is reconciled, not transactional (`index-reconcile`).
- **Partial success is possible and normal** for any chain longer than one operation: steps commit independently.

---

## 7. Failure and recovery

| scenario | current behaviour | proven by test? |
|---|---|---|
| crash before commit | transaction rolled back; nothing posted | **yes** (posting tests) |
| crash after commit, before response | caller may retry; duplicate prevented **only** if `source_ref` was set (ledger unique); for stock, **no protection** | partially (ledger) |
| event delivered twice (indexing) | absorbed by `UNIQUE(topic,idempotency_key)` | yes (`indexing_jobs`) |
| event delivered twice (business) | not applicable — no business events | n/a |
| worker restarted mid-execution (indexing) | lease expiry, reclaim | yes |
| concurrent same trigger (stock) | **hangs** — two identical concurrent issues never returned; `pg_stat_activity`/`pg_locks` show **no** database wait, so the block is in the Node path | no; recorded `CONCURRENCY_ROOT_CAUSE_PARTIAL` |
| downstream module unavailable | the post fails; the earlier steps stay committed | no chain-level test |
| invalid business state | refused by validation (`warehouse`, `item`, account mapping) | yes |
| approval denied | JS proposal stays unposted; nothing was attempted | yes (`wave4-proposals`) |
| transaction rollback | standard PG rollback | yes |
| outbox publication failure | indexing: retry/backoff/abandon | yes |
| partial document-storage failure | review opened + reconciler | yes (`index-reconcile`) |

---

## 8. Trace of the successful scoped receipt (`d290da8`)

```
server.js  executeTool "record_stock_movement"
  1. resolve currency (now mandatory), quantity decimal string, item in core.items (fallback objects),
     warehouse in core.warehouses            ← evidence: handler in server.js
  2. JS pre-check: existing movement for (item, warehouse, movement_type, source_ref) → duplicate:true
  3. ledger/core.js applyRust(op)  → POST /api/ledger/apply {op}, Authorization: Bearer <token>
  4. patia-api server.rs:224  require_auth + gate(Action::LedgerPost) → ResolvedContext
  5. server.rs apply_inner → posting::apply(client, &op)            posting.rs:141
  6. operation_type "stock_movement" → stock::apply                 posting.rs:146
  7. movement_type ∈ {receipt,issue,adjustment,transfer}            stock.rs:74-82
  8. warehouse required (transfer needs two, must differ)           stock.rs:96-125
  9. validation: count(*) FROM core.warehouses WHERE id = ANY($1) AND is_active   stock.rs:115-123
 10. account mapping by (movement_type, context), must be 'approved' stock.rs:136-145
 11. INSERT ledger.events (event_type, source_ref, …)               posting.rs:96
        ↳ uq_events_source_ref_type enforced here                  schema.sql:95
 12. INSERT ledger.entries ×2 (dr inventory / cr GRNI)              stock.rs:197-198
 13. INSERT core.stock_movements (…, source_ref, tags)              stock.rs:153
 14. INSERT core.batches (item, receipt_movement_id, unit_cost, …, warehouse_id)   stock.rs:239
 15. tx.commit()                                                    posting.rs:169
```

**Where idempotency is enforced:** step 11 by the **database** (unique on `source_ref,event_type`) — but only
because the caller supplied `source_ref`. **Where it is absent:** steps 13–14 have **no** constraint; the only
protection there is step 2, an application pre-check that is not atomic and can be bypassed by calling
`/api/ledger/apply` directly.

**The defect and its fix:** the original tool never put `source_ref` into the operation, so step 11's index was
disabled (`WHERE source_ref IS NOT NULL`) and the replay created a second movement and batch. The fix added
`source_ref` and a JS pre-check. The **correct** durable fix is a database constraint on the movement, i.e.
proposed migration 010 — the JS guard must not be treated as the guarantee.

---

## 9. Gaps, with locations

| # | gap | location |
|---|---|---|
| G1 | no cross-operation transaction: `Operation` cannot carry or share a `Transaction` | `model.rs:31`, `posting.rs:169` |
| G2 | no event publication from postings | `crates/patia-accounting/src/*` (absent) |
| G3 | no subscriptions/handlers/scheduler | `patia-runtime` (absent), `patia-api` routes only |
| G4 | business workflows live in SQLite, outside any Rust transaction | `server.js:70` |
| G5 | stock has no DB-level idempotency | `schema.sql:511`, proposed `010` unapplied |
| G6 | ledger uniqueness is global, not tenant-scoped | `schema.sql:95`; ledger tables have no tenant columns |
| G7 | duplicate refusal returns a DB error, not the original result — replay is not transparent | `posting.rs` (`pg_err`) |
| G8 | no idempotency for proposal approval | `ledger/proposals.js:126-185` |
| G9 | batches carry no currency, so valuation cannot be reconciled to a currency-specific ledger event | `schema.sql:472-486` |
| G10 | concurrent identical stock postings hang in the Node path (DB idle) | `server.js` handler; `CONCURRENCY_ROOT_CAUSE_PARTIAL` |

---

## 10. Existing abstractions that should be reused (not replaced)

1. **`Operation` + `posting::apply`** — the envelope and dispatch already exist; new semantics belong inside it.
2. **`patia-persistence::scoped`** — `Scope`, `ScopedTransaction`, `SET LOCAL` is the only correct way to carry
   tenant/organisation into a transaction.
3. **`platform.event_outbox` + `patia-retrieval::jobs`** — a working at-least-once queue with
   `UNIQUE(topic,idempotency_key)`, `FOR UPDATE SKIP LOCKED`, leases, backoff and failure classification. It is
   already general enough to carry a second topic; what it lacks is a handler registry and a business-event
   producer.
4. **`ledger.events` unique index** — the DB-level idempotency idiom to copy for stock (010).
5. **`patia-audit` + `ledger.chain`** — integrity evidence already exists per event.
6. **`patia-runtime::policy`** — `Action → Permission` is the gate any new trigger must pass; do not add a second
   authorisation path.

---

## 11. Recommended minimal changes, in priority order

1. **DB-enforced idempotency for stock** (migration 010, already drafted): unique
   `(movement_type, item_id, source_ref) WHERE source_ref IS NOT NULL`. Define the semantics questions first —
   scope is global today, and a genuine repeat needs a distinct reference. Remove reliance on the JS pre-check.
2. **Make replay transparent**: catch `23505` in the Rust core and return the **existing** event/movement instead
   of an error, so a retry is idempotent rather than merely refused.
3. **Generalise the outbox by topic** instead of adding a queue: a `handler` table or match on `topic`, with the
   existing lease/backoff machinery reused. The smallest business topic is the one that closes the GRN→GRNI chain.
4. **One operation type that spans the chain** where atomicity is required (receipt + GRNI + workflow step) —
   because only inside one `posting::apply` call can two modules share a transaction today.
5. **Currency on batches** (G9) before any multi-currency stock claim.
6. **Diagnose the concurrent-post hang** (G10) — three timestamps in the handler.

---

## 12. The question the audit had to answer

**Does Pat_IA already possess a reusable Rust runtime mechanism for executing, coordinating, deduplicating and
recovering multi-module business operations triggered by events?**

**Partly — and the missing half is coordination, not execution.**

*Execution* is real: `Operation` + `posting::apply` + per-operation transactions, with DB-enforced idempotency for
ledger events, tenant context propagation, permission gating and an audit chain. A stock receipt demonstrably
posts movement, batches, GRNI event and entries atomically (`d290da8`).

*Coordination* is absent: no event publication from postings, no subscriptions, no scheduler, no handler registry,
no cross-operation transaction, no compensation, no chain record. Workflow state lives in a different database.
What exists for coordination is a **queue used by one consumer** (indexing), and it is genuinely reusable for
delivery/retry/leases — but it has never carried a business event.

*Deduplication* is **per-mechanism, not a mechanism**: a unique index on ledger events, a unique key on outbox
jobs, and nothing for stock. There is no idempotent-command abstraction to extend; the smallest honest extension is
(i) the stock constraint from 010, (ii) transparent replay in the core, and (iii) a second outbox topic with a
handler, reusing the existing leases and backoff — **not** a new generic idempotency table.
