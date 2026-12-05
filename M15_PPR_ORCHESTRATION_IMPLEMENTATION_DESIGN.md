# M15 design — PPR durable business orchestration and idempotent execution

**Design only.** Nothing implemented, nothing migrated, nothing committed.
Base: `m12-p0a-isolation` at `9701654`; companion audit `M15_PPR_CROSS_MODULE_EXECUTION_AUDIT.md`.

---

## 1. Executive architecture decision

**Extend the existing three pieces; invent nothing.**
The outbox already carries a `topic`, the queue already leases and retries, and the operation envelope already
dispatches typed business operations. What is missing is (a) a **tenant-scoped operation identity** with a stored
result, (b) an **outbox producer inside the accounting transaction**, (c) a **handler dispatch on topic**, and
(d) a **durable process record for chains longer than one operation**.

```
Node/MCP ─► patia-api ─► posting::apply ─┬─► business tables (ledger/core)  ─┐ one PostgreSQL transaction
                                          ├─► platform.operation (idempotency + result)
                                          └─► platform.event_outbox (event)   ─┘
                                                     │ (same commit)
                          patia-worker (new binary, reuses patia-retrieval::jobs)
                                                     │ claim by topic + lease
                                                     ▼
                                   handler(topic) ─► next operation or process step
                                                     │
                                     platform.process_instance / process_step / approval
```

Three rules the design holds to:
1. **Exactly-once business effect, at-least-once delivery.** Never claim exactly-once delivery.
2. **Every business write is guarded by a database-enforced tenant-scoped idempotency record in the same
   transaction.** No application pre-check is ever the guarantee.
3. **No long transaction spans a human decision, a document conversion or an external call.** Those are process
   steps, not transaction steps.

---

## 2. Verified current state (and corrections to the audit)

### 2.1 Paths in this design brief that do not exist

The brief names `crates/patia-accounting/src/scoped.rs` and `crates/patia-accounting/src/server.rs`. **Neither
exists.** `patia-accounting/src` is `lib.rs, main.rs, model.rs, money.rs, posting.rs, stock.rs`. The actual homes are
`crates/patia-persistence/src/scoped.rs` and `crates/patia-api/src/server.rs`.

### 2.2 Audit correction — `idempotency.rs` exists but is inert

I previously reported "no idempotent-command abstraction". More precisely:

- `crates/patia-persistence/src/idempotency.rs` (58 lines) defines **`IdempotencyKey(String)`** with `new`,
  `parse`, `as_str` — validation only: **no storage, no execution, no replay, no callers** (`grep -rn
  "idempotency::" crates/` → only the `pub mod` declaration at `lib.rs:15`).
- The substantive audit conclusion stands, but the **newtype should be reused**, not reinvented.

### 2.3 Audit correction — the outbox was designed for business events

`migrations/pg/002_platform.sql:170-184` defines `platform.event_outbox` with
`outbox_id, tenant_id, organisation_id, topic, payload, idempotency_key, state
(pending|delivered|failed|abandoned), attempts, last_error, next_attempt_at, created_at, delivered_at,
UNIQUE (topic, idempotency_key)` — and the `topic` comment is literally `'aeat.sif.submit'`.

So the outbox is **already generic**; only the indexing pipeline uses it (`patia-retrieval/src/jobs.rs`,
`TOPIC_INDEX_DOCUMENT`). Extension is additive, and the existing unique key is exactly what duplicate delivery needs.

### 2.4 Migration state

| file | status |
|---|---|
| `schema.sql` (ledger + core + platform base) | applied in disposable clusters; **live `core` is M6-level** (no `ledger.chain`, no `platform`) |
| `migrations/pg/002_platform.sql` | applied in clusters (creates `platform.event_outbox`) |
| `migrations/pg/003_fx_rates.sql` | applied in clusters |
| `proposed/004…009` | **unapplied** (RLS hardening, joint index, org isolation, eval, doc revisions, indexing jobs) |
| `proposed/010_stock_idempotency.sql` | **unapplied**, and **this design supersedes its key** (§4.4) |

### 2.5 What is genuinely reusable

