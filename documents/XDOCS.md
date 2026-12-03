# Xdocs — internal documents

> **Namespace lock (2026-11-27):** Iranian / Farsi / RTL / Jalali material is **not** part of
> this catalogue. It lives in `documents/iran/` as locked research (`documents/iran/README.md`).
> The Farsi version is a separate, later deliverable — it must not edit the types below.

Three words, three different things. Getting them confused is how a system ends up
with "an invoice" that is a PDF, a payable, and a workflow all at once.

| Term | What it is | Where it lives |
|---|---|---|
| **`documents`** | The **attachment section**. Any file related to any object: a scooter's CAD drawing, a signed contract, a photo of a damaged crate, a scanned invoice. Evidence, not business truth. | `documents` (+ `owner_type`/`owner_id` to point at an object, party, Xdoc or workflow) |
| **Xdoc** | An **internal document**: the typed business event a source document proves or describes. | `xdoc_types` + `xdoc_fields` + `xdoc_legs` |
| **Adoc / wrdoc** | The two ledger-bearing Xdoc families: **Adoc** proves a transaction, **wrdoc** describes a stock movement. | same catalog, `family` column |

```
a PDF arrives                     it becomes                       which posts
─────────────────────────────     ───────────────────────────      ───────────────
documents (evidence, pages)  →    Xdoc (typed, validated)     →    ledger.entries
                                  ADOC.PUR.INVOICE                 Dr 2100 / Dr 2200
                                  WRDOC.GRN                        Dr 1200 / Cr 2100
```

## Families

| Family | Verb | Posts to the ledger | Example |
|---|---|---|---|
| `accounting` (Adoc) | **proves** a transaction | yes (except reconciliation) | supplier invoice, payment, credit note, journal entry |
| `warehouse` (wrdoc) | **describes** a movement | yes (except transfers) | goods receipt, issue to production, shipment, stock adjustment |
| `operations` (Xdoc) | **commits** or approves | no | purchase order, object approval, contract |
| `tax` (taxdoc) | **declares** a population to an authority | yes, tax balances only | VAT return, ESL, Intrastat, WHT, 1099/941, CbCR, DAC6, GIR, audit file |
| `reporting` (FS) | **claims** a period's position | no — derived, never posted | balance sheet, P&L, equity, cash flows, notes |

### The taxdoc invariant (TAX-1)

A taxdoc is not a transaction: it declares something to an authority about a population
that Adoc/wrdoc documents **already produced**. Its numbers must equal a ledger extract,
not create new economics — so `validate()` refuses any taxdoc leg that targets a P&L
account. A taxdoc may post only to the tax clearing accounts **2200, 2300, 2400, 2420**;
it may net, reclassify and settle tax balances, never recognise revenue, cost, expense or
inventory. Corollaries: every taxdoc names its population (`ledger_extract_hash` +
`population_count`); an amended return is a new document with `supersedes_doc_id` and
deltas (TAX-3); a declaration that moves no tax balance posts nothing (TAX-4 — ESL,
Intrastat, CbCR, DAC6, GIR, audit file); duty and import VAT enter through
`ADOC.CUSTOMS.IMPORT`, because duty is inventory cost (TAX-5). Full specification:
`documents/ACCOUNTING_DOCUMENTS_REGISTRY.md` part 10.

## The system defaults (53)

### Adoc — accounting

| Type | Proves | Ledger template | Next | Workflow |
|---|---|---|---|---|
`ADOC.PUR.INVOICE` | supplier's claim for payment | Dr 2100 GRNI (or Dr 1200 without a GRN) + Dr 2200 input tax / Cr 2000 payables | `ADOC.PAY.OUT` (hil_required) | Purchase Procedure · *match invoice to PO and receipt* |
`ADOC.PUR.DEBIT_NOTE` | correction of a supplier invoice | Dr 2000 / Cr 1200 + Cr 2200 | `ADOC.PAY.OUT` | Purchase Procedure |
`ADOC.PAY.OUT` | **cash left the business** (your example) | Dr 2000 / Cr 1001·1002·1004 (by `bank_account_code`) | — | Purchase Procedure · *process payment* |
`ADOC.PAY.IN` | customer settled an invoice | Dr 1002 / Cr 1100 | — | — |
`ADOC.SAL.INVOICE` | our claim on a customer | Dr 1100 / Cr 4000 + Cr 2300 output tax | `ADOC.PAY.IN` (awaiting_external) | — |
`ADOC.SAL.CREDIT_NOTE` | reversal of a sales invoice | Dr 4000 + Dr 2300 / Cr 1100 | `ADOC.PAY.OUT` | — |
`ADOC.CASH.EXPENSE` | petty-cash purchase | Dr 6000·5100 / Cr 1001 | — | — |
`ADOC.JRNL.ADJ` | accrual, reclass, depreciation, FX, correction | lines from the payload, **must balance** | — | — |
`ADOC.RECON.BANK` | statement line matched to internal movements | none (reconciles, posts nothing) | — | — |

