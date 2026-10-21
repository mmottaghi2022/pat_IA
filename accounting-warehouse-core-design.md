# Accounting + Warehouse Core Design

This defines the ledger structure, account hierarchy, and warehouse integration for the event-sourced core — built on standard accounting classification (GAAP/IFRS-compatible), but implemented as layered tags on your event log rather than hardcoded relational tables.

## 1. Standards baseline

Every account in a standard chart of accounts belongs to exactly one of five fundamental types. This classification is universal across GAAP and IFRS and drives everything downstream (which financial statement an account appears on, and its normal debit/credit balance):

| Type | Normal balance | Appears on |
|---|---|---|
| Assets | Debit | Balance Sheet |
| Liabilities | Credit | Balance Sheet |
| Equity | Credit | Balance Sheet |
| Revenue | Credit | Income Statement |
| Expenses (incl. COGS) | Debit | Income Statement |

This 5-type rule is the one thing that must be enforced as a hard constraint in your system — every event's tags resolve to one of these types, and that type determines whether a debit or credit increases the balance. Everything else (groups, subgroups, individual accounts) is flexible metadata layered on top.

## 2. Layered account hierarchy (5 levels)

Rather than a fixed relational table per level, model this as a hierarchy of tags attached to each account reference, resolved at report-generation time:

```
Level 1 — Account Type      (Asset, Liability, Equity, Revenue, Expense)
Level 2 — Account Group     (Current Assets, Fixed Assets, Current Liabilities, Operating Expenses...)
Level 3 — Account Subgroup  (Inventory, Cash & Equivalents, Accounts Payable, COGS...)
Level 4 — GL Account        (Raw Materials Inventory, Finished Goods Inventory, Trade Payables...)
Level 5 — Dimension tags    (cost center, project, warehouse location, vendor, entity — free-form, not hierarchical)
```

Levels 1–4 form a strict tree (an account belongs to exactly one parent at each level) — store this as a **reference table** (account_id, level, parent_id, name, normal_balance), not as flat text, so rollups are just recursive joins. Level 5 is where your flexible tagging system lives — many-to-many, no fixed hierarchy, exactly the "smart tagging" approach you wanted from the start.

## 3. Standard numbering convention

Industry-standard block numbering (used across most ERPs/accounting software; not a legal requirement but universally recognized, which matters for anyone auditing or reading your books):

| Range | Type |
|---|---|
| 1000–1999 | Assets |
| 2000–2999 | Liabilities |
| 3000–3999 | Equity |
| 4000–4999 | Revenue |
| 5000–5999 | Cost of Goods Sold (COGS) |
| 6000–6999 | Operating Expenses |
| 7000–7999 | Other Income / Expense |
| 8000–9999 | Reserved (tax, extraordinary items) |

## 4. Example layered chart of accounts (with warehouse accounts included)

| Code | Level 1 (Type) | Level 2 (Group) | Level 3 (Subgroup) | Level 4 (GL Account) |
|---|---|---|---|---|
| 1000 | Asset | Current Assets | Cash & Equivalents | Operating Cash |
| 1100 | Asset | Current Assets | Accounts Receivable | Trade Receivables |
| **1200** | Asset | Current Assets | **Inventory** | **Raw Materials Inventory** |
| **1210** | Asset | Current Assets | **Inventory** | **Work-in-Progress Inventory** |
| **1220** | Asset | Current Assets | **Inventory** | **Finished Goods Inventory** |
| 1500 | Asset | Fixed Assets | Property & Equipment | Warehouse Equipment |
| 2000 | Liability | Current Liabilities | Accounts Payable | Trade Payables |
| **2100** | Liability | Current Liabilities | Accrued Liabilities | **Goods Received, Not Invoiced (GRNI)** |
| 3000 | Equity | Equity | Retained Earnings | Retained Earnings |
| 4000 | Revenue | Revenue | Sales | Product Sales |
| **5000** | Expense | COGS | **Cost of Goods Sold** | **COGS — Finished Goods** |
| **5100** | Expense | COGS | **Inventory Adjustments** | **Inventory Shrinkage / Write-off** |
| 6000 | Expense | Operating Expenses | Warehouse Operations | Warehouse Labor & Overhead |

The bolded accounts are the ones warehouse activity touches directly — this is the bridge between the two systems.

## 5. Ledger structure: General Ledger + sub-ledgers

- **General Ledger (GL)**: the top-level aggregation — every posted event rolls up here by account. This is a *view*, computed from the event log, not a separately maintained table.
- **Sub-ledgers**: detailed transaction logs for a specific domain (AP, AR, Fixed Assets, and — for you — **Warehouse/Inventory**) that must reconcile exactly to a single **control account** in the GL.
  - Example: every individual stock movement lives in the Warehouse sub-ledger; the sum of all warehouse-sub-ledger balances must always equal the GL's Inventory control accounts (1200/1210/1220). If they don't match, something in the event pipeline is broken — this reconciliation check should be an automated, continuous test in your system, not a period-end manual task.

This control-account pattern is exactly how real accounting systems keep sub-systems (like warehouse management) decoupled from the GL while staying auditable.

## 6. Warehouse core object model

Mirrors the same event-sourced pattern as accounting — warehouse activity is also a stream of immutable events, not mutable "current stock" rows:

