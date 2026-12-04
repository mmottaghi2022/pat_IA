# `record_stock_movement`: implemented, guarded, and blocked by schema drift

Branch `m12-p0a-isolation`. Test bench. Nothing pushed or activated.

---

## 1. What was added

**Kernel tool** (`kernel/registry.js`, 64 tools now): `record_stock_movement`, write, scopes
warehouse/production/accounting/operations/ceo. `quantity` is a **decimal string** (a JSON number would arrive
through a float), `unit_cost` likewise; `movement_type ∈ receipt|issue|adjustment|transfer`.

**Handler** (`server.js`), which delegates to the Rust stock implementation — there is no second implementation:

| guard | behaviour |
|---|---|
| configured core is not `rust` | refuses with `CORE_CANNOT_POST_STOCK`, **nothing posted** (verified: `core=js` → explicit refusal, not a silent success) |
| quantity not a decimal string | `QUANTITY_INVALID` |
| item not found in `core.items` or the workflow objects | `ITEM_UNKNOWN` |
| warehouse not found in SQLite **or** `core.warehouses` | `WAREHOUSE_UNKNOWN` |
| transfer with the same source and destination | `SAME_WAREHOUSE` (Debug_1 H13 preserved) |
| Rust core rejects | `STOCK_POST_FAILED` with the core's own message, never swallowed |

## 2. Three real gaps this exposed — all pre-existing, all in the data layers

**2.1 The workflow layer and the ledger layer keep separate masters.**
`warehouses` in SQLite has one row, code **`D`** (Rotterdam); `core.warehouses` has **`WH-North`** (Pittsburgh) with a
different id. The same is true of items: `objects` holds SKU `PRE-STL-2MM`, while `core.items` holds `STL-2201`,
`LED-TL-VW`, `DASH-PNL-VW`, `VW-300`. A stock movement must reference the **ledger** master, so the tool now
resolves in `core.items` / `core.warehouses` first and only falls back to the workflow layer.

**2.2 Stock posting needs an approved account mapping per (movement_type, context).**
`core.movement_account_mapping` has six approved rows: `receipt|purchase`, `receipt|production`,
`issue|production`, `issue|sales`, `adjustment|internal`, `adjustment|production`. A receipt with
`context=receipt` is therefore refused — the context is a **business context**, not a repetition of the movement
type. Worth documenting in the tool description rather than leaving it to the error message.

**2.3 The live schema is behind the Rust code.**
With the warehouse and item resolved and the mapping found, the core fails on:

```
column "warehouse_id" of relation "batches" does not exist
```

`stock.rs` writes `batches.warehouse_id`; the live `core.batches` does not have that column. **The Rust stock
implementation cannot post against the live database** — the schema is at M6 level while the code expects the
current one. This is schema drift, not a tool defect, and it is why the receipt did not post.

`check_stock` still works and reports the pre-existing seed: `STL-2201 · Steel-2201 — 2mm · on_hand 500`. The 500
is **not** our receipt; nothing was posted.

## 3. Status

| capability | status |
|---|---|
| tool registered, validated, fail-closed on the wrong core | **implemented and verified** |
| warehouse/item resolved in the ledger master | **implemented and verified** |
| account-mapping path reached | **verified** (six approved contexts enumerated) |
| actual receipt posted | **blocked** — `core.batches` lacks `warehouse_id` in the live DB |
| check_stock reflecting the movement | **not reached** |

## 4. To finish

1. Run against a **disposable cluster** with the current `ledger`/`core` schema (including
   `batches.warehouse_id`), rather than the M6-level live database. The live DB must not be migrated without
   approval — that is a production change.
2. Seed the ledger masters to match the presumption world (warehouse and items), or point the presumption cycle at
   the ledger's own masters (`WH-North`, `STL-2201`) — the two layers must agree before a movement can reference
   both.
3. Then add receipt + issue to the cycle and assert **stock conservation** and per-cycle balance.
