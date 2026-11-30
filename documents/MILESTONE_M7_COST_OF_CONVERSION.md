# M7 — Cost of Conversion

> **Objective.** Before this milestone the system could prove what it *paid* for an item.
> It could not prove what it *cost to make* one. `WRDOC.PROD_RCV` took `unit_cost` as an
> argument; payroll sat in 6200 forever; depreciation in 6100 never touched a unit. Gross
> margin was therefore not computable, and the finished price of a made item was an
> assertion.

---

## 1. The four layers

The workstation is the cost object. Every number is either **measured** (a booking at a
station) or **derived from a versioned rate** — nothing is inferred, and no model touches
the arithmetic.

| Layer | Source | Cost driver |
|---|---|---|
**BOM** material | `object_relations` + batch/vendor cost | component cost × qty × (1 + scrap) |
**BOW** machine work | `routings.machine_minutes_per_unit` | machine minutes × machine rate |
**BOA** human work | `routings.labor_minutes_per_unit` | labour minutes × labour rate × **headcount** |
**OH** absorption | `work_center_rates.overhead_rate_per_hour` | all minutes × overhead rate |

```
material  = Σ component_cost × qty × (1 + scrap%)
machine   = Σ (setup ÷ lot + machine_min/unit) × machine_rate
labour    = Σ (setup ÷ lot + labour_min/unit)  × labour_rate × headcount
overhead  = Σ (machine_min + labour_min + setup ÷ lot) × overhead_rate
──────────────────────────────────────────────────────────────────────────
finished  = material + machine + labour + overhead
```

Setup is amortised over the **lot**, which is why lot size is not a detail: 30 min of setup
on 10 units is 3.00 min/unit; on 100 units it is 0.30.

## 2. Data model (`migrations/012_work_centers.sql`)

| Table | Purpose |
|---|---|
`work_centers` | the station: headcount, machine class, **available** minutes/day (capacity, not paid time) |
`work_center_rates` | effective-dated, **appended** — labour / machine / overhead per hour, scrap %, rate source, approver |
`routings` | per item, per sequence: setup minutes, machine minutes/unit (BOW), labour minutes/unit (BOA), headcount override, lot size |
`work_orders` | a batch; the report's own reference (`WO-2026-0142`) is the identity |
`operation_bookings` | **measured** time per station per day — idempotent on (work order, station, date) |
`cost_rollups` | a computed cost as **evidence**: the rate and routing snapshots that produced it |

Rates are never updated in place. A cost computed in March must still resolve the March rate
in December, or the number is unreproducible.

## 3. The production report — the field contract

The input the whole model rests on. One per workstation per day; when mail intake lands, the
email **body** (or a `.txt`/`.pdf` attachment) is exactly this text.

```
Workstation: LASER-01
Date: 2026-11-30
Work order: WO-2026-0142
Item: SC-S1-100
Produced: 100
Scrapped: 2
Machine minutes: 1180
Labour minutes: 2400
Operator: Lee Park
Notes: laser head replaced mid-shift, 20 min lost
```

Parsing is deterministic (`documents/production.js`):

* `Labour`/`Labor`, `qty`/`produced`, `wo`/`job`/`order` are accepted aliases;
* `30/11/2026` is normalised to `2026-11-30` rather than rejected;
* free-text lines are **kept**, not discarded;
* a missing field or an unparseable number is a **refusal** (`REPORT_INCOMPLETE`,
  `REPORT_UNPARSEABLE`) — never a default;
* an unknown station (`UNKNOWN_STATION`) or unresolvable item (`ITEM_UNRESOLVED`) is refused;
* the SKU is resolved against `objects.sku`, so the booking lands on the real item;
* re-sending the same day's report **replaces** the booking instead of doubling the hours.

## 4. Documents (all HIL-gated)