- **Item/SKU** — master data: id, description, unit of measure, valuation method.
- **Warehouse/Location** — physical or logical storage location.
- **Stock Movement Event** — the core event type, with a `movement_type`: `Receipt`, `Issue`, `Transfer`, `Adjustment`, `Return`. Each event carries item, quantity, location(s), unit cost, timestamp, source_ref, and tags — same shape philosophy as your accounting events.
- **On-hand quantity** is a *projection*: sum of all stock movement events for an item/location, exactly like an account balance is a sum of ledger events.

## 7. Warehouse → ledger event mapping

Every warehouse event type maps to a predefined debit/credit pair — this replaces what SAP calls "movement type determination," but as a small, editable mapping table instead of a hardcoded module:

| Movement type | Debit | Credit |
|---|---|---|
| Goods Receipt (from PO, not yet invoiced) | 1200 Raw Materials Inventory | 2100 GRNI |
| Vendor Invoice Matched | 2100 GRNI | 2000 Trade Payables |
| Issue to Production | 1210 WIP Inventory | 1200 Raw Materials Inventory |
| Finished Goods Completed | 1220 Finished Goods Inventory | 1210 WIP Inventory |
| Sale / Shipment | 5000 COGS | 1220 Finished Goods Inventory |
| Inventory Adjustment (shrinkage) | 5100 Inventory Write-off | 1220/1200 (relevant inventory account) |

This mapping table is itself just data — extendable the same way your skill library is: propose a new mapping, HIL-approve it, promote it. No code changes needed to add a new movement type.

## 8. Inventory valuation (affects event amounts, not structure)

Choose one costing method up front — it determines the unit cost written into each Stock Movement event, which then flows into the COGS calculation at sale/shipment:

- **FIFO** (first-in, first-out) — oldest cost layer consumed first. Most common, closely tracks physical flow.
- **Weighted Average** — simpler to compute, smooths out cost fluctuations. Easier for a first prototype.

Recommendation for prototype: start with **weighted average** — it requires no cost-layer tracking (just running average cost per item), which is much simpler to implement correctly in an event-sourced model before you add FIFO's cost-layer complexity later.

## 9. Lot/batch tracking and configurable costing method

Extend the warehouse core model to track cost at the batch level, and make the costing method a per-item setting rather than a system-wide constant:

**Data model additions**
- **Batch/Lot** — a new entity: `batch_id`, `item_id`, `receipt_event_id` (links back to the Stock Movement event that created it), `unit_cost`, `quantity_received`, `quantity_remaining`, `received_date`, optional `expiry_date`. Every Goods Receipt event creates exactly one new batch.
- **Stock Movement events** (Issue, Transfer, Sale) now reference one or more `batch_id`s consumed, not just an item — this is what gives you full traceability (which physical batch fulfilled which order) in addition to costing.
- **Item master** gains a `costing_method` field: `fifo_lot`, `weighted_average`, or `specific_identification`. This is a configuration choice per item (or per company as a default), not a hardcoded system behavior — consistent with keeping business rules as editable data rather than code.

**Consumption logic per method**
- `fifo_lot` — consume from the oldest `batch_id` with `quantity_remaining > 0` first (exactly what you described).
- `weighted_average` — ignore individual batches for costing; recompute a running average cost across all batches for the item after every receipt.
- `specific_identification` — the event explicitly names which batch(es) to consume, used for unique/serialized items where physical identity matters more than purchase order.

This means your COGS calculation is always: **look up which batch(es) a Sale event consumed → use those batches' `unit_cost` → post COGS at that cost.** The method only changes *which* batch(es) get selected, not the mechanics of posting.

## 10. Inflation revaluation as a separate event type

Add a distinct event type to the accounting ledger — `Inflation Revaluation` — that is completely separate from and runs on top of whichever costing method is active. It does not change how batches are consumed; it periodically restates balances to current purchasing power, mirroring the IAS 29 mechanism:

- **Trigger**: a scheduled period-end job (monthly/quarterly), driven by a general price index value you configure or fetch (e.g. a national CPI series).
- **Scope**: applies to non-monetary balance sheet items — inventory, fixed assets, equity — not to monetary items like cash or payables, which are already stated in current terms.
- **Mechanics**: for each affected account, compute the restated value using the price index ratio between the original transaction date and the current period end, and post the difference as a `Revaluation Gain/Loss` event, tagged separately from operating COGS so it never contaminates your operating margin reporting.
- **New GL accounts needed**: add `3900 — Revaluation Reserve` (Equity) and `7100 — Net Monetary Gain/Loss` (Other Income/Expense) to the chart of accounts from Section 4, to hold the offsetting entries this produces.

This keeps the three concerns cleanly separated, which is the important architectural point: **costing method** determines which historical cost gets used at the moment of consumption; **lot tracking** gives you traceability and supports any costing method; **inflation revaluation** is a periodic, independent correction layer that makes your statements meaningful in real terms without ever touching how COGS is calculated day-to-day.

## 11. How this fits your existing architecture

Nothing here changes the core design — it's the same pattern applied twice:

```
Warehouse events (stock movements)  ──┐
                                       ├──▶  mapped via movement-type table  ──▶  Accounting event log (ledger)
Direct financial events (invoices)  ──┘
                                                        │
                                                        ▼
                                     Projections: GL balances, sub-ledger balances,
                                     Trial Balance, Balance Sheet, P&L
```

Warehouse is a **producer of accounting events**, not a separate accounting system — every physical stock movement that has a financial impact should emit a corresponding entry into the same immutable ledger you already built in Phases 1–4, tagged appropriately, and reconciled continuously against the warehouse sub-ledger.
