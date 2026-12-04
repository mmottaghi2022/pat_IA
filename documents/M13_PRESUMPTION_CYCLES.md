# Presumption world and 20 business cycles — what ran, what did not

Branch `m12-p0a-isolation`. Test bench, authorised kernel tools only (PPR + audit), nothing pushed or activated.

---

## 1. What was executed

`scripts/presumption-cycles.js` seeds two parties and two objects, then drives
purchase → invoice → production → sales → two payments → workflow start/advance, N times, through
`/api/mcp → call_tool → kernel execute`.

```
cycles: 20  (17 executed, 3 already present and skipped)
tool calls: 119   ok: 102   failed: 17
```

Rows after the run:

| table | before | after |
|---|---|---|
| pending_parties | 0 | **2** |
| objects | 0 | **1** new (`PRE-STL-2MM`) |
| workflow_instances | 2 | **25** |
| ledger_proposals | 3 | **83** |
| operation_bookings | 3 | 3 |

So invoices, payments and workflow instances do flow through the kernel into the ledger proposal table, and the
run is idempotent per reference (`PO-000n` already present → skipped).

## 2. Three defects the run exposed — none of them mine

**2.1 `record_production_report` cannot be satisfied.**

Its schema declares `required: []`, but the handler rejects with:

```
production report is incomplete: work_center_code, report_date, units_produced, machine_minutes, labor_minutes
```

Sending **all five at top level** produces the identical error (verified directly against `/api/mcp`). The handler
and the schema disagree about where the fields live. Every one of the 17 cycle failures is this call.

**2.2 `create_object` returned success without creating the row.**

`PRE-BRK-ASM` (the finished product) reported `ok` twice and appears **nowhere** in `objects`. Only the raw
material landed. Since `finId` was therefore undefined, the BOM relation and the specs were silently skipped —
which is why `object_specs` and `object_relations` are still **0**.

**2.3 My own harness silently skipped steps.** Because 2.2 left `finId` undefined, my `if (rawId && finId)` guard
skipped relation/spec creation **without reporting it**. A missing prerequisite produced a clean-looking run. That
is the same failure mode as the swallowed `catch` in the secretary logger: silent skips look like success.

## 3. What is therefore NOT done

- Production reports: **blocked** by 2.1 — the cycle cannot complete its produce step.
- BOM relation and object specs: **not created** (2.2 + 2.3).
- Stock movements: no receipt/issue was recorded, so `check_stock` on the presumption items has nothing to report.
- Therefore "the databases are filled" is **false**: 2 objects, 0 specs, 0 relations, 0 stock.

## 4. Next, in order

1. Inspect the `record_production_report` handler to learn the shape it really wants (progress: record, not work
   order), and align either the handler or its schema — a schema that declares nothing required while the handler
   demands five fields is a trap for every caller, not just this one.
2. Find out why `create_object` reported success for `PRE-BRK-ASM` without inserting (approval gate? name
   collision? silent rollback?).
3. Make the harness **fail loudly** when a seed prerequisite is missing, instead of skipping.
4. Re-run the 20 cycles, then check stock and ledger balance per cycle (debits = credits), then re-measure RAG on
   the populated world.