| piece | location | reuse |
|---|---|---|
| `Operation` envelope + dispatch | `crates/patia-accounting/src/model.rs:31`, `posting.rs:141` | new operation types and event emission live here |
| per-op transaction | `posting.rs:169/211/252/292` | to be lifted one level for composite ops (§5) |
| scope propagation | `crates/patia-persistence/src/scoped.rs:125-136` | the only correct way to carry tenant/org |
| permission gate | `crates/patia-runtime/src/policy.rs` (`Action`, `AccessRequest`), `patia-api/src/server.rs:224` | every trigger must pass it |
| lease + retry + classification | `crates/patia-retrieval/src/jobs.rs:119` (`RetryPolicy`), `:231` (`claim_jobs`, `SKIP LOCKED`), `renew_lease`, `complete`, `fail` | the queue to generalise |
| audit chain | `ledger.chain` (`schema.sql:290`), `verify_chain()` (`patia-accounting/src/main.rs:152`) | event integrity |
| IdempotencyKey newtype | `patia-persistence/src/idempotency.rs` | validation reused as-is |

---

## 3. Component architecture

### A. Operation execution (existing, extended)
Responsibilities stay: validate → authorise → open transaction → apply → write ledger/core rows → **write
`platform.operation`** → **write `platform.event_outbox`** → commit. It records the operation's durable identity and
its serialisable result **inside the same transaction**, which is what makes replay possible.

### B. Event outbox (existing table, additive columns)
| concern | design |
|---|---|
| event identity | `outbox_id` (existing UUID) |
| type + version | new `event_type TEXT`, `event_version INT NOT NULL DEFAULT 1` |
| scope | existing `tenant_id`, `organisation_id` (organisation nullable only for tenant-wide events) |
| aggregate | new `aggregate_type`, `aggregate_id` (e.g. `stock_movement`, movement id) |
| payload | existing `payload JSONB` + new `payload_schema` (name) — the JSON schema version is explicit, not implied |
| delivery status | existing `state` + `'processing'` (proposed in `009`), `lease_until`, `claimed_by` |
| retry/failure | existing `attempts`, `last_error`, `next_attempt_at` + `error_class` (from `009`) |
| correlation/causation | new `correlation_id`, `causation_id` (both UUID, nullable) |
| retention | `delivered_at` + a retention job; events are never deleted before their process step is terminal |

**Publishability rule:** the outbox row is written by the same transaction that writes the business effect, so an
event cannot exist for an uncommitted operation. No dual write.

### C. Queue and workers — reuse `jobs.rs`, do not fork it
What changes (and only this):
1. `TOPIC_INDEX_DOCUMENT` becomes one of a **registered set of topics**; `claim_jobs` already takes the topic
   implicitly through the query — it must take `topics: &[String]` so one worker can serve several.
2. A **handler registry**: `fn handle(topic: &str, payload: &Value, scope: &Scope) -> Result<EventOutcome>`, with
   `EventOutcome::{Done, Retry(FailureClass, String), Terminal(String)}` reusing the existing
   `FailureClass::{Transient, Permanent, Authorisation}`.
3. Nothing else: leases, `SKIP LOCKED`, backoff, `abandoned`, `JobStats` and shutdown handling already exist and are
   tested (`crates/patia-retrieval/tests/indexing_jobs.rs`).

**What must NOT be assumed:** the indexing worker's *payload* semantics (documents, digests, indexing jobs) do not
generalise; only its **queue mechanics** do. A business topic needs its own handler and its own idempotency
identity (§4).

### D. Business-process coordinator
A process record coordinates steps that must not share a transaction. It is **not** the outbox and **not** the job
queue: the outbox carries events, the queue carries deliveries, the process carries *state*.

Tables (design proposal, `platform` schema — justified in §10):

```sql
-- DESIGN PROPOSAL — not a migration
CREATE TABLE platform.process_instance (
    process_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    organisation_id UUID NOT NULL,
    process_type    TEXT NOT NULL,            -- 'purchase_to_payment'
    process_version INT  NOT NULL DEFAULT 1,
    correlation_id  UUID NOT NULL,
    initiated_by    UUID,                     -- actor, null for agent/worker
    initiating_operation_id UUID,             -- platform.operation.operation_id
    status          TEXT NOT NULL CHECK (status IN
                      ('running','awaiting_approval','blocked','completed','failed','cancelled')),
    current_step    TEXT,
    resume_token    TEXT,                     -- opaque; survives restarts
    context         JSONB NOT NULL DEFAULT '{}'::jsonb,  -- business keys (po id, grn id…), never money
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, organisation_id, correlation_id)
);

CREATE TABLE platform.process_step (
    step_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    process_id     UUID NOT NULL REFERENCES platform.process_instance(process_id) ON DELETE CASCADE,
    step_name      TEXT NOT NULL,
    step_sequence  INT  NOT NULL,
    status         TEXT NOT NULL CHECK (status IN
                     ('pending','leased','committed','failed','skipped','needs_human')),
    operation_id   UUID,                      -- platform.operation.operation_id, when this step posted
    event_id       UUID,                      -- outbox row that caused/announced it
    attempts       INT  NOT NULL DEFAULT 0,
    lease_owner    TEXT,
    lease_until    TIMESTAMPTZ,
    last_error     TEXT,
    error_class    TEXT CHECK (error_class IN ('transient','permanent','authorisation')),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (process_id, step_name)
);
```

