# M15 investigation B — partial receipt lifecycle, end to end

**Mode:** READ_ONLY. No code, schema, migration, config or database modified. No posting, migration, seed or repair executed.

**Baseline:** repo `/Users/mehdimottaghi/projects/pat_IA`, branch `m12-p0a-isolation`, HEAD `9701654`, live PG 18.6 `core`, SQLite `pat.db`, Rust toolchain absent (source-only for the Rust core).

**Target scenario (the one to be supported):** one purchase order, 100 units, three physical deliveries of 30 / 20 / 50, each an independent receipt against the parent, with cumulative received, outstanding and completion state representable and reconstructable.

---

## 0. Verdict

**The partial-receipt lifecycle is not implemented. It is not partially implemented either — the data model has no place to put it.**

| Capability | State | Class |
|---|---|---|
| Purchase order exists as a business object | Only as a *document type* (`XDOC.PO`) whose quantities live in a JSONB/JSON payload; posts nothing | OBSERVED |
| A receipt linked to a purchase order | Linked by a **free-text `po_reference` string** in the receipt payload, plus an optional `core.documents.linked_order_id` UUID used solely to close a followup | OBSERVED |
| Multiple receipts per parent, same stock item | **Blocked in `schema.sql` + clusters** by `uq_events_source_ref_type` when callers pass the parent as `source_ref`; **allowed on live** (index absent) | TESTED (clusters) / OBSERVED (live) |
| Quantity per receipt | `core.stock_movements.quantity` (NUMERIC, one row per movement) | OBSERVED |
| Cumulative received quantity | Not stored. Computable as `SUM(quantity) WHERE source_ref = ?` **only if `source_ref` is the parent** | OBSERVED |
| Outstanding quantity | Not stored, not computable without joining two different stores (§7) | OBSERVED |
| Partial / complete status transition | No such state exists anywhere (`core.documents.status` is free `TEXT`; no `partially_received`) | OBSERVED |
| Followup when a receipt is partial | Only via `op.followup.required` supplied by the caller; nothing derives it from the delivered quantity | OBSERVED |
| Receipt → ledger link | `core.stock_movements.ledger_event_id` (set after the event) — one direction, no back-reference | OBSERVED |

Two of the requested semantics are therefore *possible* (many movements, quantities) and two are *absent* (ordering of receipts against a parent line, and outstanding). The blocker is not one constraint; it is that **the parent is a document, not an entity**, and the child is a movement, not a receipt line.

---

## 1. The four identities that are conflated today

**OBSERVED, confidence High.**

| Identity | Where it lives in code | Where it lives in data | Uniqueness scope | Mutable? |
|---|---|---|---|---|
| **Purchase document** (parent) | `documents/xdoc-catalog.js:656-676` (`XDOC.PO`); the operation object passed to `/api/ledger/apply` | `core.documents.payload` JSONB (`ledger/posting.js:266`); also a row in SQLite `documents` + extraction payload | none | yes (JSONB rewrite) |
| **Receipt document** (GRN) | `documents/xdoc-catalog.js:496-521` (`WRDOC.GRN`, `movement_type: receipt`) | same two places, as JSONB | none | yes |
| **Stock movement** | `ledger/posting.js:148-153` (JS) / `crates/patia-accounting/src/stock.rs:150-166` (Rust) | `core.stock_movements.movement_id` (PK) | PK | no triggers |
| **Ledger event** | `ledger/posting.js:47-51` / `posting.rs:97-111` | `ledger.events.event_id` (PK) + `(source_ref, event_type)` unique in `schema.sql:95` | global, tenant-blind | immutable when `posted` |
| **Operation identity** (M15 stage 1) | `crates/patia-persistence/src/idempotency.rs` `stock_identity()` | `platform.operation` (**proposed 011, not live**) | `(tenant, organisation, idempotency_key)` | written once |
| **Physical-delivery identity** (`source_operation_id`) | `crates/patia-accounting/src/model.rs:76-80` | **nowhere in the database** — only inside the derived key and fingerprint | n/a | n/a |
| **`source_ref`** | caller-supplied string | `ledger.events.source_ref`, `core.stock_movements.source_ref`, and (as `tags->>'po'`) the parent | — | — |

`source_ref` is **not one concept**. Observed usages:

| Caller | Value passed as `source_ref` | Meaning |
|---|---|---|
| `ledger/proposals.js:169` | `proposal.proposal_id` | operation identity (used *as* the idempotency guard) |
| `documents/pipeline.js:807` | `actionId` (the approved document action) | one posting per action |
| live row `core.stock_movements` | `GR-PO-4471` | **the receipt document**, not the PO |
| `crates/patia-accounting/tests/operation_idempotency.rs:186-187` | `PO-G1` for both partial receipts | **the parent document** |
| `kernel/registry.js:786` (tool `record_stock_movement`) | free text, "Document or order this movement comes from" | ambiguous by design |

So the answer to "does `source_ref` mean the parent, the receipt, the request, or several things?" is: **all of them, depending on the caller, and nothing validates the choice.**

---

## 2. The end-to-end path as it actually exists

### 2.1 Purchase order creation

```
intake (SQLite documents + filesystem)
  → extract (document_extractions.payload: fields.*, line_items[*].quantity …)
  → validate / review (human)
  → Xdoc assembly: type XDOC.PO, legs: []            documents/xdoc-catalog.js:656-676
  → core.documents row (operation_type, payload)      ledger/posting.js:264-271  (only if posted through the ledger API)
```

OBSERVED: `XDOC.PO` has `requires_ledger: 0`, `legs: []`, `next_move_type: "WRDOC.GRN"`. Its `fields` are `supplier_name, order_date, line_items:[{item_id, description, quantity, unit_price}], total_value, delivery_terms`. There is **no ordered/received/outstanding field and no line identity**: `line_items` is an array inside a JSONB blob, so a "PO line" has no key that a receipt could reference.

### 2.2 Receipt document creation

`WRDOC.GRN` (`documents/xdoc-catalog.js:496-521`) declares:

```
movement_type: "receipt", movement_context: "purchase",
fields: item_id(uuid, req), quantity(decimal, req), uom, warehouse_id(uuid, req),
        received_date, po_reference(string, req), batch, condition(ok|damaged|partial), unit_cost
legs:   Dr 1200 (payload.extended_cost)  /  Cr 2100 (payload.extended_cost)
```

OBSERVED. Note what is present and what is not:
- `po_reference` is a **string**, not a UUID/FK → the parent is identified by the paper's printed number.
- One `item_id` + one `quantity` per receipt document → **one receipt document = one item line**. A delivery of three order lines must be split into three documents, or the catalog cannot express it.
- `condition: "partial"` is the *physical* condition of the goods, documented as "Damaged/partial forces a followup" — it is **not** a "part of the order was delivered" flag. This is the closest thing in the codebase to a partial-delivery concept, and it means something else.

### 2.3 What happens when a receipt is approved (the JS path)

`documents/pipeline.js:789-830` `proposeFromAction()`:

1. Parses the document action's payload, requires `xdoc.legs`.
2. Builds `lines` from the legs with `tags: { xdoc_type, document_id, action_id }`.
3. Proposes an operation of `operation_type: "journal_entry"`, `source_ref: actionId`.
4. Nothing else. **No `stock_movement`, no batch, no warehouse, no quantity.**

So on the document path the GRN's Dr 1200 / Cr 2100 become a journal entry and **inventory is not touched**. (`OBSERVED` in code; corroborated by the live data: 40 `core.documents` rows, all `proforma_invoice`; one `core.stock_movements` row created by a different path; no movement references a document action.)

### 2.4 What happens on the stock path (the only path that moves stock)

`ledger/posting.js:116-255` `handleStockMovement(client, op)` (JS) and `crates/patia-accounting/src/stock.rs` (Rust) inside one transaction:

```
validate warehouse(s) exist and are not the same on a transfer        posting.js:121-137
resolve movement→account mapping (approved, latest version)          posting.js:139-146
INSERT core.stock_movements (…, source_ref, tags)                     posting.js:148-153 / stock.rs:150-166
receipt:  INSERT core.batches (item, receipt_movement_id, unit_cost,
          quantity_received = quantity_remaining = quantity, warehouse)
issue/adjustment/transfer: SELECT batches … FOR UPDATE, FIFO or weighted average,
          one loop writing core.movement_batch_consumption
INSERT ledger.events  (event_type = 'stock_movement_'||type, source_ref)   posting.js:47-51
INSERT ledger.entries (per line, tags)                                     posting.js:53-73
UPDATE core.stock_movements SET ledger_event_id = event                    posting.js:235
optional CREATE core.followups                                            posting.js:86-99
COMMIT  → deferred balance trigger + (declared) chain append
```

OBSERVED. The Rust core does the same in `stock.rs` with `EventDraft { event_type: "stock_movement_receipt", source_ref: op.source_ref, … }` (`stock.rs:191-193`).

