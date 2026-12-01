# M10 — One receipt, N movements; and the five register views

**Status: built.** Goods receipts assemble per line (with a warehouse master behind
them), and the five Layer-2 registers became documents. Registry coverage
**90.1% → 92.9%**, Layer 2 now **14 covered / 0 partial / 0 missing**.
Catalog 90 → **95 types**. 17 new tests (`tests/grn-assembly.test.js`,
`tests/register-views.test.js`).

---

## 1. A receipt is not one document

`WRDOC.GRN` requires `item_id`, `quantity`, `unit_cost` and a warehouse **per
movement**. A receipt note with two lines received into stock is therefore *two*
documents, with two batches and two pairs of legs. The old assembly could not
express that at all: it returned one payload, so a two-line receipt either booked
half the goods or asked a human to split the note by hand.

Assembly now has recipes marked `per_line`. `assembleBatch()` returns one assembly
per line, and each movement gets **its own document number** derived from a base
(`GRN-2026-0088-1`, `-2`): two movements under one number would make one of them
unfindable.

```
GRN-2026-0088 (2 lines)  →  WRDOC.GRN #1  Dr 1200 220,000.00 / Cr 2100 220,000.00
                            WRDOC.GRN #2  Dr 1200  12,200.00 / Cr 2100  12,200.00
```

The tool records **two proposals**; neither is posted. `propose_document_action`
now returns `{count, proposals[]}` for a batch, and refuses the whole batch if any
single line has a blocker — *a half-received shipment is worse than an unposted one*.

## 2. A movement points at a warehouse, or it does not happen

The catalog has always wanted `warehouse_id` as a UUID. The paper says
`Warehouse D`. Nothing in the system could turn one into the other, so the field
was effectively unassemblable — and inventing a UUID would have pointed the
movement at nothing.

`migrations/015_warehouses.sql` + `documents/warehouses.js` add the master:
`code → warehouse_id`, resolved by code then by name, **never fuzzily** (stock in
the wrong location is stock that does not exist). Deactivate, never delete:
movements cite the row forever. Routes: `GET|POST /api/ingest/warehouses`,
`DELETE /api/ingest/warehouses/:code`.

If the document names a warehouse that is not provisioned, assembly reports
`WAREHOUSE_UNRESOLVED` and lists what *is* provisioned — the operator is told what
to obtain, not what the system assumed.

## 3. Two extraction bugs the live document found

Neither was reachable from the text fixtures; both produced plausible values.

**A column header is not a reference.** Docling collapses a header row into one
paragraph: `Goods Receipt No · Receipt date · Purchase Order · Delivery note ·
Warehouse · GRN-2026-0088`. The single-shot regex read "Purchase Order **Delivery**"
and made `po_number = "Delivery"` — and the three-way match then compared an
invoice against a purchase order called Delivery. `take()` now walks every
occurrence and rejects captures that are themselves label words, and requires a
digit in anything ending `_number` / `_ref`.

**A distribution note is not a location.** `Warehouse copy · accounting copy` made
`warehouse_code = "COPY"` under a case-insensitive class. The code class is now
case-sensitive, capped at six characters, and rejects anything containing a
four-digit run — so `GRN-2026-0088` after the word "Warehouse" is not a warehouse.

## 4. The five register types

Layer 2 had five `partial` documents: the movements existed, the *listing* did not.
They are now documents, and each one checks what a totals reconciliation cannot see:

| registry | type | the check that matters |
|---|---|---|
| BE-06 | `REG.STOCK.LEDGER` | opening + movements = closing in quantity **and** value, the running balance is verified line by line, and it reconciles to the inventory account |
| BE-07 | `REG.FIXED_ASSETS` | per-asset roll-forward (opening + additions + charge − disposals), the charge ties to 6100, and no asset is over-depreciated |
| BE-11 | `REG.GRNI` | per-line open value reconciles to 2100, over-invoiced lines are refused, and anything open past 90 days must appear in `aged_lines` with a reason |
| BE-12 | `REG.REVENUE.CONTRACTS` | price = recognised + deferred, and a contract is either an asset **or** a liability — never both netted into one row (IFRS 15.105) |
| BE-13 | `REG.LEASES` | current + non-current = liability, ROU vs liability drift is explained, term agrees with the dates, and the short-term exemption needs a stated policy (IFRS 16.6) |

Two of my own rules were wrong on first write and the tests caught them:

- `ASSET_ACCUMULATED_MISSTATED` fired because I summed cost and charge but never
  accumulated the closing balances.
- `CONTRACT_ASSET_AND_LIABILITY` fired on *every* partly-performed contract, because
  I treated "recognised > 0 and deferred > 0" as a conflict. It is the normal case.
  The real IFRS 15.105 test is a per-contract asset **and** liability, which the
  register now carries explicitly.

## 5. What the numbers say

```
registry:  95 documents · 78 covered · 13 partial · 0 missing · 4 n/a  =  92.9%
layer 2:   14 covered · 0 partial · 0 missing · 1 n/a
catalog:   95 Xdoc types
```

Remaining `partial` (13): SD-13/14/15/18/22 (a sub-document or a field on a sales
invoice), GL-05 (intercompany elimination file), FS-03/04/05 (prior-year
comparatives), TX-EU-05, TX-US-03/04 (transmittal sub-documents), RT-03 (e-archive
retrievability). None is a missing type; each is a specific, named gap.

## 6. Honest limits

- **The registers are types, not yet derivations.** `REG.VAT.SALES` and the agings
  have renderers in `documents/registers.js`; the five new ones are validated
  documents whose payload is supplied from the ledger extract. Deriving them
  automatically is the next step, and the coverage notes say so rather than
  implying it exists.
- **`WRDOC.ISSUE`, `TRANSFER`, `ADJUST` have no assembly recipe yet.** They need
  the same per-line treatment plus a source location; the mechanism is in place.
- **`condition` is derived from the document text**, not from a checkbox. A receipt
  that mentions "damaged" or "short delivered" records the condition, but a
  receipt that is damaged and says nothing will read as `ok`.

## 7. Files

| File | Change |
|---|---|
| `migrations/015_warehouses.sql` | warehouse master |
| `migrations/016_document_actions.sql` | rebuild: `record_goods_receipt`, `adjust_stock` accepted |
| `documents/warehouses.js` | resolve / list / add / deactivate (new) |
| `documents/assemble.js` | `per_line` recipes, `assembleBatch()`, warehouse resolution, per-line provenance |
| `documents/extract.js` | `warehouse_code`; label-word guard; reference-only captures |
| `documents/tools.js` | batch proposals; one document number per movement |
| `documents/pipeline.js` | two more proposalable action types |
| `documents/routes.js` | batch-aware preview; warehouse routes |
| `documents/xdoc-catalog.js`, `documents/xdocs.js` | five register types + their rules |
| `tests/grn-assembly.test.js`, `tests/register-views.test.js` | new |

**393/394 tests pass** (1 skipped: real-docling).