**Why separate from the outbox:** an outbox row is a *message* with a delivery state; a process step is a *business
fact* with an attempt history and a place in a sequence. Collapsing them would make "delivered" and "done" the same
word, which is precisely the confusion this milestone is meant to remove.

---

## 4. Canonical idempotency model

### 4.1 Identity

```sql
-- DESIGN PROPOSAL
CREATE TABLE platform.operation (
    operation_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id      UUID NOT NULL,
    organisation_id UUID NOT NULL,
    idempotency_key TEXT NOT NULL,
    request_hash   TEXT NOT NULL,             -- SHA-256 of the canonical request (§4.2)
    operation_type TEXT NOT NULL,
    source_type    TEXT,                      -- 'purchase_order', 'goods_receipt', null for ad-hoc
    source_id      TEXT,
    source_line_id TEXT,
    status         TEXT NOT NULL CHECK (status IN ('committed','rejected')),
    result         JSONB,                     -- original business result, for replay
    ledger_event_id UUID,
    movement_id     UUID,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, organisation_id, idempotency_key)
);
CREATE UNIQUE INDEX uq_operation_source
    ON platform.operation (tenant_id, organisation_id, operation_type, source_type, source_id, coalesce(source_line_id,''), coalesce(scope_dims,'{}'))
    WHERE source_id IS NOT NULL;
```

**Which fields are mandatory / optional / inappropriate**

| field | verdict |
|---|---|
| tenant, organisation | **mandatory** — scope is never inferred, and it is what fixes the ledger's global-collision problem |
| `operation_type` | **mandatory** — same receipt and same issue may share a document reference |
| `source_type`, `source_id` | **mandatory for document-driven operations**; the *canonical* reference |
| `source_line_id` | **optional but part of the key when present** — two lines of one PO are two operations |
| scope dimensions (warehouse, item for a multi-warehouse split) | **optional, part of the key when present** — a partial receipt into two warehouses is two movements |
| explicit `idempotency_key` | **optional override**; when supplied it wins, and the derived identity is not used |
| caller-supplied request body | **never** part of identity (only of the fingerprint) |
| timestamps, sequence numbers, retry counts | **inappropriate** — they change on retry |

### 4.2 Fingerprint

`request_hash = sha256(canonical_json(request_normalised))` where normalisation is defined, not "hash the JSON":

- keys sorted, UTF-8, no whitespace; arrays keep order (order is semantic for lines);
- **decimals as strings** in the source's scale (`"4.00"`, never `4.0`); no floats anywhere;
- dates `YYYY-MM-DD`, timestamps RFC 3339 UTC with `Z`;
- identifiers uppercased only where the domain does (currency, sku, document type); otherwise byte-exact;
- absent field ≠ null: absent is omitted, explicit null is `null` — the two are different requests;
- unknown fields rejected before hashing (no silent drift);
- `idempotency_key` and `source_*` excluded from the hash (they are identity, not content).

### 4.3 Semantics

| situation | behaviour |
|---|---|
| new key | execute; insert `platform.operation` **in the same transaction** |
| same key, same `request_hash` | **return the stored `result`** with `replayed: true`, HTTP 200 |
| same key, different `request_hash` | `409 IDEMPOTENCY_CONFLICT` with both hashes, never executed |
| concurrent identical | one commits; the loser's insert hits `23505`, its transaction **aborts**, it opens a **new transaction**, reads the winner's row, returns the same result |
| concurrent conflicting | one wins; the other gets `409` from the same path |
| client timeout after commit | retry returns the original result (this is the whole point) |
| worker restart | same as above — the row is the record |
| missing source reference | **explicitly refused** unless an `idempotency_key` is supplied: `400 SOURCE_REFERENCE_REQUIRED`. Never silently unprotected (this is the defect from `d290da8`) |
| existing operation with an unreconstructable result | `status='committed'` but `result IS NULL` → return `200` with ids + `result_unavailable: true`; never re-execute |