### wrdoc — warehouse

| Type | Describes | Ledger template | Next | Workflow |
|---|---|---|---|---|
`WRDOC.GRN` | goods arrived against a PO | Dr 1200 / Cr 2100 (qty × unit cost) | `ADOC.PUR.INVOICE` (awaiting_external) | Purchase Procedure · *receive goods and record batch* |
`WRDOC.ISSUE` | raw material into production | Dr 1210 / Cr 1200 | — | — |
`WRDOC.PROD_RCV` | finished goods from production | Dr 1220 / Cr 1210 | — | — |
`WRDOC.SHIP` | goods out to a customer | Dr 5000 COGS / Cr 1220 | `ADOC.SAL.INVOICE` (automatic) | — |
`WRDOC.TRANSFER` | stock moved between warehouses | **none** — location ≠ value | — | — |
`WRDOC.ADJUST` | count variance / shrinkage / scrap | Dr 5100 / Cr 1200 | — | — |

### Adoc — the M3 statutory additions

| Type | Posts | Rule that protects it |
|---|---|---|
`ADOC.CUSTOMS.IMPORT` | duty → inventory, import VAT → receivable | duty is inventory cost, goods stay on the purchase invoice |
`ADOC.FX.REVAL` | monetary account ↔ 7100 | one document per item per period |
`ADOC.PAY.ROLL` | 6200 → 2150 / 2430 / 2440 | `PAYROLL_DOES_NOT_BALANCE` |
`ADOC.FA.CAPITALISE` · `ADOC.FA.DEPRECIATION` · `ADOC.FA.DISPOSAL` | 1500 · 1590 · 7200 | `FA_DISPOSAL_DOES_NOT_BALANCE` |
`ADOC.REV.CONTRACT` | 2410 / 1120 ↔ 4000 | IFRS 15 defer / recognise / contract asset |
`ADOC.LEASE.RECOGNITION` · `ADOC.LEASE.PAYMENT` | 1610 / 2050 / 6300 | `LEASE_DOES_NOT_BALANCE`, `LEASE_PAYMENT_DOES_NOT_SPLIT` |
`ADOC.WHT` | 2000 → 2420 | → `TAXDOC.WHT.DECLARATION` |
`ADOC.INTERCO.INVOICE` | 1310 / 2060 both directions | separate population for eliminations |
`ADOC.STOCK.VALUATION` | 5100 → 1200/1220 | IAS 2 NRV write-down |
`ADOC.RECON.SUBLEDGER` · `ADOC.RECON.VAT` | neither posts | `SUBLEDGER_NOT_RECONCILED`, `VAT_RECON_MISMATCH` |

A balanced entry can still be economically wrong, so these types add arithmetic rules a
balance check cannot express: payroll that does not add up, a disposal whose gain disagrees
with its proceeds, a lease payment split that does not reach the payment, a reconciliation
claiming a difference that is not the difference.

### reporting — statements and registers

| Type | Derived from | Refuses |
|---|---|---|
`FS-01` | trial balance → assets vs liabilities + equity | to balance by adjustment |
`FS-02` | trial balance → gross and operating profit | to disagree with its own subtotals |
`FS-03` | opening + period result + movements | to skip a movement |
`FS-04` | P&L + operating/investing/financing | to leave opening + net ≠ closing |
`FS-05` | authored policies and disclosures | — |

Every statement carries `trial_balance_hash` and `open_gaps`. A statutory basis with gaps,
or without a comparative, is refused.

### taxdoc — tax declarations

