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

---

## 6. Diagnostic run — the rejection was a boundary mismatch, not a warehouse

Read-only run (`scripts/stock-warehouse-diagnostic.js`): it reproduces the tool's resolution and the core's exact
validation query without posting anything.

**The exact Rust condition** (`crates/patia-accounting/src/stock.rs:115`):

```sql
SELECT count(*) FROM core.warehouses
 WHERE warehouse_id::text = ANY($1::text[]) AND is_active = true
-- rejected when count != number of candidate warehouses
```

**Captured runtime values** (app and service pointed at the same cluster):

| | application boundary | service boundary |
|---|---|---|
| database | `core` @ 127.0.0.1/**59930** | `core` @ 127.0.0.1/**59930** |
| warehouse id | `a1e984d6-ce7e-4528-9654-efb3dc4c8441` | `a1e984d6-ce7e-4528-9654-efb3dc4c8441` (received) |
| row present | yes | yes |
| `is_active` | **true** | **true** |
| count matched / expected | — | **1 / 1** |
| scope | tenant `null`, org `null` (env not set in the diagnostic) | same |

**Verdict: `MATCH_ACCEPTED_BY_CORE`.**

So the warehouse is not inactive, the id is not wrong, and the condition is satisfied when both boundaries share a
database. The earlier "Unknown or inactive warehouse" therefore came from **case B — the application and the
service were not on the same database during that retry** — which is consistent with the three DSN mistakes
recorded in §5 and with the sequence of errors: ids from one database being validated in another.

**Root cause of the earlier rejection:** boundary mismatch (B), not a data condition (C) and not an id mismatch
(A). No stock movement was posted to establish this; the diagnostic reproduced both queries read-only.

**Kept:** `scripts/stock-warehouse-diagnostic.js` — structured, read-only, prints database identity (name/host/port,
no credentials), resolved and received ids, `is_active`, and the verdict enum `MATCH_ACCEPTED_BY_CORE` /
`A_ID_NOT_IN_SERVICE_DB` / `B_DIFFERENT_DATABASES` / `C_INACTIVE_IN_SERVICE_DB` / `D_OTHER`. It is useful for the
next run rather than throwaway debug output.

**Not concluded:** that a real posting now succeeds. That requires both boundaries pinned in the *same* run and a
single receipt — which is the next step, not this one.

---

## 7. The first scoped, atomic business posting — PASSED

One disposable cluster, **one DSN pinned to both boundaries**, tenant and organisation set.

### Boundary and scope check

| | application | service |
|---|---|---|
| database | `core` @ 127.0.0.1:600xx | `core` @ same port |
| warehouse id | `8373d7ec-…` | `8373d7ec-…` (received) |
| `is_active` | true | true |
| scope | tenant `1111…`, org `aaaa…` | same |

Verdict: `MATCH_ACCEPTED_BY_CORE` — with scope set, not just unset as in the previous diagnostic.

### The posting

```
opening: movements 0 · batches 0 · on_hand 0 · valuation 0
receipt 120 × STL-2201 @ 4.00 EUR into WH-North, context=purchase, source_ref=PO-0001
→ success, movementId 621908ed…, ledgerEventId da1100d9…
```

### Reconciliation — exact

```
stock_movements: receipt | 120.0000 | PO-0001 | event da1100d9…
ledger entries:  1200  debit  480.00 EUR      ← inventory
                 2100  credit 480.00 EUR      ← GRNI
entries balanced: true, 480.00 = 480.00
check_stock:      STL-2201 on_hand 120
batches:          1, valuation 480.00000000 = 120 × 4.00
```

Quantity, valuation and double entry all agree, and the movement is linked to its ledger event.

### Idempotency — the one real defect this found, now fixed

**Before the fix:** replaying the identical request created a **second movement and a second batch** (2 movements,
2 batches, valuation would double). The Rust core has no idempotency of its own.

**Fix:** `source_ref` was never put in the operation by the tool (the movement row showed it empty), so there was
nothing to dedupe on. The handler now sends `source_ref` and, when it is present, checks
`(item, warehouse, movement_type, source_ref)` before posting and returns the existing movement as
`{duplicate: true}` with the original ids.

**After the fix, replay:**

```
{success: true, duplicate: true, movementId 1b5700d7…, note "already posted for this source_ref — nothing was posted again"}
movements after replay: 1 · batches after replay: 1
```

### Milestone status

| requirement | result |
|---|---|
| pinned DSN at both boundaries | ✅ same database, same port |
| valid tenant/organisation context | ✅ set and observed at the app boundary |
| same warehouse id and scope at both | ✅ |
| warehouse visible and active under that scope | ✅ `is_active = true` on both sides |
| opening stock and valuation recorded | ✅ 0 / 0 |
| one receipt through tool + Rust core | ✅ |
| stock movement and accounting entries verified | ✅ 1200 Dr 480 / 2100 Cr 480, balanced |
| quantity and valuation reconciliation | ✅ 120 units, 480.00 = 120 × 4.00 |
| replay idempotency | ✅ **after fixing a real duplicate-post defect** |

---

## 8. Production issue leg — passed, with two defects and one unanswered question

Same disposable cluster, pinned `DATABASE_URL`, tenant and organisation set, proposed migration **010** applied
in that cluster only.

### The leg

```
setup:   receipt 120 × STL-2201 @ 4.00 EUR (source PO-1000)
issue:   40 × STL-2201, context=production, source_ref=WO-0001
→ movement 72f3aece…, event e9b5e5c8…

movements:                     receipt 120 | PO-1000 · issue 40 | WO-0001
batch consumption:             1 batch, 80.0000 remaining, valuation 320.00000000 (= 80 × 4.00)
check_stock:                   on_hand 80
ledger:                        1200 credit 160.00 · 1210 debit 160.00 · balanced
replay (identical issue):      duplicate:true, same movementId/eventId → issue movements still 1
```

Quantity, batch consumption, valuation and double entry all reconcile: 40 × 4.00 = 160.00 out of inventory, 80
units / 320.00 remaining. **Physical issue and BOM consumption are one movement, not two** — the issue *is* the
consumption event, and the ledger entry is its costing consequence.

### Defect 8.1 — the issue posted in **USD**, not EUR

```
1200  credit 160.00 USD
1210  debit  160.00 USD
```

The receipt carried `currency: EUR`; the issue did not, so `posting.js:69` defaulted to `USD`. The batch cost came
from a EUR receipt, so the stock valuation is EUR-denominated while the ledger event is USD — a **currency
mismatch between inventory and its accounting consequence**. The tool should inherit the item's/**batch's**
currency (or refuse when the requested currency differs from the batch), never silently default to USD.

### Defect 8.2 — two concurrent identical postings **hang**

Two simultaneous `record_stock_movement` calls with the same `source_ref` never returned, twice, even with a 25 s
client timeout, while the identical sequential replay returns in ~0.2 s. That points to a lock wait (batch row
`FOR UPDATE` + the new unique index) rather than contention slowness. **Not diagnosed** — the cluster is torn down
by the harness and the requests outlive it. It is recorded as `CONCURRENCY_UNRESOLVED`, not as a pass: the database
constraint may well be correct, but if the loser of the race blocks instead of failing, idempotency under
concurrency is not demonstrated.

### Proposed migration 010 — semantics, and the answers asked for

| question | answer from this schema |
|---|---|
| Is `source_ref` unique per organisation? | **no scope exists**: `core.stock_movements` has no tenant/organisation columns, so the key is global. Two organisations sharing a reference string would collide. Callers must namespace `source_ref` until stock moves to the scoped PostgreSQL model. |
| Can one reference legitimately produce several movements (same item, type)? | **yes** — a receipt may be split, and an issue may be repeated after a reversal. Hence the key includes `movement_type` and is **partial** (`WHERE source_ref IS NOT NULL`); a second movement for the same document must carry a distinct reference (`PO-1000#2`). |
| Does the constraint need scope? | **yes, eventually** — it is recorded as a limitation, not added, because adding tenant/organisation columns is the planned move-everything-to-PostgreSQL work. |
| Can two concurrent requests race past the application pre-check? | **yes** — and this is exactly why the index exists. What is *not* proven is that the loser fails gracefully rather than blocking (defect 8.2). |

Status: **proposed and unapplied**; exercised only in disposable clusters.

---

## 9. Diagnosing 8.2 (concurrency) — the database and the service are both idle

Two concurrent identical issues, with `pg_stat_activity` and `pg_locks` sampled **while they were stuck**:

```
non-idle sessions on core:      none
ungranted locks:                none
backends with wait_event:       50037 ClientRead · 50038 ClientRead · 50044 ClientRead
```

Every Postgres backend is waiting for its client — **nothing is blocked in the database**, and no lock is
ungranted. `crates/patia-api/src/main.rs:67` spawns a thread per connection, so the service is not single-threaded
either. The hang therefore sits in the **Node request path** (the `/api/mcp` handler or the app's pool), not in the
Rust core and not in Postgres.

**What is established:** the new unique index is not the cause; there is no lock wait to see. **What is not:**
which part of the Node path blocks. That needs timestamps in the handler (pre-check → core.apply → response) to
see where it stops, which I did not add. Recorded as `CONCURRENCY_ROOT_CAUSE_PARTIAL`.

## 10. Fix applied — 8.1, currency is now mandatory

`record_stock_movement` requires `currency` and validates ISO-4217 shape. Rationale is recorded in the tool
description itself: **a batch stores a unit cost with no currency**, so the ledger event cannot inherit one, and
`posting.js` would otherwise default to USD — which is exactly what posted a EUR cost as USD.

This does not make batches currency-aware (they are not), it stops the silent wrong answer. The modelling gap is
recorded: **inventory valuation is currency-less**, so a multi-currency stock ledger is not representable until
batches carry a currency.