### 4.4 PostgreSQL `23505` and transaction abort — the part that must be designed, not assumed

A unique violation **aborts the current transaction**; it cannot continue. Therefore:

1. The operation inserts `platform.operation` **first** in its transaction (cheap, and it serialises concurrent
   attempts through the unique index).
2. On `23505`: **roll back the whole transaction** (the business effect was never applied), then open a **fresh
   transaction** to read the winner's row and answer.
3. Do **not** use a savepoint to continue after `23505` for the purpose of then applying a business effect: a
   savepoint would let the loser continue with a partially-different code path, which is harder to reason about than
   "lose cleanly, re-read".
4. Insert-order matters: idempotency row → business rows → outbox row, all in one transaction. If the outbox insert
   fails, the whole operation rolls back (no business effect without its event).

### 4.5 The existing global ledger constraint

`uq_events_source_ref_type (source_ref, event_type) WHERE source_ref IS NOT NULL` (`schema.sql:95`) is:

- **genuinely unsafe across tenants** — `ledger.events` has no tenant column, so two organisations with the same
  document reference collide today;
- **too coarse for lines** — one PO can legitimately produce several receipt events with the same `source_ref`;
- **the only working protection**, and it caught nothing on the replay because the tool omitted `source_ref`.

**Recommendation: retain it (do not weaken), and supplement it.**
Stage 1 adds `platform.operation` with the tenant-scoped key. Once every writer supplies a namespaced
`source_ref` (design: `source_ref = '<source_type>:<source_id>[:<line>]'`), the ledger index remains a correct
*additional* barrier for the ledger itself. Replacing it is a later, separate change requiring an equivalent
guarantee over `ledger.events` including tenant identity — and `ledger.events` has no tenant column, so that is a
schema change to be designed on its own (recorded, not proposed here).

`proposed/010_stock_idempotency.sql` is **superseded** by `platform.operation`: its
`(movement_type, item_id, source_ref)` key would collapse partial receipts and multi-line receipts into one, which
is exactly the mistake this section avoids. It should be withdrawn rather than amended.

---

## 5. Transaction and composition design

### Pattern A — composite atomic operation

Today each operation type opens its own transaction (`posting.rs:169/211/252/292`), so two capabilities cannot share
one. Minimal change:

```rust
// DESIGN PROPOSAL
pub fn apply(client: &mut Client, op: &Operation) -> Result<Value>          // existing public API, unchanged
pub fn apply_in_tx(tx: &mut Transaction<'_>, op: &Operation) -> Result<Value> // NEW: no transaction handling
```
`apply` becomes: `let mut tx = client.transaction()?; let r = apply_in_tx(&mut tx, op)?; tx.commit()?; Ok(r)`.
Each existing handler is moved from `client.transaction()` to operating on the passed `tx` — a mechanical change
with no behaviour change, protected by the existing conformance gate (20 cases).

Then a composite operation type (`goods_receipt`) calls `stock::apply_in_tx` **and** the invoice-matching
capability **in the same `tx`**, with idempotency and outbox written by the caller of `apply_in_tx`.

Constraints held: validation before mutation (each sub-capability validates first), a single audit/outbox insert,
no nested `transaction()` calls (enforced by making `apply_in_tx` the only path that takes a `&mut Transaction`).

### Pattern B — durable asynchronous process

Each step is an **individually committed operation** that also writes its event. The coordinator:

1. selects the next step from `process_step` where `status='pending'` and all dependencies are `committed`;
2. gives it the stable identity `idempotency_key = 'proc:{process_id}:{step_name}'` (so a retry of the same step is
   the same business effect);
3. invokes the operation through the normal `patia-api` path (permission gate included);
4. the operation commits business effect + event + `platform.operation` atomically;
5. the worker marks `process_step` `committed` **with the operation id**;
6. advances `process_instance.current_step`.

**Crash between 4 and 5** (the window the brief asks about): the step is `leased` with a lease, and the operation did
commit. Recovery must **not** re-run the step blindly. Instead the coordinator:
- re-reads `platform.operation` for `idempotency_key = proc:{id}:{step}`;
- if it exists and is `committed` → mark the step `committed` from the stored result (no second effect);
- if it does not exist → the operation never committed; re-run under the same key (safe, because the key is the
  guarantee);