**Crucially:** the receipt movement stores only `source_ref` (a string) and free-form `tags`. There is no column, and no constraint, that says "this movement is receipt #2 against order X line Y".

### 2.5 Where the constraint bites

`schema.sql:90-97`:

```sql
-- Debug_1 H10: `source_ref` was not unique and there were no idempotency keys, so a client
-- retrying after a timeout could post the same invoice twice. Scoped to (source_ref, event_type) …
CREATE UNIQUE INDEX uq_events_source_ref_type
    ON ledger.events (source_ref, event_type) WHERE source_ref IS NOT NULL;
```

| Caller convention | Second receipt against the same parent | Result |
|---|---|---|
| `source_ref = "PO-G1"` for every receipt (what the corpus and the Rust tests do) | index fires | **refused** — `23505` on `uq_events_source_ref_type` |
| `source_ref = "GR-PO-4471"` (per-receipt document, what the live row does) | no collision | **accepted** — but then nothing ties the two receipts to one parent except text in `tags` |

**TESTED (test source + result recorded in the M15 matrix):** `crates/patia-accounting/tests/operation_idempotency.rs:184-221` `g_partial_receipts_blocked_by_ledger_event_index` posts `40.0000` and `60.0000` against `PO-G1`, asserts the two identities differ, then asserts the second is refused with a message containing `uq_events_source_ref_type`, that no partial effect survives, and that retrying the first replays. The test is written to *document the limitation*, not to prove the feature. (It cannot be re-run here: `cargo` is absent.)

**So the constraint is not the whole obstacle.** It blocks the *parent-as-reference* convention. Adopting a per-receipt `source_ref` would satisfy the index tomorrow — and still leave the system unable to say how much has been received against the order, because the parent link is a free-text string in JSONB.

---

## 3. Lifecycle diagram (as implemented)

```mermaid
flowchart TD
  subgraph SQLite["SQLite pat.db + filesystem"]
    A1[documents row<br/>sha256, status] --> A2[document_extractions.payload<br/>fields.*, line_items[*].quantity]
    A2 --> A3[human review / validation]
  end
  A3 -->|approved action| B1[proposeFromAction<br/>journal_entry, source_ref=actionId]
  B1 --> B2[(SQLite ledger_proposals)]

  subgraph PG["PostgreSQL core"]
    C1[core.documents<br/>operation_id, payload JSONB, linked_order_id]
    E1[core.stock_movements<br/>movement_id, quantity, source_ref, tags]
    E2[core.batches<br/>receipt_movement_id, quantity_received, quantity_remaining]
    E3[core.movement_batch_consumption]
    L1[ledger.events<br/>source_ref, event_type]
    L2[ledger.entries<br/>account, debit, credit, currency, tags]
  end

  B2 -->|approve: core.apply| C1
  C1 -->|journal only: no stock| L1
  L1 --> L2

  D1[HTTP /api/ledger/apply<br/>kernel tool record_stock_movement] --> E1
  E1 --> E2
  E1 --> E3
  E1 --> L1
  E1 -->|ledger_event_id| L1

  E1 -.->|"NO link to parent PO<br/>(string in tags only)"| C1
  A2 -.->|"NO link to PG<br/>(object_id may be unpromoted)"| E1
```

Solid arrows are implemented; dotted arrows are **not** implemented relationships.

---

## 4. Multiple physical events against one parent: permitted or not?

**Answer: permitted at the movement layer, blocked at the ledger layer only by a convention, and unrepresentable at the business layer.**

| Layer | Can three receipts of one PO exist? | Evidence |
|---|---|---|
| `core.stock_movements` | **Yes** — no constraint on `source_ref` or `tags` | `schema.sql:511-536` (no unique index), live `pg_indexes` |
| `core.batches` | **Yes**, one batch per receipt | `schema.sql:472-487`; `posting.js:161-169` inserts `quantity_received = quantity` |
| `ledger.events` | **Yes** if `source_ref` differs per receipt; **no** if it is the parent | `schema.sql:95`; test G |
| `ledger.entries` | Yes, one event per receipt | no further constraint |
| Business "receipt against PO line" | **No such entity** | no table, no column, no type |
| "Partially received" state | **No such state** | no enum value, no status derivation in `ledger/posting.js` or `stock.rs` |

Business consequence of the *safe* convention (per-receipt `source_ref`): the system can post three correct receipts, correctly value inventory (three batches, FIFO), and correctly journal Dr 1200 / Cr 2100 three times — but it cannot answer "how much of PO-2026-0151 has arrived", cannot stop a fourth receipt that over-delivers, and cannot close the order.

---