| Type | Declares | Ledger | Standard |
|---|---|---|---|
`TAXDOC.VAT.RETURN` | output vs deductible input tax, payable or reclaimable | Dr 2300 / Cr 2200 / Cr 2400 | VAT Dir. Art 250, 252 |
`TAXDOC.VAT.OSS` | VAT due per Member State of consumption | Dr 2300 / Cr 2400 | Art 369g |
`TAXDOC.VAT.ESL` | intra-Community supplies per customer | none | Art 262–264 |
`TAXDOC.INTRASTAT` | dispatches/arrivals by CN8 and partner | none | Reg. 2019/2152 |
`TAXDOC.WHT.DECLARATION` | withheld tax reclassified to a liability | Dr 2000 / Cr 2420 | national WHT; IRC 1441/1446 |
`TAXDOC.US.INFO_RETURN` | 1099 / 1042-S per recipient | none | IRC 6041, 6050W, 1441 |
`TAXDOC.US.PAYROLL.RETURN` | 941 / 940 / 945 | none | IRC 31, 3301, 3402 |
`TAXDOC.US.INCOME.RETURN` | 1120 / 1120-S / 1065 filed position | none | IRC 6012, 6031, 6037 |
`TAXDOC.CBCR.FILING` | group data per jurisdiction | none | Dir. 2016/881 |
`TAXDOC.DAC6.DISCLOSURE` | reportable cross-border arrangement | none | Dir. 2018/822 |
`TAXDOC.PILLAR2.GIR` | GloBE top-up tax per jurisdiction | none | Dir. 2022/2523 |
`TAXDOC.AUDIT.FILE` | SAF-T / FEC / GoBD export, hashed | none | OECD SAF-T; GoBD |

### Xdoc — operations

| Type | Commits | Posts | Next | Workflow |
|---|---|---|---|---|
`XDOC.PO` | a commitment to buy | no | `WRDOC.GRN` (awaiting_external) | Purchase Procedure · *create purchase order* |
`XDOC.OBJ.APPROVAL` | a discovered object usable in purchasing | no | `XDOC.PO` (hil_required) | New Object Approval |
`XDOC.CONTRACT` | terms governing future documents | no | — | — |

## What each type must carry

Required data is a row in `xdoc_fields`, with the standard that demands it:

* **Purchase invoice** — supplier name, supplier tax ID, invoice number, doc date,
  due date, currency, net, tax, gross, PO reference, line items.
  *(VAT invoice content; three-way match PO ↔ GRN ↔ invoice; IAS 2 cost of purchase)*
* **Outgoing payment** — payee, bank account code, amount, **value date**, method, and
  **`settles`**: a payment must state which document(s) it settles.
  *(IAS 7; IAS 21 value date)*
* **Goods receipt** — item, quantity, uom, warehouse, received date, PO reference,
  condition, unit cost. *(IAS 2)*
* **Journal entry** — description, period, lines; debits must equal credits.
* **Contract** — counterparty, effective date, term, payment terms, penalty,
  termination notice. *(IFRS 15 contract existence; IAS 37)*

## The envelope every Xdoc carries

Composed from `COMMON` in `xdoc-catalog.js`. Requiredness is applied **per family**
(`FAMILY_ENVELOPE` in `xdocs.js`), because a warehouse movement has no VAT tax point and
a VAT return's `period_key` does its own period work.

| Field | Required for | Standard |
|---|---|---|
`doc_date` | all | IAS 1 presentation |
`currency` | all | IAS 21 |
`doc_number` | all | VAT Dir. Art 226(2) — sequential unique number, allocated by the house secretary |
`posting_period` | accounting, warehouse, tax | IAS 1; Art 252 |
`tax_point_date` | accounting | **Art 226(7)** — the tax point, not the invoice date, decides the VAT period |
`fx_rate` + `fx_rate_date` | when `currency` ≠ functional | **IAS 21.21** — a foreign-currency amount is unverifiable without both |
`document_hash` | on emission | project rule 3 — SHA-256 of the canonical payload (`computeDocumentHash`) |
`reverses_id` | on a reversal | project rule 2 — a reversal is a new document, never an edit |
`approved_by` | before `posted` | HIL gate |

Deterministic envelope rules: `MISSING_ENVELOPE_FIELD`, `FX_RATE_MISSING`,
`TAX_POINT_OUTSIDE_PERIOD` (the tax point must fall inside the posting period),
`HASH_FORMAT`, `TAXDOC_FX`.

> **Fixed defect:** `TYPE()` used to compose `fields` *before* spreading the type, so
> `...t` overwrote it and the entire `COMMON` envelope was dropped for every type that
> declared its own fields — which was all of them. `doc_date` and `currency` were never
> actually required until M2. `tests/xdocs.test.js` now asserts every type inherits the
> envelope, so it cannot regress silently again.

