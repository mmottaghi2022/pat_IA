# Stock movements: what exists, what the deliver leg still needs

Branch `m12-p0a-isolation`. Test bench. Nothing pushed or activated.

---

## 1. What the 20 cycles cover — and what they do not

Covered (all through the kernel gate, 140/140 calls ok): purchase intent → payable invoice → production report →
receivable invoice → outgoing payment → incoming payment → workflow start → advance.

**Not covered: stock.** The deliver leg never moved inventory. Here is exactly why.

## 2. Where stock lives

| surface | state |
|---|---|
| PostgreSQL tables | **exist**: `core.stock_movements`, `core.batches`, `core.movement_batch_consumption`, `core.movement_account_mapping` |
| Rust implementation | **exists**: `crates/patia-accounting/src/stock.rs` — receipt, issue, transfer, adjustment, FIFO + weighted average |
| Kernel write tool | **does not exist** — the registry has `check_stock` (read) and **no** `record_stock_movement` |
| SQLite tables | **none** (stock is not a workflow-layer concern) |

So a stock write can only go through the Rust ledger service (`POST /api/ledger/apply`), not through the MCP tool
surface an agent uses.

## 3. The Rust service now starts — with two caveats

```
patia-api 0.1.0 — up
  database:    core (reachable)
  hash chain:  FAILS — {"detail":"db error","ok":false}
  core in use: PAT_LEDGER_CORE=js
```

- `GET /health` → `{"ok":true,"database":{"reachable":true}}`
- `POST /api/ledger/apply` without a token → **401** (auth works)

Two real gaps, both pre-existing and both recorded earlier in this engagement:

1. **`ledger.chain` does not exist in the live database** (live `core` is M6-level). The chain check therefore
   fails, which is the correct behaviour — it is reporting a missing table, not a broken chain.
2. **`PAT_LEDGER_CORE=js`** — the application is configured to use the JS core, so the Rust path is running but
   not driving. `scripts/var` config would need `rust` (or `shadow`) for the Rust stock implementation to receive
   traffic.

## 4. What completing the deliver leg requires

1. Point the service at a **disposable cluster** carrying the full `ledger` schema (including `ledger.chain`), not
   the M6-level live database.
2. Set `PAT_LEDGER_CORE=rust` for that run so stock operations reach `stock.rs`.
3. Post receipt (purchase) and issue (delivery) movements per cycle, then assert **stock conservation**
   (received − issued = on hand) and per-cycle ledger balance.
4. Alternatively — and better for agents — add a kernel tool `record_stock_movement` that calls the service, so
   stock is reachable from the same authorised surface as invoices and payments. Today an agent literally cannot
   move stock.

## 5. Status

| capability | status |
|---|---|
| presumption master data (parties, objects, specs, BOM) | **done** (2 parties, 3 objects, 6 specs, 1 relation) |
| 20 business cycles (documents + ledger proposals + workflows) | **done**, 140/140 tool calls |
| stock movements in the cycle | **not done** — no tool, service up but on `core=js`, live DB lacks `ledger.chain` |
| per-cycle balance assertion | **not done** |
| RAG re-measured on the populated world | **not done** |