- if it exists with a **different** request hash → the step's definition changed under a live process → `failed`,
  needs human (never retried).

That is the durable answer: **the operation row, not the worker's memory, says whether the step happened.**

### Compensation

| operation | compensable? | how |
|---|---|---|
| stock receipt | **yes** | an explicit `issue`/`adjustment` with its own `source_ref` — never deleting the receipt |
| journal entry (invoice/payment) | **yes** | the existing `reversal` operation type (`posting.rs:145`) |
| stock issue consumed in production | **yes, only before the FG movement** | reversal issue; afterwards manual |
| batch consumption | **no** | batches are historical; compensation is a new movement |
| approval decision | **no** | decisions are immutable; cancellation is a new process state |
| posted accounting record | **never deletion or mutation** | reversal only (the DB triggers enforce immutability) |

---

## 6. GRN → GRNI reference workflow (first target chain)

| # | transition | trigger | module | permissions/scope | tx boundary | idempotency identity | outbox event | process transition | retry | approval | failure behaviour |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | PO issued | user/agent | procurement (JS today) | procurement, org scope | SQLite/PG op | `proc:{id}:po` | `po.issued` | `created→running` | transient | none | no stock effect yet |
| 2 | **goods receipt posted** | `po.issued` **or** direct call | `patia-accounting::stock` | warehouse/accounting, org | **one atomic tx**: movement + batches + GRNI event + entries + `platform.operation` + outbox | `proc:{id}:grn` or `GRN:<id>` | `grn.posted` | `running→awaiting_invoice` | transient only | none (receipt is not a payment decision) | rollback; nothing partial |
| 3 | inventory valuation | part of 2 | stock/batches | — | same tx | — | — | — | — | — | — |
| 4 | GRNI posting | part of 2 | `stock.rs:136-198` | — | same tx | — | included in `grn.posted` | — | — | — | — |
| 5 | **supplier invoice matched** | `grn.posted` event | accounting | accounting, org | one tx: match + variance + entries + `platform.operation` + outbox | `INV:<invoice_id>` | `invoice.matched` | `awaiting_invoice→awaiting_approval` | transient | **yes if policy requires** | mismatch → `needs_human`, no posting |
| 6 | approval decision | human | approvals (§7) | approver per **policy data** | one tx: decision + `process_step` | `approval:{step_id}` | `approval.granted/denied` | `awaiting_approval→running/failed` | none | — | denial is terminal, reversible only by a new process |
| 7 | payment released | `approval.granted` | accounting | finance, org | one tx: payment + clearing GRNI + outbox | `PAY:<id>` | `payment.posted` | `running→completed` | transient | per policy | reversal only |

**Atomic vs asynchronous:** step 2 is atomic internally (one operation, one transaction). Steps 2→5→6→7 are
**asynchronous**, coordinated by process state and events. No transaction spans a human decision.

**Accounting rules enforced by identity, not by hope:**
- a second GRN for the same PO line cannot increase stock twice — different `source_line_id` is a *different*
  operation, the same line is the *same* key and replayed;
- a later invoice match cannot create another receipt — `invoice.matched` performs no stock write at all;
- an issue cannot deduct twice — `WO:<id>:<line>` is the key, and a BOM consumption and a physical issue for the same
  line must share one key or be explicitly two keys with distinct scope (design decision D3).

---

## 7. Human approval integration

Design proposal (`platform` schema; SQLite approval tables stay untouched and keep working):

```sql
CREATE TABLE platform.approval_request (
    approval_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     UUID NOT NULL, organisation_id UUID NOT NULL,
    process_id    UUID REFERENCES platform.process_instance(process_id),
    step_name     TEXT,
    subject_type  TEXT NOT NULL, subject_id TEXT NOT NULL,
    required_role TEXT NOT NULL,          -- from policy data, never from the caller
    policy_id     TEXT,                   -- which policy obliged this approval
    status        TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','expired','cancelled')),
    requested_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at    TIMESTAMPTZ,
    UNIQUE (process_id, step_name)        -- duplicate request prevention
);
CREATE TABLE platform.approval_decision (
    decision_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    approval_id  UUID NOT NULL REFERENCES platform.approval_request(approval_id),
    actor_id     UUID NOT NULL, actor_role TEXT NOT NULL,
    organisation_id UUID NOT NULL,
    decision     TEXT NOT NULL CHECK (decision IN ('approved','rejected')),
    note         TEXT, decided_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (approval_id)                  -- exactly one decision, immutable
);
```
Rules: append-only decisions (no UPDATE/DELETE grant); the authority check reads **policy data**
(`platform` configuration / `security_roles`), not tenant membership; a worker can only *request* an approval, never
satisfy one; the resume path re-reads `approval_decision` inside the step's transaction, so a retry, restart or
direct API call cannot skip the gate; expiry is a process transition (`expired`), not a deletion.

