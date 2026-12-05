# PPR business-operation ownership map

Read-only. Confidence: **O** observed · **T** tested · **D** documented · **I** inferred · **C** contradicted.

## 1. Execution paths that exist

| Path | Entry | Reaches |
|---|---|---|
| A. Node REST | `server.js` routes → `postTransaction`/handlers | `ledger/posting.js` (PostgreSQL) + `documents/*` (SQLite) |
| B. Node kernel | `/api/mcp` → `kernel/execute.js` → tool handler `server.js:3023` | same as A |
| C. Rust API | `patia-api` `POST /operations` → `posting::apply_scoped` | `core`+`ledger`+`platform.operation` |
| D. Rust CLI | `patia-accounting` `main.rs` | `posting::apply` / `stock` |
| E. Workers | retrieval indexer, index reconciler | `rag`, `platform.event_outbox` |

**Mode switch:** `ledger/core.js:16-23,33-36` — `PAT_LEDGER_CORE=js` (default, Rust not consulted) · `rust` (every
operation to the service, **no fallback**) · `shadow` (JS posts and the operation is also sent to Rust) · **O**.

## 2. Per-operation ownership

| Operation | Authoritative implementation | Duplicates / alternatives | Semantics parity |
|---|---|---|---|
| Purchase invoice registration | `ledger/posting.js:491 handleInvoice` (JS) | Rust has `posting::dispatch` for ledger operations; invoice-specific document flow exists only in JS | **not equivalent** — JS owns document/HIL/workflow; Rust posts ledger+stock only · **O** |
| Goods receipt | `ledger/posting.js:116 handleStockMovement` (JS) | `patia-accounting/src/stock.rs:58` (Rust), reachable via API/CLI | **partially equivalent**: same tables, different validation (JS resolves warehouse/item by name/code; Rust requires uuids — measured in M15) · **T** |
| **Partial** goods receipt | **no owner** — the ledger refuses a second event per `(source_ref, event_type)` where that index exists | M15 identity layer distinguishes them; persistence blocked | **absent** · **T** |
| Inventory movement | `posting.js handleStockMovement` / `stock.rs` | two owners, mode-dependent | close but not identical (currency mandatory added in JS path `9701654`; Rust requires explicit currency) · **O** |
| Ledger posting | `posting.js postJournalEntry:30` / `posting.rs post_event:97` | two owners | balance rules: JS integer minor units (`:35-44`), Rust `check_balance` | **I** equivalent for balance; **not proven** by a shared test (conformance is red) |
| Reversal / correction | `posting.js:667 handleReversal` | **only JS**, even in `rust` mode (`ledger/core.js:155` explicitly notes porting is outstanding) | **single owner** · **O** |
| Document lifecycle (intake→HIL→approve) | `documents/*.js` (SQLite) | none in Rust | **single owner**, other store · **O** |
| Operation idempotency | Rust: `platform.operation` (M15) | JS: **none** (relies on the ledger unique index where it exists) | **not equivalent** — JS answers `23505`, Rust answers `replayed:true` · **T** |
| Outbox creation | only `crates/patia-retrieval/src/jobs.rs:217` (indexing) | **no accounting producer** | **absent for accounting** · **O** |
| Outbox consumption | `jobs.rs` lease loop | none | indexing only · **O** |

## 3. Call graphs

**A/B (Node, default mode)**
```
HTTP route | /api/mcp call_tool
  → kernel gate (kernel/execute.js, requireScope)
  → documents/*.js  ──► SQLite pat.db (claims, xdoc, HIL)          [store 1]
  → ledger/posting.js postTransaction
        conn = pool.connect()          (posting.js:319)
        BEGIN                          (:321)
          INSERT ledger.events → event_id
          INSERT ledger.entries (tags)
          INSERT core.stock_movements / batches / consumption
          UPDATE core.documents.payload.ledger_event_id
        COMMIT                         (:323)   ← deferred chain trigger fires here
  → WAL/SQLite commit (separate, earlier or later)                 [store 2]
```

**C (Rust API, `PAT_LEDGER_CORE=rust`)**
```
POST /operations → require_auth → gated(Action::Post, …)
  → pool.with(client → posting::apply_scoped)          (server.rs:462)
        identity_for → pre-check tx (find_operation)
        business tx: set_scope → claim_operation → dispatch → complete_operation → COMMIT
```

**D (CLI)** `main.rs` → `apply()` (scope from env, fails closed) → same as C minus the identity pre-check? (it uses the
same `identity_for`, so identity applies) · **O/I**.

**E (workers)** lease → `FOR UPDATE SKIP LOCKED` → apply → mark delivered · **O**.

## 4. Assessment

- Three operations have a **single unambiguous owner**: reversals, document lifecycle, outbox consumption.
- Four have **two owners** (invoice, goods receipt, inventory movement, ledger posting) selected by an environment
  variable — so "who owns this" depends on deployment configuration, not on code.
- Two have **no owner at all**: partial receipts (identity exists, persistence blocked) and accounting outbox.
- The `shadow` mode proves the design intends dual execution, which makes semantic parity a hard requirement, and
  parity is **currently unproven**: `scripts/conformance.js` reports 30 divergences (measured; A/B-proven independent of
  the M15 commit fix).