### Content added in M2

* **`ADOC.SAL.INVOICE`** — `vat_category_code` (EN 16931 S/Z/E/AE/K/G/O/L/M),
  `exemption_reason`, `buyer_reference` (Art 226(6)/(11)/(16)(17) as amended by ViDA).
* **`ADOC.PUR.INVOICE`** — `reverse_charge` (none / domestic / intra-EU B2B / import) and
  `match_result` (matched / price_variance / quantity_variance / unmatched).
* **`ADOC.SAL.CREDIT_NOTE` / `ADOC.PUR.DEBIT_NOTE`** — `corrects_invoice_id` is **required**:
  a correction that cannot name its original is a claim, not a document.
* **`ADOC.PAY.OUT`** — `discount_taken`, `wht_withheld`, `bank_recon_ref`.
* **`ADOC.RECON.BANK`** — `statement_line_id` (camt.053 entry reference) and `match_type`
  (auto_exact / auto_tolerance / manual): how a line was matched is an audit question.
* **`ADOC.JRNL.ADJ`** — `reason_code` is mandatory and `reverses_entry_id` records linkage.

## Validation (deterministic, no LLM)

`xdocs.validate(type_code, payload)` returns `{ok, failures[], legs[], next_move, workflow}`.

1. **Required fields** present, typed. Money must be a **decimal string**; a JS number
   is rejected outright (floats never touch an amount).
2. **Conditional legs** resolved: `grn_reference` picks GRNI vs inventory,
   `bank_account_code` picks the cash account, `tax_amount>0` adds the tax leg.
3. **Double-entry balance** in integer minor units (BigInt). Unbalanced → refused, never
   "corrected".
4. **Account codes** must exist in the chart of accounts. Adding a leg that references
   a non-existent account is a catalog error, not a runtime surprise.
5. Failures are returned with `field`, `code` and `standard_ref` — they open review
   items, they do not mutate data.

## How a source document becomes an Xdoc

`xdocs.classify({document_type, fields})` — deterministic, never the model's choice:

| Source | Candidates |
|---|---|
| invoice with a vendor | `ADOC.PUR.INVOICE` |
| invoice with only a customer | `ADOC.SAL.INVOICE` |
| receipt | `ADOC.CASH.EXPENSE`, `ADOC.PAY.OUT` |
| bank statement | `ADOC.RECON.BANK` + **N ×** `ADOC.PAY.IN` / `ADOC.PAY.OUT` |
| contract | `XDOC.CONTRACT` |
| report | `ADOC.JRNL.ADJ` (usually none — memos only) |

A bank statement is deliberately **not one Xdoc**: it is a reconciliation plus one
payment document per matched line. A contract posts nothing at all.

## Adding or changing a type

The catalog is data. `documents/xdoc-catalog.js` seeds the tables; a row that a human
has taken over (`is_system_default = 0`, or `status != 'approved'`) is never
overwritten by a re-seed. New types and changed required fields are a catalog edit +
review, exactly like a skill amendment — no deploy, no code path.

## The payload is assembled, not dictated

`propose_document_action` with `xdoc_type` does not accept the amounts. It derives the
payload from the document's own extraction and its resolved line items, records where
each field came from, and refuses the proposal when the paper does not support a
field. See **`XDOC_ASSEMBLY.md`** — the short version is that a model choosing the net
amount can transpose a digit, and the result is a *balanced* entry that every control
downstream will trust.

```
GET /api/ingest/:documentId/xdoc-preview      payload + provenance + blockers
GET /api/ingest/assembly/types                which types have a recipe
```

## Deliberately not done yet

* **Draft emission.** `propose_document_action` assembles the payload, validates it and
  resolves the legs, then records a *proposal* in SQLite. It does not create a row in
  `core.documents`. Where drafts live (SQLite staging vs Postgres `status='draft'`) is
  still an open decision.
* **1:N materialisation.** Statements and reports need a parent/child model before they
  can emit multiple Xdocs in one action.
* **Numbering sequences** are declared (`PO-{YYYY}-{seq}`) but not allocated.
* Types with no workflow yet (sales invoice, credit note, journal, issue, shipment) have
  `workflow_skill_id = NULL` and are marked `approval_gate` only — visible, not hidden.