**No approval thresholds are invented here.** Until an approval policy exists as data, the gate stays
`UNSUPPORTED_TASK` and the chain stops at `awaiting_approval` (this is the same finding as M13 Phase 3).

---

## 8. Currency and batch valuation

The measured defect: a EUR receipt produced a **USD** ledger event, because `batches` has no currency and
`posting.js:69` defaults. Adding a `currency` column is not sufficient.

Design: a batch carries **both** amounts and the provenance of the conversion.

```sql
-- DESIGN PROPOSAL
ALTER TABLE core.batches
  ADD COLUMN txn_currency CHAR(3),              -- currency of the purchase document
  ADD COLUMN txn_unit_cost NUMERIC(18,4),       -- cost in txn_currency (what was paid)
  ADD COLUMN functional_unit_cost NUMERIC(18,4),-- cost in the entity's functional currency (what is valued)
  ADD COLUMN fx_rate NUMERIC(18,8),             -- functional per txn
  ADD COLUMN fx_rate_date DATE,                 -- the date the rate applies to (IAS 21 spot on the transaction date)
  ADD COLUMN fx_rate_source TEXT;               -- 'ledger.fx_rates:<id>' — provenance, not a free string
```

Semantics:
- **valuation is in functional currency** (`functional_unit_cost`), and that is what inventory balances and COGS use;
- the ledger entry keeps its transaction currency plus a functional amount (the ledger already stores currency per
  entry, `ledger.entries.currency`);
- reconciliation test: `sum(batches.functional_unit_cost × quantity_remaining)` must equal the inventory account
  balance **in functional currency** — the check that would have caught the EUR/USD defect;
- exchange differences on later settlement are posted through the existing FX boundary model
  (`ledger/fx.js` `postBoundary`), never by editing batch cost;
- partial receipts: each receipt creates its own batch with its own rate; weighted average is computed over
  functional amounts, not over transaction amounts.

This is a **separate workstream** (stage 8) because it changes valuation semantics, not orchestration.

---

## 9. Failure-injection matrix

| # | situation | committed | not committed | durable state | retry does | compensation | duplicate prevention |
|---|---|---|---|---|---|---|---|
| 1 | crash before tx starts | nothing | everything | none | runs first time | no | n/a |
| 2 | crash during tx | nothing (aborted) | everything | none | runs first time | no | n/a |
| 3 | **business commits, worker crashes before ack** | business + operation + event | job state | `platform.operation` committed; outbox `pending`; lease held | lease expires → reclaim → operation row found → **replayed, no second effect** | no | idempotency row + outbox key |
| 4 | outbox row commits, publisher crashes | business + event | delivery | event `pending` | claim again | no | `attempts`, lease |
| 5 | event delivered twice | business (once) | — | same | handler's operation replays | no | operation key = `evt:{event_id}:{step}` |
| 6 | two workers claim same operation | one | other | unique index decides | loser reads winner | no | DB unique, then fresh tx |
| 7 | lease expires while worker still running | maybe | — | lease expired | second worker claims; **first may still commit** → the operation key makes the second a replay | no | operation key (this is why the key, not the lease, is the guarantee) |
| 8 | downstream module unavailable | earlier steps | this step | step `failed` transient | backoff | no | step key |
| 9 | fails after two successful steps | steps 1–2 | step 3+ | process `failed`, steps recorded | resume from step 3 | reversal of 1–2 if policy allows | step keys |
| 10 | approval pending | steps before | everything after | `awaiting_approval` | does nothing (no retry storm) | no | single approval request per step |
| 11 | approval rejected | steps before | after | `rejected`, process `failed` | terminal | new process to reverse | immutable decision |
| 12 | same key, altered payload | nothing | everything | none | `409` | no | request hash |
| 13 | client timeout after commit | everything | response | operation committed | replay returns result | no | operation key |
| 14 | worker restarts after abandoned lease | job aborted/abandoned | — | `abandoned` + reason | operator requeues explicitly | no | key unchanged |
| 15 | malformed/permanently invalid event | nothing | — | `error_class='permanent'` → `abandoned` | not retried | human | n/a |
| 16 | scope absent/invalid | nothing | everything | none | fails closed | no | RLS + explicit scope check |
| 17 | permission revoked mid-process | earlier steps | this step | `authorisation` class → abandoned | **not retried** (the measured lesson from the indexer) | human | n/a |
| 18 | doc in storage, no DB row (or reverse) | one side | other | reconciler finds orphan | idempotent reconcile | no | artifact digest + idempotency key |
| 19 | index job retried while business event pending | independent | — | two outbox rows, different topics | each topic handled separately | no | per-topic unique keys |
| 20 | duplicate receipt via a different API path | one | other | — | second path hits the **same operation key** | no | key is path-independent (this is why it is not a JS guard) |

