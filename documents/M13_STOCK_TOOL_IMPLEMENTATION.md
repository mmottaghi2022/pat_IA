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

---

## 5. Disposable-cluster run — what changed, and where it stops

Corrected three of my own mistakes in the test harness, each found by a different error:

| mistake | symptom | fix |
|---|---|---|
| pointed the app at the service's port via `PAT_LEDGER_PORT` | service listened on 4100, app called 4127 → "fetch failed" | use the service's default port |
| set `PAT_PG_DSN` for the app | app pool stayed on **live** PG (`server.js:34` reads `DATABASE_URL`) while the service used the cluster → ids from one database checked against the other | set `DATABASE_URL` |
| queried `stock_movements.warehouse_id` | "column does not exist" | the schema uses `from_warehouse` / `to_warehouse`; `schema.sql` **does** have `batches.warehouse_id`, so the earlier "schema drift" applied to the **live** database only |

After those fixes, on a disposable cluster with the current `schema.sql`:

```
service health: {"ok":true,"database":{"reachable":true},"ledger_chain":{"ok":true}}   ← chain works here
check_stock before: STL-2201 on_hand 0                                                ← right cluster (live showed 500)
POST receipt 120 → STOCK_POST_FAILED "Unknown or inactive warehouse on this movement (Debug_1 H13)"
stock_movements: 0 rows, conservation sum = 0
```

So the app, the service and the schema are now aligned on one cluster, `check_stock` reads that cluster, and the
**only** remaining rejection is the Rust core's warehouse validation (H13).

**Not yet isolated:** whether the id the tool sends differs from the id in `core.warehouses` on that cluster (the
tool resolves through the app pool; the core validates in the service), or whether the seed's warehouse row fails
the core's `is_active` test. The next measurement is one line: log the resolved `warehouse_id` in the tool and the
id the core sees, and compare — not another retry.

**Deliver leg therefore still not complete.** No stock movement has been posted anywhere; conservation is 0 and
`check_stock` is unchanged. What is finished is the capability: a validated, fail-closed kernel tool that reaches
the Rust core, plus the diagnosis of every layer between it and a posted movement.