## 5. Failure modes observed in this path

| # | Failure mode | Class | Evidence |
|---|---|---|---|
| B1 | Two partial receipts posted with `source_ref = parent` → second refused with a raw `23505`, surfacing to the user as a posting error rather than a business refusal | TESTED (test G) | `operation_idempotency.rs:184-221` |
| B2 | Same scenario on live → **both accepted**, double inventory and double GRNI for the same delivery if the client retried | OBSERVED (index absent) | `pg_indexes` on live |
| B3 | Receipt approved through the document action posts a journal entry and **no stock movement** → GL and inventory diverge silently | OBSERVED (code) | `documents/pipeline.js:789-830` vs `posting.js:116` |
| B4 | Over-delivery is not detected: `handleStockMovement` never consults the ordered quantity (it has nowhere to read it from) | OBSERVED | `posting.js:116-255`, `stock.rs` |
| B5 | A receipt with `condition: partial`/`damaged` does not change the movement's quantity or value; the "followup" is only created if the caller sets `op.followup.required` | OBSERVED | `xdoc-catalog.js:516`; `posting.js:239-252` |
| B6 | Receipts carry `source_ref` and `tags` but no parent identity; a renamed/re-issued PO number orphans the history | OBSERVED | `schema.sql:511-536` |
| B7 | Reconciling receipts to the PO requires `tags->>'po'`, which the movement path copies verbatim from caller input and never validates | OBSERVED | `posting.js:151`; live row `tags = {"po":"PO-4471"}` |
| B8 | `source_operation_id` — the field designed to identify a physical delivery — **is not persisted**. It exists only inside the derived idempotency key, so after posting there is no record of which delivery an event represents other than `source_ref` | OBSERVED | `model.rs:76-80`; `idempotency.rs` `stock_identity`; `011` has no such column |
| B9 | A retry of receipt #2 with a different payload and the same `source_operation_id` is a `IDEMPOTENCY_CONFLICT`; with a *different* `source_operation_id` it is a new delivery. Nothing distinguishes "correction of a mis-keyed delivery" from "second delivery" | OBSERVED | `idempotency.rs` fingerprint semantics |
| B10 | On the live schema, a posted event can still receive extra entry lines (no `block_closed_event_entries`) → a "receipt" could be amended financially after the fact | OBSERVED | live trigger inventory (report A §5) |

---

## 6. What is recoverable from existing persisted data