**The crash window between business commit and step completion (row 3)** is explicitly covered: the operation row is
written *in* the business transaction, so "did the step happen?" is answerable from PostgreSQL alone.

---

## 10. Security and tenant isolation

- Tenant/organisation come from the **server-derived** context (`patia-api/src/identity.rs`), never from the payload;
  `ScopedTransaction` sets `SET LOCAL` (`scoped.rs:125-136`) and RLS applies (`pat_app`, NOBYPASSRLS).
- `platform.operation` is keyed **with** tenant and organisation, which is what removes the ledger's global collision.
- Every new table enables `FORCE ROW LEVEL SECURITY` with a tenant/organisation policy, following the existing
  pattern (`proposed/004`, `006`).
- **Workers never run under an implicit global tenant**: the worker derives `Scope` from the outbox row's
  `tenant_id`/`organisation_id` and opens a scoped transaction per job — the same rule the indexer already
  follows (`jobs.rs` + `Scope::organisation`).
- Permission is re-checked **per step**, not once per process: a revoked permission must stop the next step
  (`FailureClass::Authorisation`, no retry).
- Auditable actor: user-triggered → the session actor; unattended → a service actor recorded in `patia-audit` and
  in `platform.operation` (`initiated_by`).

---

## 11. PostgreSQL-only compatibility

| dependency | today | required for orchestration |
|---|---|---|
| workflow state | **SQLite** `workflow_instances` (`server.js:70`) | `platform.process_instance/step` (design) — SQLite stays for UI until the planned move |
| approvals | **SQLite** `ledger_proposals` (+ `security_audit`) | `platform.approval_*` (design); JS keeps working, Rust never reads SQLite |
| identity/permissions | SQLite `persons`, `person_scopes` + `security/people.js` | Rust already uses `platform.membership`; no change needed for orchestration |
| audit | `patia-audit` + `ledger.chain` (PG) | reused |
| indexing queue | `platform.event_outbox` (PG) | reused and extended |
| document/object storage | **filesystem** + SQLite artifact rows | out of transaction scope; reconciled (`documents/index-reconcile.js`) |

**No orchestration component may read SQLite.** The coordinator is a Rust binary; it reads PostgreSQL only. File
storage consistency stays with the existing reconciler, extended to a second topic
(`storage.reconcile`), which is idempotent by digest.

---

## 12. Phased implementation plan

| stage | content | migration | backward compatibility | acceptance |
|---|---|---|---|---|
| **1** | `platform.operation` + canonical identity + fingerprint + tenant-scoped key | new proposed migration (design only here) | additive; existing operations keep working via a synthesised key | same-key replay returns result; conflict 409; concurrent → one effect; **tenant-scoped** (two orgs may reuse a reference) |
| **2** | transparent replay in `posting::apply` (`23505` → fresh tx → stored result); withdraw proposed 010 | none | public API unchanged | replay after timeout returns original ids; no duplicate movement/batch/event |
| **3** | outbox producer inside the accounting tx; `event_type/version`, correlation/causation, `processing`/lease (from 009) | extend proposed 009 (unapplied) | indexer unaffected (same table, same key) | event exists iff business commits; killing the process mid-tx leaves neither |
| **4** | generalise `jobs.rs` to `topics: &[String]` + handler registry | none | `patia-indexer` becomes one handler | two topics drained by one worker; unknown topic → permanent failure |
| **5** | `process_instance/step` + coordinator; GRN→GRNI chain | new proposed migration | JS workflow untouched | chain runs unattended; crash between commit and step completion resumes without a second effect |
| **6** | `approval_request/decision` + gate in the chain | new proposed migration | SQLite approvals untouched | a retry/restart/direct call cannot bypass a pending approval; rejection is terminal |
| **7** | `apply_in_tx` + composite `goods_receipt` | none | 20 conformance cases must stay green | composite rolls back wholly on a failure in its second half |
| **8** | batch currency + functional valuation + reconciliation check | separate proposed migration | existing batches need backfill **decision** | `sum(functional cost)` equals inventory balance; EUR/USD defect cannot recur |
| **9** | diagnose `G10` concurrent-post hang (three timestamps in the Node path) | none | — | two concurrent identical posts both return (one result, one replay) |