| Type | Posts | Purpose |
|---|---|---|
`WRDOC.PROD.REPORT` | no | the daily report as evidence, cited by the booking |
`ADOC.WIP.ABSORB` | **yes** — Dr 1210 WIP / Cr 6200 labour, 6100 machine, 6000 overhead | conversion cost leaves period expense and becomes inventory |
`ADOC.COST.VARIANCE` | **yes** — adverse Dr 5150 / Cr 1210, favourable the reverse | standard vs actual, cleared to `5150 Manufacturing Variance` |

`ADOC.WIP.ABSORB` carries a rule the legs cannot express: **`ABSORPTION_DOES_NOT_TOTAL`** —
the declared total must equal labour + machine + overhead, because the legs are built from
the parts and a wrong total would post a *balanced* entry that disagrees with itself.

## 5. The benchmark

`benchmark(workOrderId)` compares, per station, the standard minutes **for the units the
booking reports** against the measured minutes:

```
efficiency variance = (actual minutes − standard minutes) × rate
```

Positive = the station took longer than standard and lost money. For the live example:
LASER-01 standard 430 machine min / 230 labour min against 1180 / 2400 actual →
**2 308.34 adverse**, and LASER-01 is named as the worst station.

This is the "semi-intelligent bench": relations between a machine-hour, a payroll euro and a
finished unit, expressed as arithmetic on events. Every figure traces to a booking and a rate
version; nothing is a similarity score.

## 6. Verified live (real DB, real HTTP)

```
GET /api/ingest/cost/<scooter>?lot_size=100&material_cost=600.00
  material 600.00 | machine 3.18 | labour 22.60 | overhead 10.81
  conversion 36.59 → TOTAL 636.59 USD
    LASER-01 x2  mach 2.87  lab  1.92  oh 1.89
    ASSY-02  x2  mach 0.00  lab 18.44  oh 7.55
    TEST-03  x2  mach 0.31  lab  2.24  oh 1.37

POST /api/ingest/production   (the report above, as an emailed body would arrive)
  work order WO-2026-0142 · item resolved via SKU
  actual: machine 786.67 | labour 2000.00 | overhead 1074.00 → 3 860.67 · per unit 38.61

GET /api/ingest/production/WO-2026-0142
  total efficiency variance 2 308.34 · worst station LASER-01
```

Against the 1 100.00 we actually pay Meridian for a scooter, a 636.59 rolled cost implies a
**42% margin** — for the first time a computed number rather than an assertion.

## 7. Deliberately out of scope for M7

* **Machine telemetry.** `operation_bookings` accepts minutes from a report today; a PLC/OPC-UA
  feed would write the same rows. The seam is the table, not the parser.
* **Multi-level WIP.** A subassembly rolled up into a parent uses the subassembly's standard
  cost; work-in-progress *between* levels is not tracked per unit.
* **Rework loops and yield accounting** beyond `units_scrapped` and `scrap_pct`.
* **Overhead apportionment across products** by anything other than per-hour absorption.

## 8. The enterprise setup sequence this enables

The order a real deployment should follow — and it is the order the data wants:

1. **Workstations** (`work_centers`) — 10 lines × N stations, headcount each.
2. **Rates** (`work_center_rates`) — labour from payroll, machine from the asset register,
   overhead from the overhead budget ÷ available hours. Effective-dated.
3. **Routings** (`routings`) — BOM from engineering, BOW/BOA minutes from the shop floor.
4. **Production reports** — each station emails its daily output; Pat books it.
5. **Absorption** — period end, `ADOC.WIP.ABSORB` moves conversion into inventory (HIL).
6. **Variance** — `ADOC.COST.VARIANCE` clears standard vs actual to 5150.
7. Then the finished price, the margin, and the make-or-buy comparison are all derived.

Step 4 is where mail intake plugs in — **built in M8** (`MILESTONE_M8_MAIL.md`): each
station emails its daily report to one catch-all mailbox, Pat resolves the sender
against the org chart, and an authorised validator signs the day off before anything is
booked. A report is a claim until then.