| Target | Recoverable? | Method / limitation |
|---|---|---|
| Individual receipts and their quantities | **Yes** (PG) | `core.stock_movements WHERE movement_type='receipt'` → `quantity`, `movement_timestamp`, `item_id`, `to_warehouse` |
| Receipt → ledger event | **Yes** | `core.stock_movements.ledger_event_id` (nullable; set inside the same transaction) |
| Receipt → parent order | **Conditionally** | only via `tags->>'po'` (free text, unvalidated) or `source_ref` if the caller used the parent — no schema guarantee either way |
| Cumulative received per parent | **Conditionally** | `SUM(quantity) … WHERE source_ref = <parent>`. The Rust test helper `received()` (`operation_idempotency.rs:83-88`) does exactly this — and it is only correct under the parent-as-`source_ref` convention. The **live row contradicts that convention** (`source_ref='GR-PO-4471'`, parent in tags) |
| Ordered quantity per PO line | **Not from PG** | it exists only as `line_items[*].quantity` inside `core.documents.payload` JSONB or SQLite `document_extractions.payload`; there is no line identity to join on |
| Outstanding quantity | **No** | requires (ordered line qty − Σ received) across two stores and two id spaces |
| Completion state | **No** | no state exists to recover |
| Partial-delivery *sequence* (delivery #1/#2/#3) | **Partially** | orderable by `movement_timestamp`; but same-transaction receipts share `now()`, and there is no per-parent sequence |
| Which document produced which movement | **Conditionally** | `tags->>'document_id'` when the caller set it; the document path does not create movements at all |

**Evidence that the ordered/received distinction is already lost at extraction time.** The GRN PDF (`GRN-2026-0088`) prints `ORDERED | RECEIVED | ACCEPTED` per line (200/200/200). In `document_extractions.payload` the structured line is:

```
line_items[0].quantity = '200'      line_items[0].unit_price = '1100.00'   source = docling_table
```

The three-way distinction survives only inside `evidence[0].text` (raw table text). So even the *paper* cannot be re-derived into ordered/received/accepted from structured persistence: a partial delivery note would yield one number and lose which column it came from. (`OBSERVED`, SQLite `document_extractions`.)

---

## 7. The identity gap in one table

For the target scenario the system must distinguish:

| Distinction needed | Current mechanism | Adequate? |
|---|---|---|
| same request retried | `platform.operation` unique key (proposed 011) — **not live**; JS path has none | No (JS), Yes (Rust, where 011 is applied) |
| same key, different payload | `request_hash` fingerprint → `IDEMPOTENCY_CONFLICT` | Yes (Rust only) |
| duplicate business document (same PO line delivered twice by mistake vs. legitimately) | nothing | **No** |
| two physical deliveries of one line | `source_operation_id` → distinct keys, **but not persisted** | Partially |
| two deliveries posted through two different entry points | key is derived from `(source_ref|source_operation_id, item, warehouse)` → same key if the caller supplies the same event id | Partially (depends on caller discipline) |
| partial receipt vs. full receipt | nothing | **No** |
| receipt of a line vs. receipt of a whole order | one movement = one item; a 3-line delivery = 3 movements with no shared parent-receipt identity | **No** |

**A delivery of three order lines cannot be represented as one receipt event.** `WRDOC.GRN` has a single `item_id`/`quantity`; three lines produce three documents, three movements, three ledger events, and three unrelated `source_ref` values (unless the caller duplicates one). The "receipt" as a physical event — one truck, one delivery note, three lines — has **no identity** in the model.

---

## 8. What is missing (behaviour, not design)

1. A persistent distinction between the **parent order line** and the **physical delivery line** (a delivery line needs its own key, its own quantity, and a back-reference to the order line).
2. A ledger-side reference that is per-delivery rather than per-document, without breaking `uq_events_source_ref_type` for its intended purpose (retry suppression of the *same* event).
3. Any concept of cumulative received / outstanding / completion — stored or derived-and-enforced.
4. Over-delivery and tolerance rules (currently unexpressible).
5. A receipt-level status transition (`received` → `partially_received` → `closed`), including the reversal/credit path when a delivery is rejected after posting.
6. A single definition of `source_ref` semantics, enforced at the boundary, with the parent link carried in a typed field rather than free-text `tags`.

---

## 9. Findings register (this investigation)

| ID | Finding | Class | Severity | Confidence |
|---|---|---|---|---|
| B1 | The parent purchase order is a document payload, not an entity; PO lines have no identity | OBSERVED | **High** | High |
| B2 | Receipt→parent link is free text (`po_reference` string / `tags->>'po'`), unvalidated, unqueryable with guarantees | OBSERVED | **High** | High |
| B3 | `source_ref` carries at least five different meanings across callers | OBSERVED | **High** | High |
| B4 | `uq_events_source_ref_type` blocks partial receipts **only** under the parent-as-`source_ref` convention; live lacks the index entirely, so the same code both over-blocks and under-blocks depending on the environment | TESTED / OBSERVED | **High** | High |
| B5 | The physical-delivery identity (`source_operation_id`) is not persisted anywhere | OBSERVED | **High** | High |
| B6 | Document-path approval of a GRN posts a journal entry and creates no stock movement | OBSERVED | **High** | Medium-High (code-only; no test covers it) |
| B7 | No cumulative/outstanding/completion state; over-delivery undetectable | OBSERVED | **High** | High |
| B8 | One receipt = one item line; a multi-line delivery has no single identity | OBSERVED | Medium | High |
| B9 | Ordered/received/accepted is lost at extraction; only one quantity survives | OBSERVED | Medium | High |
| B10 | `condition: "partial"` is a physical-condition flag, not a delivery-completeness flag — a naming trap for M15.2 | OBSERVED | Medium | High |

---

## 10. Blocked / unknown

| Item | Status | Why |
|---|---|---|
| Re-run test G (`g_partial_receipts_…`) to confirm current behaviour | **BLOCKED** | `cargo` missing; prebuilt binaries are not the current source (see report C) |
| Whether any *production* caller uses the parent or the receipt as `source_ref` | UNKNOWN | no production data accessible; the only live movement uses the receipt |
| Whether the "document approval ⇒ journal only, no stock" gap is intentional staging or a defect | UNKNOWN | neither documented in `documents/ADVISORY_PREPAYMENTS_PARTIAL_DELIVERY.md` nor covered by a test |
| Whether a 3-line delivery is posted as 3 movements or refused | INFERRED (3 documents) | requires running the document path against a disposable cluster with a 3-line GRN; not run |

---

*Investigation only. No identity, column, constraint, table or migration is proposed as approved here. Nothing was modified, migrated, seeded, posted, repaired, committed or pushed.*