Order rationale: 1–2 are the guarantee; 3–4 make events deliverable; 5 needs both; 6 needs 5; 7 is an optimisation
that changes `posting.rs` internals and is safer after the key exists; 8 is a separate accounting workstream; 9 is
independent and could be done at any time.

Each stage is independently deployable: 1–2 are invisible to callers, 3–4 are additive, 5–6 add tables used only by
the new worker, 7 keeps the public API, 8 is behind a flag until backfilled.

---

## 13. Tests and acceptance criteria

**Database guarantees (real PostgreSQL, no mocks):**
1. concurrent identical operations → exactly one row in `platform.operation`, one movement, one event (barrier +
   two connections).
2. same key + same payload → identical `result` JSON, `replayed: true`, no second effect.
3. same key + different payload → `409`, no effect.
4. two tenants, same `source_ref` → both succeed (this is the constraint that must **not** be global).
5. crash simulation: kill between commit and step update (the existing `PAT_INDEX_TEST_HOLD_MS` seam pattern) →
   resume marks the step committed without a second effect.
6. outbox row absent when the business tx aborts (constraint violation injected after the business write).
7. event delivered twice → handler effect once.
8. lease expiry while the original worker is still running → still one effect.
9. permission revoked between steps → step abandoned as `authorisation`, not retried.
10. approval required → no posting until a decision exists; retry does not post.
11. composite operation: failure in the second half → first half rolled back.
12. regression: the `d290da8` receipt trace reproduces exactly (movement, event, entries, 480.00, replay).

**Acceptance criteria:** every row of the matrix in §9 has a test or is explicitly `NOT_TESTED`; the conformance gate
(20 cases) and `ci-retrieval` stay green; no test weakens a threshold.

---

## 14. Risks, unresolved decisions, assumptions

**Risks**
- `ledger.events` has no tenant column: the existing unique index can collide across tenants until §4.5's follow-up.
- `G10` (concurrent post hang) is in the Node path, not the DB; if it is in the MCP handler it also affects any new
  trigger path.
- Extending the outbox touches the indexing pipeline; the shared table must be tested for both topics.
- `batches` currency backfill changes valuation; a wrong backfill silently misstates inventory.

**Assumptions (each to be confirmed)**
- one PostgreSQL database per deployment, so no distributed transaction is needed;
- the entity has a single functional currency per organisation;
- workers can be restarted at any time without coordination beyond leases;
- the JS layer keeps serving the UI; Rust orchestration does not need to read SQLite.

---

## 15. Decisions required before implementation

| # | decision | options | recommendation |
|---|---|---|---|
| **D1** | idempotency scope | tenant+org (recommended) vs org-only vs global | **tenant+org** — fixes cross-tenant collision |
| **D2** | behaviour when `source_ref`/key is missing | reject (recommended) vs allow unprotected vs synthesise | **reject** with `SOURCE_REFERENCE_REQUIRED` |
| **D3** | BOM consumption vs physical issue identity | one key for both vs two keys | **one key per consumption event**, physical issue is the same movement (the accounting rule in §6) |
| **D4** | batch valuation model | add `currency` only vs dual-amount (txn + functional) + rate provenance (recommended) vs functional only | **dual-amount** with rate provenance |
| **D5** | who owns approval policy thresholds | not yet authored (M13 Phase 3 finding) | **must be authored as data** before stage 6; the gate stays unsupported until then |
| **D6** | process state home | `platform` schema (recommended) vs new schema | **`platform`** — no new schema |
| **D7** | withdraw proposed migration 010 | withdraw (recommended) vs amend | **withdraw**; `platform.operation` supersedes it |
| **D8** | `ledger.events` tenant scoping | follow-up migration (recommended) vs leave global | **follow-up**, designed separately because it is a schema change to the ledger |

---

## 16. Status

Design only. No source change, no migration, no database write, no worker activated, no commit.
The only new artefact is this document.
