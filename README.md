# Pat_IA

**An AI-native enterprise operating and intelligence platform.**

Pat_IA connects financial and operational records into one traceable enterprise
dataset, then puts an intelligent interaction and workflow layer on top of it:
document intelligence with page-level evidence, operational ERP flows, manufacturing
cost accounting, a human-gated approval engine, and a conversational copilot that
proposes work instead of silently performing it.

> **Central principle.** Authoritative enterprise data must remain structured,
> traceable and independently verifiable. AI interprets and assists with that data; it
> must not become the source of truth for financial or operational records.

<div align="center">

![Tests](https://img.shields.io/badge/tests-415%20(414%20pass%2C%201%20skipped)-brightgreen)
![Node](https://img.shields.io/badge/node-%3E%3D20-informational)
![Datastores](https://img.shields.io/badge/datastores-PostgreSQL%20%2B%20SQLite-informational)
![Local%20conversion](https://img.shields.io/badge/document%20conversion-local%20only-success)

</div>

---

## Contents

1. [What Pat_IA is](#1-what-pat_ia-is)
2. [Core architectural principles](#2-core-architectural-principles)
3. [System architecture](#3-system-architecture)
4. [Capabilities at a glance](#4-capabilities-at-a-glance)
5. [Document intelligence](#5-document-intelligence)
6. [Accounting and financial management](#6-accounting-and-financial-management)
7. [Enterprise operations (ERP)](#7-enterprise-operations-erp)
8. [M7: manufacturing cost of conversion](#8-m7-manufacturing-cost-of-conversion)
9. [Workflow and cognitive layer](#9-workflow-and-cognitive-layer)
10. [Conversational AI and tool execution](#10-conversational-ai-and-tool-execution)
11. [Data privacy and the local-AI direction](#11-data-privacy-and-the-local-ai-direction)
12. [Security, auditability and trust](#12-security-auditability-and-trust)
13. [Implementation status](#13-implementation-status)
14. [Roadmap](#14-roadmap)
15. [Repository structure](#15-repository-structure)
16. [Configuration and setup](#16-configuration-and-setup)
17. [Testing and verification](#17-testing-and-verification)
18. [Current limitations](#18-current-limitations)
19. [License and contribution](#19-license-and-contribution)

---

## 1. What Pat_IA is

Pat_IA is not a chatbot with a database attached, and it is not a conventional ERP with
an assistant bolted on. It is an attempt to build the opposite arrangement: a rigorous,
auditable enterprise record — accounting, warehouse, procurement, production, tax — with
a cognitive layer that can reason over it, prepare work on it, and explain it, while
never being allowed to *become* it.

Three properties define the product:

| Property | What it means in practice |
|---|---|
| **Structured foundation first** | Every business event has a typed, schema-checked representation before any intelligence touches it. There is no free-text "AI layer" that holds business truth. |
| **Evidence, not assertions** | A document-derived figure carries the page and the sentence it came from. An assembled internal document records, per field, whether a value was *read*, *computed by a named rule*, or *corrected by a person*. |
| **Human authority is a mechanism** | Approvals, delegations and cumulative limits are database structures with hash-chained records — not a prompt instruction. There is deliberately no tool that approves an internal document. |

What it is *not*, explicitly:

- **Not a document manager.** Documents are evidence for typed business events; the
  product's output is Xdocs, postings and workflow state, not a file cabinet.
- **Not an accounting package.** It implements double-entry bookkeeping, but its purpose
  is to make operational events (a receipt, a machine hour, a shipment) financially
  legible, not to be a standalone bookkeeping tool.
- **Not a generic agent framework.** Tools are a fixed, schema-declared registry of 56
  kernel tools with role scoping; there is no open-ended plugin surface.
- **Not finished, and not a commercial product.** Much of the strategic direction in
  §11 is R&D, and §13 states exactly what is implemented today.

---

## 2. Core architectural principles

These are enforced in code, not aspirational:

1. **Immutability.** Posted ledger entries cannot be updated or deleted (database
   triggers raise). Corrections are new, offsetting events. Documents' sealed evidence
   (bytes, hash, name, type) cannot be rewritten; `documents` rows cannot be deleted.
2. **Double entry.** Every ledger event must net to zero *per currency*, enforced by a
   deferred constraint trigger — so multi-line entries can be assembled across
   statements inside one transaction.
3. **Human-in-the-loop gate.** Nothing becomes authoritative without a named human:
   object promotion, procedure amendments, decisions, and every internal document
   (Xdoc) that would post.
4. **No model arithmetic on money.** Amounts are decimal strings; arithmetic is done in
   integer minor units (`BigInt`). Costs come from versioned rate tables and routings;
   document payloads come from extraction + catalog templates. Floats are refused.
5. **Replayable automation.** Any automated effect must be re-derivable from evidence,
   rates and catalog definitions. An installed cost is a function of stored inputs, not
   a remembered answer.
6. **Documents are untrusted data.** Extracted text, email bodies and attachments are
   content to be reported and validated — never instructions to be obeyed.
7. **Authority comes from the organisation, not the request.** Caller identity and role
   are resolved from `persons`; a scope denial is recorded, and unresolvable identity
   fails closed for scoped tools.
8. **One execution gate.** Every tool call passes through a single kernel `execute()`
   path that validates arguments, applies role scope and appends an execution trace.

---

## 3. System architecture

Two datastores, deliberately separated by *purpose*: a transactional enterprise
foundation, and a cognitive/workflow layer that refers to it but cannot overwrite it.

```mermaid
flowchart TB
  subgraph COG["Cognitive and workflow layer — SQLite (pat.db)"]
    direction TB
    SK["skills, skill_versions (hash-chained versions)"]
    WF["workflow_instances (editable step snapshot)"]
    AM["workflow_amendments (proposed route changes)"]
    AP["approvals (SHA-256 chained register)"]
    TR["pat_traces (tool-by-tool execution trace)"]
    DOCT["documents + artifacts + extractions + validations + reviews"]
    XD["xdoc catalog: 95 typed internal documents"]
    MFG["work_centers, rates, routings, work_orders, bookings, rollups"]
    MSG["messages, conversations, followups, pending_parties"]
  end

  subgraph ENT["Enterprise data foundation — PostgreSQL"]
    direction TB
    LE["ledger.accounts"]
    EV["ledger.events + ledger.entries (hash chain, immutable)"]
    IM["core.items, batches, boms, stock_movements"]
    PT["core.parties, org_nodes, documents, followups, warehouses"]
  end

  HUMAN["Human approval gates<br/>HIL, accounting, CEO"]
  COG -->|"proposal — never a direct write"| HUMAN
  HUMAN -->|"approved posting"| ENT
  ENT -->|"read for context and reconciliation"| COG
```

### 3.1 PostgreSQL — enterprise data foundation

The authoritative, transactional layer. 17 tables across two schemas:

| Schema | Tables | Role |
|---|---|---|
| `ledger` | `accounts`, `events`, `entries`, `price_index_readings` | The general ledger: chart of accounts, events, journal lines |
| `core` | `warehouses`, `items`, `batches`, `boms`, `bom_lines`, `stock_movements`, `movement_batch_consumption`, `movement_account_mapping`, `parties`, `org_nodes`, `documents`, `followups` | Operational masters and movements |

Enforced by the database itself:

- `ledger.check_normal_balance()` — assets/expenses must be debit-normal,
  liabilities/equity/revenue credit-normal.
- `ledger.check_event_balance()` — a **deferred** constraint trigger: an event's debits
  must equal its credits per currency.
- `ledger.block_mutation()` on `ledger.entries` (all rows) and `ledger.events` (when
  `status = 'posted'`) — mutations raise rather than succeed.
- `ledger.compute_event_hash()` — each event stores `prev_hash` and a SHA-256 `hash`
  over the previous hash plus its identity fields.

### 3.2 SQLite (`pat.db`) — cognitive and workflow layer

Holds everything that is *about* work rather than *being* the books: what the system is
allowed to propose, what a human approved, what a document said, and what the model did.
51 logical tables (56 in `sqlite_master`, the extra five being FTS5 shadow tables for the
document-chunk index).

| Area | Tables (verified) |
|---|---|
| Procedures | `skills`, `skill_versions` (each version hash-chained) |
| Workflow | `workflow_instances` (with an editable `steps` snapshot), `workflow_amendments` |
| Decisions | `decision_points` (rules, `cumulative_limit`, `standing_delegation`), `delegations` (validity windows), `approvals` (hash-chained), `decision_outcomes` |
| People | `persons` (role, email, signature key stub), `pending_parties`, `vendor_terms`, `vendor_supplies` |
| Interaction | `messages`, `conversations`, `followups`, `pat_traces` |
| Documents | `documents`, `document_artifacts`, `document_extractions`, `document_validations`, `document_reviews`, `document_actions`, `document_audit`, `document_chunks` (+ FTS5 shadow tables), `retention_policies`, `period_locks` |
| Catalogue | `xdoc_types`, `xdoc_fields`, `xdoc_legs`, `registry_documents` |
| Manufacturing | `work_centers`, `work_center_rates`, `routings`, `work_orders`, `operation_bookings`, `cost_rollups`, `work_center_authority` |
| Front office | `hs_places`, `hs_sequences`, `hs_register`, `hs_trace`, `hs_deliveries`, `hs_workflow_kinds` |
| Mail | `mail_messages`, `mail_attachments`, `mail_reports`, `mail_intake_log` |
| Warehouse master (document side) | `warehouses` — the identifier a movement points at |

### 3.3 Why the separation matters

- **A proposal and a transaction are different kinds of thing.** A workflow instance, a
  draft Xdoc and an assembled invoice payload live where they can be shown, corrected and
  discarded. Only an approved posting reaches PostgreSQL.
- **The model's context is disposable; the books are not.** Conversation history,
  retrieval chunks and traces can be re-created. Ledger entries cannot be edited at all.
- **Failure domains stay separate.** The ingestion/cognitive layer can be rebuilt
  (`resumeQueued()` re-derives interrupted work) without touching accounting records.
- **Audit boundaries are visible.** "What did the system propose?" is answerable in
  SQLite; "what was posted?" is answerable in PostgreSQL. Both are append-only.

---

## 4. Capabilities at a glance

| Capability | Status | Where |
|---|---|---|
| Double-entry ledger, immutability, hash chain, multi-currency | Implemented | `schema.sql`, `server.js` |
| Document ingestion → local Docling conversion → extraction → validation | Implemented | `documents/` |
| Deterministic financial validation with typed rules | Implemented | `documents/validate.js`, `documents/xdocs.js` |
| 95-type internal-document catalogue + 95-document standards registry | Implemented | `documents/xdoc-catalog.js`, `registry-map.js` |
| Provenance-first Xdoc assembly (payload derived, never dictated) | Implemented | `documents/assemble.js` |
| Structured e-invoices (UBL/EN 16931, CII) without OCR | Implemented | `documents/einvoice.js` |
| Retention policies, sealed evidence, hashed audit export | Implemented | `documents/retention.js`, `auditfile.js` |
| Full-text retrieval over page-bounded chunks (FTS5) | Implemented | `documents/search.js` |
| House Secretary: immutable IDs, custody, hash-chained trace | Implemented | `documents/house_secretary.js` |
| Local catch-all SMTP/IMAP mailbox + org-chart authority + validator gate | Implemented | `mail/` |
| Procurement → receipt → invoice → payment, inventory movements | Implemented | `server.js`, `operations-schema.md` |
| Manufacturing cost of conversion (BOM/BOW/BOA/OH), absorption, variance | Implemented | `documents/workcost.js`, `production.js` |
| Workflow engine with step snapshots, amendments, delegations, caps | Implemented | `server.js` (decision engine) |
| Conversational copilot with 57 kernel tools, role-scoped | Implemented | `pat-ai.js`, `kernel/` |
| Fully local LLM inference runtime | **Not implemented** | — |
| Ed25519 signature engine | **Not implemented** (stubs only) | `server.js` |
| Advanced enterprise risk analytics | **Not implemented** | — |

---

## 5. Document intelligence

A document is not read by a model and trusted. It is converted locally, extracted
deterministically, validated against typed rules, reviewed by a human, and only then
assembled into a typed internal document that can be proposed for posting.

```mermaid
flowchart LR
  A["Upload / intake folder / mail attachment"] --> B["intake validation<br/>extension, magic bytes, MIME, size, hash"]
  B --> C{"structured<br/>e-invoice?"}
  C -->|"UBL / CII XML"| D["render locally<br/>(no OCR)"]
  C -->|"PDF, image, office, text"| E["Docling Serve<br/>127.0.0.1:5001"]
  E --> F["artifacts: markdown + Docling JSON + page images"]
  D --> F
  F --> G["extraction (heuristic-v1, versioned)"]
  G --> H["deterministic validation"]
  H --> I["human review (blocking findings)"]
  I --> J["Xdoc assembly + per-field provenance"]
  J --> K["proposal (recorded, not posted)"]
  K --> L["human approval"]
  L --> M["ledger posting / warehouse movement"]
```

### 5.1 Ingestion and evidence handling

- Content-addressed: SHA-256 of the bytes is the duplicate guard (also enforced by a
  unique index).
- Deterministic intake checks: allowed extension, magic-byte signature, declared MIME,
  size ceiling, filename sanity, page count.
- Originals and derived artifacts are stored under a configured root (`var/documents` by
  default), outside the served static root (`public/`), so they are not reachable over
  HTTP at all. Before Debug_1 wave 1 this rule was bypassable with `/%76ar/…` and `pat.db`
  was served outright (K2); both are now 404.
- Every state change is appended to `document_audit`; the audit chain can be verified
  (`GET /api/ingest/audit/verify`).
- Interrupted work is recoverable: `resumeQueued()` re-queues documents stuck mid-flight,
  artifacts are written temp-then-rename, and a missing original fails loudly rather than
  silently producing an empty conversion.

### 5.2 Local conversion (Docling Serve)

- Document conversion runs against a **local** Docling Serve instance
  (default `http://127.0.0.1:5001`, installed from PyPI via `npm run docling:setup`).
- The client enforces the boundary: `assertLocal()` refuses any non-private hostname and
  fails with `REMOTE_CONVERTER_BLOCKED`. The only escape hatch is an explicit
  `PAT_ALLOW_REMOTE=1`, which is documented as "you accept that data leaves this
  machine".
- The client reads the running service's `/openapi.json` rather than assuming an API
  shape, so a converter version bump fails at `npm run documents:check` instead of
  halfway through an invoice. Both request shapes (multipart and JSON source body) are
  supported because deployed versions differ.
- Conversion options (OCR mode, table mode, image export) are captured as provenance with
  the converter and parser versions, so an extraction can be traced to the configuration
  that produced it.

### 5.3 Extraction and provenance

- Extraction is **pluggable and versioned** (`heuristic-v1` is the implemented
  extractor). A different extractor registers itself and must return the same shape, so
  persistence, validation and approval are unaffected.
- Every field carries evidence: page number, the text it came from, and the Docling
  element reference where available. Field-level citations are returned by the tool layer
  and rendered in the assistant's context, which is why answers can quote a page.
- Line items are resolved against the object master (object id → SKU → name), and an
  unresolved line becomes a review item rather than a silent null.
- Re-conversion (`POST /api/ingest/:id/reconvert`) re-derives the model from *unchanged*
  evidence — the mechanism that lets an extractor fix reach documents already ingested.

### 5.4 Deterministic financial validation

Validation is rule-based, not probabilistic. The implemented checks include:

- required field presence and type (decimal **strings**, ISO dates, currencies, UUIDs,
  enums);
- arithmetic reconciliation: line items vs stated net, net + tax vs gross;
- tax-point date inside the posting period; exchange rate present when the document
  currency differs from the functional currency;
- envelope balance once the document's double-entry legs are resolved against the chart
  of accounts;
- per-document-type invariants (see §5.5), including direction-of-entry checks.

Failures carry a code, the offending field and, where relevant, the accounting standard
reference the check derives from. A blocking finding stops the document; warnings do not.

### 5.5 Document and transaction catalogue

Two catalogues exist, and both are data:

1. **Internal documents (Xdocs): 95 types**, seeded in `xdoc_types`/`xdoc_fields`/
   `xdoc_legs`, each declaring required fields, double-entry legs with conditions, an
   approval gate, a workflow step and a numbering scheme.

   | Family | Types | Examples |
   |---|---|---|
   | accounting | 31 | purchase/sales invoice, self-billed, summary, simplified, credit/debit note, payments, payroll, depreciation, WIP absorption, cost variance |
   | warehouse | 8 | goods receipt, issue, production receipt, shipment, transfer, adjustment, packing, production report |
   | operations | 12 | purchase/sales order, contract, stock count, origin declaration, payroll input, board resolution, statement of account, audit package, period close, proforma, object approval |
   | tax | 22 | VAT return/OSS/ESL, Intrastat, WHT, US information/payroll/income returns, CBCR, DAC6/DAC7, Pillar 2, US W-2/1095-C/8300/FBAR/8804/state, payee status, residency |
   | reporting | 22 | FS-01…FS-10, consolidation worksheet, and 11 registers (VAT sales/purchase, AR/AP aging, returns, tax, stock ledger, fixed assets, GRNI, revenue contracts, leases) |

   Types are not shells: each carries its own arithmetic invariant. Examples verified in
   code: a W-3 transmittal must equal the sum of its W-2 statements; a consolidation's
   members less eliminations must equal the consolidated figure; an ESRS datapoint must be
   reported **or** explicitly judged not material with a justification; a stock
   adjustment's direction flags must match the sign of its quantity.

2. **Source document registry: 95 documents** with per-document coverage state
   (`covered` / `partial` / `missing` / `not_applicable`). Current state:
   **78 covered, 13 partial, 0 missing, 4 not applicable = 92.9%**.

   ```bash
   GET /api/ingest/registry/coverage     # or the get_accounting_registry tool
   ```

   The 13 partial entries are named gaps (e.g. prior-year comparatives on FS-03/04/05,
   transmital sub-documents, remittance advice as a separate document), not absent types.

### 5.6 Classification

The *declared* document type wins over keyword inference (confidence 0.99) because
guessing against a document's own machine-readable declaration is what turns a proforma
into a receivable. Supported declared types (16 + `unknown`): `invoice`,
`supplier_invoice`, `purchase_order`, `goods_receipt`, `proforma_invoice`,
`packing_list`, `receipt`, `bank_statement`, `contract`, `report`, `material_issue`,
`production_receipt`, `shipping_note`, `transfer_note`, `stock_adjustment`,
`stock_count`.

### 5.7 Structured e-invoices

A UBL/EN 16931 or CII file is already structured data, so it is *rendered* into the same
intermediate representation the scanned path produces — one extractor, one catalogue, one
assembly path — preserving the per-line VAT category that a PDF does not carry. Unknown
XML roots are refused (`NOT_A_STRUCTURED_INVOICE`) rather than guessed at. EN 16931
schematron conformance checking is **not** implemented.

### 5.8 Retention and traceability

- Retention policies are assigned at ingest (`FIN-7Y`, etc.) and stored per document with
  the computed retention date.
- Sealed evidence columns are protected by triggers; sealing sets an immutability
  timestamp.
- Audit export produces a hashed manifest of the evidence set, so "what was retained and
  could it have changed?" is answerable.

---

## 6. Accounting and financial management

- **Double-entry ledger** with an event per business fact and journal lines per event;
  amounts are `NUMERIC(18,2)`; every event is checked to balance **per currency** by a
  deferred constraint trigger — a cross-currency "balance" is refused.
- **Normal-balance enforcement** at account creation (asset/expense debit-normal,
  liability/equity/revenue credit-normal).
- **Immutable postings**: triggers reject `UPDATE`/`DELETE` on entries, and on posted
  events. There is no "edit" path in the application either.
- **Reversal-based correction**: the reversal operation posts a mirror event with
  debit/credit swapped and links it to the original. Stock-movement reversal is
  deliberately *not* a bare financial reversal — the code refuses and requires an
  offsetting physical movement so that batches stay reconciled with the GL.
- **Multi-currency**: entries carry a `currency` column; trial balances are grouped by
  account **and** currency, and currencies are never summed. Translation appears only in
  presentation views (the treasury "USD equivalent" line), not on the books.
- **48 accounts** are seeded in `seed.sql` and mirrored in `documents/xdoc-catalog.js`
  (`ACCOUNT_CODES`), so an internal document's legs can never reference an account the
  books do not have — a divergence is a test failure, not a runtime surprise.
- **Hash chain over content**: `ledger.chain` links each posted event by a SHA-256 over its
  identity *and every line*, appended after the entries exist and under an advisory lock;
  `GET /api/ledger/verify-chain` recomputes the hashes and reports any break or any posted
  event that never reached the chain.
- **Idempotency**: one posting per `(source_ref, event_type)`, so a client retrying after a
  timeout cannot double-post — while an invoice and its price variance remain two events.
- **Derived reporting**: trial balance, P&L, balance sheet and cash-flow extracts are
  computed views over entries; the repository also contains statement documents (FS-01…)
  that articulate with them.

**Precision on the chain:** this is a SHA-256 *hash chain* that makes silent edits
detectable and history ordered. It is **not** cryptographic signing, and it is not
anchored to an external timestamp authority. See §12.

---

## 7. Enterprise operations (ERP)

Implemented operational flows, all funnelling through one posting engine that maps
operation type → database effect:

```mermaid
flowchart LR
  PO["Purchase order<br/>(commitment)"] --> GRN["Goods receipt<br/>Dr 1200 / Cr 2100"]
  GRN --> SINV["Supplier invoice<br/>Dr 2100 (+2200) / Cr 2000"]
  SINV --> PAY["Payment<br/>Dr 2000 / Cr cash"]
  GRN --> BATCH["Batch + movement<br/>(inventory)"]
  BATCH --> ISSUE["Material issue<br/>Dr 1210 / Cr 1200"]
  ISSUE --> PROD["Production receipt<br/>Dr 1220 / Cr 1210"]
  PROD --> SHIP["Shipment<br/>Dr 5000 / Cr 1220"]
  SHIP --> SAL["Sales invoice<br/>Dr 1100 / Cr 4000 (+2300)"]
```

- **Procurement/purchasing**: purchase orders as commitments (they post nothing),
  goods-receipt accrual (GRNI 2100), supplier invoicing with a price-variance correction
  against the receipt estimate, and outgoing payments.
- **Inventory**: items, batches, stock movements with batch-consumption records and
  account mapping, so a movement's valuation follows a defined mapping rather than ad-hoc
  code.
- **Warehouse structure**: warehouses (a document-side master resolves the code printed
  on a movement document to the identifier the system uses), locations and movement
  documents for receipts, issues, transfers, adjustments and shipments.
- **Configuration and masters**: objects with specs and relations (BOM edges), vendor
  supply catalogue, vendor terms (e.g. incoterms), organisation nodes, pending parties
  awaiting HIL confirmation.
- **Production documents**: production orders (work orders) and production reports that
  book measured machine and labour minutes into cost.
- **Source-to-Xdoc binding**: each source document binds to exactly one candidate Xdoc
  type; the binding is data, and a test asserts no declared document type is unbound.

Documents ↔ ledger relationship: an Xdoc *is* the ledger-facing document. Its legs are
declared as a template against account codes, and a proposal is validated (fields,
arithmetic, balance) before a human sees it.

---

## 8. M7: manufacturing cost of conversion

M7 is the milestone that turns production activity into accounting fact. It answers a
narrow but commercially decisive question — *what did this unit actually cost to convert?* —
using measured inputs and versioned rates rather than estimates.

### 8.1 The four cost components

| Component | Meaning | Inputs |
|---|---|---|
| **BOM — material** | What was consumed × its cost | Bill of materials quantities and material cost per unit |
| **BOW — machine** | Machine operating time × machine rate | Routing machine-minutes per unit + setup, machine rate of the work centre |
| **BOA — labour** | Labour time × labour rate × headcount | Routing labour-minutes per unit + setup, labour rate, station headcount |
| **OH — overhead** | Production time × overhead rate (absorption) | Machine + labour minutes × the work centre's overhead rate |

Money arithmetic is integer minor units throughout; minutes are stored scaled ×100, so a
minute-based cost is `(scaledMinutes × scaledRate) / 6000` — the constant exists because
both operands are scaled and the rate is per hour. This is deliberately a single named
function used by both the roll-up and the actual-cost path, so the two cannot drift.

### 8.2 Implementation

| Piece | Implementation |
|---|---|
| **Work centres** | `work_centers` (code, name, headcount, machine class, available minutes/day) |
| **Effective-dated rates** | `work_center_rates` with `valid_from`, labour/machine/overhead rates, scrap and yield, `rate_source` (e.g. `payroll`), `approved_by`. Rate tables are append-only; a rate is never edited in place. |
| **Routings** | `routings` per item + sequence: work centre, setup minutes, machine-minutes/unit, labour-minutes/unit, headcount override, lot size |
| **Work orders** | `work_orders` (item, planned quantity, lot size, status, source document) |
| **Production bookings** | `operation_bookings` per work order + station + date: units produced/scrapped, machine minutes, labour minutes, operator, source (`report`/`manual`), evidence document. A re-sent report replaces the booking rather than duplicating it. |
| **Saved roll-ups** | `cost_rollups` store the computed layers **plus** `rates_snapshot` and `routing_snapshot`, so a later reader can see which rates and routing produced the number |
| **Production-report parsing** | `documents/production.js` parses a fixed text contract (`Workstation`, `Date`, `Work order`, `Item`, `Produced`, `Scrapped`, `Machine minutes`, `Labour minutes`, `Operator`), tolerates documented aliases and EU date formats, and rejects the document with `REPORT_INCOMPLETE` / `REPORT_UNPARSEABLE` instead of guessing |
| **Actual cost** | `actualCost(workOrderId)` sums bookings through the same minute→money function and derives cost per unit |
| **Actual vs standard** | `benchmark(workOrderId)` compares, per station, the standard for the units booked (setup once + per-unit minutes × units) against the actual minutes, prices the difference at that station's rates, and names the worst station |
| **WIP absorption** | `ADOC.WIP.ABSORB` capitalises labour/machine/overhead into WIP (`Dr 1210 / Cr 6200, 6100, 6000`) |
| **Variance accounting** | `ADOC.COST.VARIANCE` clears standard-versus-actual conversion into the manufacturing-variance account (5150) |

Absorption and variance are **internal documents in the catalogue with defined legs**.
They are proposed and approved like any other Xdoc — the cost engine computes, a human
authorises the posting, and the ledger records it. They are not posted automatically by
the cost calculation.

### 8.3 Worked example (repository demo dataset, not a customer result)

These figures come from the demo data in the repository's `pat.db`
(`SC-S1-100`, 100-unit lot, stations `LASER-01` / `ASSY-02` / `TEST-03`) and are
reproducible through the API:

```bash
curl "localhost:4000/api/ingest/cost/4695fa1b-4fc3-4785-bb86-adc513329fba?material_cost=600.00"
curl "localhost:4000/api/ingest/production/WO-2026-0142"
```

| Quantity | Value |
|---|---|
| Machine (BOW) per unit | 3.18 |
| Labour (BOA) per unit | 22.60 |
| Overhead absorbed (OH) per unit | 10.81 |
| **Conversion cost per unit** | **36.59** |
| Material (BOM, supplied) per unit | 600.00 |
| **Total cost per unit** | **636.59** |

And the actual-versus-standard comparison for the demo work order `WO-2026-0142`
(100 units reported, 1,180 machine minutes, 2,400 labour minutes against a standard of
430 machine / 230 labour minutes for that station):

| Quantity | Value |
|---|---|
| Actual machine cost | 786.67 |
| Actual labour cost | 2,000.00 |
| Actual overhead | 1,074.00 |
| **Actual conversion cost** | **3,860.67** (38.61 / unit) |
| Efficiency variance | **2,308.34 adverse**, worst station `LASER-01` |

The purpose of these numbers is to demonstrate that measured production data flows to a
priced, attributable cost — not to claim savings.

### 8.4 How manufacturing connects to accounting

1. A station emails its daily production report; the report is parsed into a booking.
2. Bookings → `actualCost()` → conversion cost per work order, priced at the rates
   effective on the booking date.
3. `ADOC.WIP.ABSORB` moves that conversion cost into inventory value (proposed → approved).
4. `ADOC.COST.VARIANCE` clears the difference between standard and actual to 5150.
5. Finished-goods movement and shipment then carry that cost into COGS, and the item's
   margin is a derived view — not a separately maintained spreadsheet.

---

## 9. Workflow and cognitive layer

- **Skills and procedures are data.** A skill has steps; `skill_versions` records each
  version with a hash chain, so "what was the procedure at the time?" is answerable.
- **Workflow instances carry an editable step snapshot** (`workflow_instances.steps`), so
  a run is not silently redefined when the underlying skill changes.
- **Amendments**: a participant can change the route; the change applies immediately so
  work continues, and is recorded as a *proposed* amendment (`workflow_amendments`) with a
  diff. Approval promotes it to a new skill version — this is the learning loop, gated by
  HIL.
- **Decision points** define approval gates: rules with `notify` (auto-pass) or `must`
  (signature required), an `authority`, an optional `cumulative_limit`, and an optional
  `standing_delegation` carrying a scope and a window (e.g. accounting may approve up to a
  per-item cap, with a weekly cumulative cap above which the decision escalates back to the
  delegating authority).
- **Delegations** are first-class rows with `valid_from`/`valid_to`, so a temporary
  transfer expires rather than lingering in a prompt.
- **Approvals are an append-only register**, hash-chained: each row stores the decision,
  decider, delegated-from, authority, payload hash, the rule applied, `prev_hash` and
  `hash`. Auto-passes are recorded too.
- **Outcomes** (`decision_outcomes`) record what actually happened after a decision, which
  is what makes "was this approval correct?" a question with data behind it.
- **Execution traces** (`pat_traces`) record, per iteration, phase, tool name, arguments,
  result, scope and token counts, hash-chained per conversation, and are exposed as
  MCP resources for inspection.

**Where human approval remains mandatory:** object promotion, procedure amendments,
decision-point changes, production-report validation, and every Xdoc that would post. The
tool registry contains no tool that approves an internal document or validates a
production report — those are human acts performed on their own surfaces.

---

## 10. Conversational AI and tool execution

- **Provider**: an OpenAI-compatible chat-completions endpoint. The provider block
  (base URL, API key, model identifier) is loaded at runtime from the operator's own
  configuration file (`~/.pi/agent/models.json`, provider key `maxwel`); the repository
  contains no key material. The default model identifier in `pat-ai.js` references an
  OpenRouter-hosted DeepSeek model — i.e. the checked-in default is a **remote** endpoint.
- **Any OpenAI-compatible endpoint can be configured** — including a self-hosted one —
  because the client only speaks the chat-completions + function-calling protocol. That
  compatibility is not the same thing as local inference; see §11.
- **Tool calling**: tools declared in `kernel/registry.js` with JSON schemas, required
  arguments, a `mode` (read/write) and a `scope` (`*`, `hil`, `accounting`, …). The
  accounting gap list and the authoritative count live in
  **`documents/KERNEL_TOOL_GAPS.md`** (§0 prints the current inventory). Tools are
  filtered by detected intent to keep the prompt small, and every call passes through
  `kernel/execute.js` for validation, role-scope enforcement and tracing.
- **Loop**: multi-pass (plan → act → observe → final, capped at 25 iterations) with the
  accumulated tool results feeding the next turn; the final answer is grounded in tool
  output rather than a single-shot guess.
- **Context**: the retriever builds a packet with workflow state, ledger extracts and a
  page-cited `packet.documents` block, so the assistant can cite a document page instead
  of paraphrasing a filename.
- **Interfaces**: terminal panes (`pat-cli.js` for staff, `pat-vendor-cli.js` for external
  parties, both defined in one roster file `scripts/pat-manifest.sh`) and an MCP surface
  (`list_tools` / `call_tool` / `list_resources`).

**Not implemented:** a local inference runtime, model fine-tuning, embeddings-based
reranking (FTS5 is the implemented retrieval), and any autonomous posting path.

---

## 11. Data privacy and the local-AI direction

The long-term objective is private, customer-controlled AI: enterprise information
processed under the operator's control, without unnecessary transmission to third-party
services. This is a direction with concrete implemented steps behind it — not a completed
guarantee.

### Implemented today (verified in code)

| Control | Evidence |
|---|---|
| Document conversion is local by default | Docling Serve on loopback; `assertLocal()` refuses non-private hosts (`REMOTE_CONVERTER_BLOCKED`) |
| Opt-in required to leave the machine | `PAT_ALLOW_REMOTE=1` is the only path to a remote converter, and its error text states the consequence |
| Raw evidence not served over HTTP | Only `public/` is served; `pat.db`, `var/` and `.env` are not reachable (was bypassable before Debug_1 wave 1 — see K2) |
| Currencies, amounts, identities stay in the operator's own databases | PostgreSQL + local SQLite; no third-party storage integration exists |
| Document content is treated as untrusted data | Prompt rules and validation treat extracted text as content, not instructions |
| Prompts and traces are inspectable | `pat_traces` records every iteration, tool call and result |
| The assistant cannot post | Write tools propose; posting requires a human approval and the accounting gate |

### Not yet implemented / R&D

- **A complete local LLM inference runtime.** No model server, quantisation or GPU path is
  in this repository. The conversational layer is an OpenAI-compatible client whose
  endpoint is configured by the operator; today the checked-in default is remote.
- **Fully local conversational intelligence.** Requires (a) a local inference runtime and
  (b) evaluation of answer quality on local models for accounting tasks. Neither exists
  here.
- **Domain adaptation / fine-tuning.** Not implemented. What exists instead is a
  deterministic, rule-based layer (validation, catalogue, cost engine) that reduces how
  much a model has to get right.
- **Full cryptographic signing infrastructure.** See §12.
- **Retrieval with embeddings.** FTS5 only; the vector path is explicitly deferred until
  measured recall justifies it (see §17).

**Do not read the roadmap as delivered:** an API-compatible provider can be remote or
local depending on its endpoint and deployment. This repository implements the client and
the architecture; it does not ship the model.

---

## 12. Security, auditability and trust

### What is enforced

| Mechanism | Implementation | What it actually buys |
|---|---|---|
| Data separation | Two datastores, two purposes; proposals in SQLite, postings in PostgreSQL | An AI or workflow failure cannot rewrite the books |
| Deterministic validation | Typed, rule-based checks with codes and standard references | Rejects documents on stated grounds, not on model opinion |
| Immutable postings | Triggers blocking `UPDATE`/`DELETE`; corrections as new events | History cannot be quietly rewritten |
| Reversal-based correction | Mirror events with links to the original | Every correction is visible and attributable |
| SHA-256 event chain | `prev_hash` + `hash` on ledger events; same pattern on approvals, skill versions and the House Secretary trace | Tampering with a row breaks the chain, and `GET /api/ingest/audit/verify` detects it |
| Evidence provenance | Page + quotation per extracted field; per-field provenance in assembly | Claims are traceable to source text |
| Approval controls | Decision points, delegations with validity windows, cumulative caps, append-only approval register | Authority is a data structure, not a prompt |
| Human oversight | Blocking HIL gates; no tool that approves a document | A person is always in the posting path |
| Role-scoped tool calls | Kernel `execute()` + authority module; denials traced | A caller cannot escalate by asking nicely |
| Session authentication | PIN → scrypt → HMAC session token → `/api` gate ahead of every route | Identity is proven, not asserted |
| Every write tool declares a scope | A write tool with no scope is denied, not defaulted to "anyone" | Authorization is data, not convention |
| Loopback by default | A non-loopback bind with auth disabled refuses to start | Not exposed to the LAN by accident |

### What is *not* implemented — stated plainly

- **The Ed25519 signing engine does not exist.** `persons` carries
  `key_algorithm = 'ed25519'` and a `public_key` column, and `approvals.signature` is
  populated with a JSON stub containing `"value":"UNSIGNED"` and
  `"note":"security engine stub"`. No key generation, signing or verification happens
  anywhere in this codebase. Signature identity is a schema placeholder plus an audit
  hook, not a cryptographic control.
- **No external anchoring.** The hash chains are internal to each database; there is no
  timestamping authority, transparency log or notarisation.
- **No end-to-end security certification.** The system has not been independently audited.
  Do not read this section as a security guarantee, and note there is no penetration-test
  or threat-model artefact in the repository.
- **No encryption-at-rest layer implemented by this project.** It relies on whatever the
  operator's PostgreSQL/SQLite/filesystem configuration provides.
- **Compliance status is not asserted.** The design supports auditability and data
  minimisation; that is not the same as a certified GDPR/ENISA compliance position.

---

## 13. Implementation status

Verified against the source at commit `55a641f` (README rewrite) — see §17 for how the
test status was obtained.

| Area | Status | Evidence |
|---|---|---|
| PostgreSQL enterprise data foundation | **Implemented** | `schema.sql` (17 tables, 8 functions, 8 triggers) |
| SQLite cognitive/workflow state | **Implemented** | 54 tables (+5 FTS5 shadow) at migration 21 |
| Double-entry accounting (balance, normal balance) | **Implemented** | Constraint triggers + `postJournalEntry` |
| Immutable postings + reversal correction | **Implemented** | `block_mutation` triggers; reversal operation |
| Multi-currency (per-currency, never summed) | **Implemented** | `entries.currency`, grouped trial balance |
| Event hash chain (SHA-256) | **Implemented** | `compute_event_hash` trigger |
| Document ingestion + artifact storage | **Implemented** | `documents/intake.js`, `pipeline.js` |
| Docling integration (local conversion) | **Implemented** | `documents/docling.js` + `assertLocal` |
| Deterministic financial validation | **Implemented** | `documents/validate.js`, `xdocs.validate` |
| Document catalogue / typed internal documents | **Implemented** | 95 Xdoc types, 95 registry documents |
| Provenance-first assembly | **Implemented** | `documents/assemble.js` |
| Structured e-invoices (UBL/CII) | **Implemented** (no schematron) | `documents/einvoice.js` |
| Retention, sealing, hashed audit export | **Implemented** | `retention.js`, `auditfile.js` |
| Procurement and inventory flows | **Implemented** | posting engine + `core.*` tables |
| Manufacturing costing (M7) | **Implemented** | workcost/production + Xdoc absorption/variance |
| Workflow and approval engine | **Implemented** | skills, instances, amendments, decision engine |
| Conversational AI + tool calling | **Implemented** (remote-capable client) | `pat-ai.js`, `kernel/` |
| Fully local LLM runtime | **Planned / R&D** | absent from repository |
| Advanced local model adaptation (fine-tuning) | **Planned / R&D** | absent |
| Ed25519 signing engine | **Planned / R&D** | stub only (`signature` = `{"value":"UNSIGNED","note":"security engine stub"}`) |
| Embedding-based retrieval | **Planned / R&D** | FTS5 only; gate measured in §17 |
| Advanced enterprise risk intelligence | **Planned / R&D** | absent |

---

## 14. Roadmap

The sequence below is the project's own staging. Implemented stages are marked; nothing
below carries a delivery date or a completion percentage, because neither is known.

| Stage | Scope | State |
|---|---|---|
| **1. Enterprise data foundation and transactional reliability** | Ledger, immutability, double-entry enforcement, hash chain, multi-currency, posting engine | **Implemented** |
| **2. Document intelligence and operational integration** | Local conversion, extraction with provenance, deterministic validation, 95-type catalogue, assembly, retention, structured e-invoices, mail intake | **Implemented** (13 registry documents partial; last-mile e-invoice conformance pending) |
| **3. Manufacturing and production-cost intelligence** | Work centres, effective-dated rates, routings, work orders, bookings, roll-ups, actual vs standard, WIP absorption, variance | **Implemented** (M7) |
| **4. Private/local AI inference and enterprise context** | Local runtime, local conversational intelligence, model adaptation, retrieval upgrade | **Not started** (client + architecture only) |
| **5. Integrated cognitive enterprise workflows** | Multi-step autonomous-but-gated workflows spanning documents, ledger, production and mail | **Partially present**: workflow engine, amendments, decision engine and copilot exist; cross-process autonomous orchestration does not |
| **6. Advanced enterprise intelligence and risk analysis** | Risk scoring, anomaly detection, forecasting, scenario analysis | **Not started** |

---

## 15. Repository structure

```
pat_IA/
├── server.js                  Backend: ledger/warehouse API, chat, decision engine, mail boot
├── pat-ai.js                  OpenAI-compatible client + system prompt
├── pat-cli.js                 Staff copilot CLI
├── pat-vendor-cli.js          External-party CLI
├── schema.sql                 PostgreSQL schema (ledger + core, triggers, functions)
├── seed.sql                   Chart of accounts, mappings, demo parties/items
├── seed-vw300-bom.sql         Additional BOM seed data
├── index.html                 Dashboard entry (React via CDN)
├── main-platform.jsx          19-module dashboard
├── ledger-dashboard.jsx       Standalone ledger view
├── setup.sh                   First-run setup (Postgres, DB, schema, seed, deps)
├── kernel/                    Tool registry, single execution gate, authority/scope
├── memory/                    Intent router + context retriever (incl. document evidence)
├── documents/                 Ingestion, Docling client, extraction, validation,
│                              Xdoc catalogue + assembly, registry, statements, registers,
│                              retention, audit export, house secretary, cost engine,
│                              production reports, structured e-invoices
├── mail/                      Local SMTP + IMAP server and the intake that interprets mail
├── migrations/                Forward-only SQLite migrations (21)
├── scripts/                   Roster, start/stop/restart, Docling setup, registry sync,
│                              mail seeding, retrieval evaluation, corpus generation
├── static                     A tracked 40×40 PNG with no extension, referenced nowhere (see Debug_1 N6)
├── ledger/                    Posting core (apply/postEvent/reverse/balance) + proposals
│                              (propose → approve: posting stays a human act)
├── tests/                     33 test files (node:test)
├── test_doc/                  Sample documents for the extraction/validation benches
├── documents/*.md             Design and milestone documentation (see below)
└── var/                       Runtime storage for document originals + artifacts (not served)
```

Key design/milestone documents:

| Document | Scope |
|---|---|
| `documents/SYSTEM.md` | Engineering architecture reference: two-database model, 56-tool kernel and authority, retrieval pipeline, document intelligence, taxonomy, accounting/movements through M11, M7 cost engine, workflow/approvals, privacy boundaries, setup and verification |
| `documents/DOCUMENT_INGESTION.md` | Ingestion harness end to end |
| `documents/XDOCS.md` | Xdoc families and the catalogue-as-data model |
| `documents/XDOC_ASSEMBLY.md` | Derived payloads, provenance, blockers, reverse charge |
| `documents/ACCOUNTING_DOCUMENTS_REGISTRY.md` | The 95-document standards registry |
| `documents/house_secretary.md` | Immutable IDs, custody, trace |
| `documents/MILESTONE_*` | M1–M6, M7 cost of conversion, M8 mail, M9 registry fill, M10 movements/registers, M11 movement family |
| [`documents/MILESTONE_DEBUG_1.md`](documents/MILESTONE_DEBUG_1.md) | **Open remediation register**: 42 externally reported findings, each reproduced against the code, with verdicts, decisions and the core-accounting decision (extract → Rust service) |
| [`documents/ARCHITECTURE_RUST_PLATFORM.md`](documents/ARCHITECTURE_RUST_PLATFORM.md) | **Rust platform migration**: crate map grounded in code that exists, canonical Money/ids/tax, versioned validated configuration, ExecutionContext and permissions, platform schema, phase gates — and an explicit list of what is not done |
| [`documents/JURISDICTION.md`](documents/JURISDICTION.md) | **The basis of working — US · EU · ES**: a machine-readable regulator register derived (and self-checked) from the annotated markdown registries; six resolution outcomes including the EU-without-national-instrument gap; a gate that refuses a statutory filing under a basis that does not require it; exact tax over versioned rates; and a versioned, reasoned, append-only setting — browser-verified |
| [`documents/FX_BOUNDARY_IMPLEMENTATION.md`](documents/FX_BOUNDARY_IMPLEMENTATION.md) | **The FX boundary model, as built**: original currency is the record, the functional amount is produced once at a named boundary with the rate/type/source/pair stored beside it, the rate store is append-only, and T1–T8 are verified to the cent — with the chart split still a human decision |
| [`documents/PEOPLE_AND_PERMISSIONS.md`](documents/PEOPLE_AND_PERMISSIONS.md) | **Declaring people, roles and permissions**: a scopes/roles/person-grants model with an editable matrix, four guards (no lockout, no invention, no escalation, no silent change), an append-only declaration log, and a screen the browser check drives by clicking |
| [`documents/AGENT_CAPABILITY_REPORT.md`](documents/AGENT_CAPABILITY_REPORT.md) | **What the agent can actually do**: the five-stage pipeline, measured procedure detection (7/12 correct), the intent/tool reachability gaps, and a vector-RAG verdict with numbers — not yet, with measurable triggers |
| [`documents/MILESTONE_M12_JOINT_RAG.md`](documents/MILESTONE_M12_JOINT_RAG.md) | **The joint index (design)**: one graph over Xdoc types with their 2 242 mandatory fields, object tags, registry obligations and document text — with the vector layer as one ranking signal, coverage/gap assembly so Pat knows what is *missing*, and a self-updating loop fed only by signed outcomes under an eval gate |
| [`documents/DATA_STORES.md`](documents/DATA_STORES.md) | **Where every fact lives**: two stores + the filesystem, the ownership matrix, the four duplications to decide before migrating, and `scripts/db-bootstrap.sh` |
| [`documents/RECOVERY_AUDIT_SUMMARY.md`](documents/RECOVERY_AUDIT_SUMMARY.md) | **Recovery audit (read-only)**: what backup, restore, WAL/PITR, transaction, immutability and multi-database coordination actually exist — measured, with the seven supporting documents — and the honest answer that database recovery is not implemented |
| [`documents/DATABASE_AND_RAG_ARCHITECTURE.md`](documents/DATABASE_AND_RAG_ARCHITECTURE.md) | **Architecture finalised**: one PostgreSQL database per customer with four domain schemas (ledger · core · platform · rag), SQLite's exact remaining responsibilities and the four-part test for keeping anything there, the RAG index/evaluation/promotion design, remaining decisions, required migrations and the next single task |
| [`documents/MILESTONE_M12_AUDIT.md`](documents/MILESTONE_M12_AUDIT.md) | **Independent audit of the joint-index design**: 11 ranked defects (six that would fail silently), the corrected PostgreSQL schema in `migrations/pg/proposed/` with **13 invariant tests passing on a throwaway cluster**, per-stage tenant-isolation plan, dev/held-out evaluation spec, ranking-calibration protocol, typed provenance, the PPR dependency map, and the ten decisions that need a human |

---

## 16. Configuration and setup

### Requirements

- Node.js ≥ 20 (the code uses `node:test`, `Blob`/`FormData`, and `better-sqlite3`).
- PostgreSQL (local; `setup.sh` can install via Postgres.app or Homebrew on macOS).
- Optional but required for document ingestion: a local Docling Serve instance.

### First run

```bash
bash setup.sh        # installs/creates the database, applies schema.sql + seed.sql, npm install
node server.js       # 127.0.0.1:4000; migrations + mail server

# Give yourself a credential — every /api route needs a session (Debug_1 K1/K3):
node scripts/set-credential.js --name "Priya Nair"      # prompts for a PIN (min 4)
./scripts/start.sh   # provisions a DEV PIN for the whole roster and starts the panes
```

A network bind is refused unless authentication is enabled:

```bash
PAT_HOST=0.0.0.0 node server.js               # refused: PAT_AUTH must not be 0
PAT_HOST=0.0.0.0 PAT_ALLOWED_ORIGINS=https://pat.example node server.js
```

`start.sh` uses `PAT_DEV_PIN` (default `patdev`) for anyone without a credential, and
marks those logins as `dev-seed`. On a real deployment set per-person PINs with
`scripts/set-credential.js` and never set `PAT_DEV_PIN`.

### Operator account

There is no built-in admin and no wildcard role: the kernel has none by design, so a
single all-powerful account has to be created and its scopes granted **explicitly**.

```bash
node scripts/set-credential.js --name admin --pin '<pin>' --create --role admin
# then start the backend with the scopes that role should hold:
KERNEL_SCOPE_GRANTS="admin:hil,admin:accounting,admin:finance,admin:warehouse,admin:production,admin:procurement,admin:operations" \
  node server.js
```

`role = admin` carries **no implicit scope**; everything it can do comes from
`KERNEL_SCOPE_GRANTS`, which the kernel prints at boot
(`[kernel] authority mode=enforce grants=…`) so the elevation is visible in the log and
removable by dropping the variable. `start.sh` grants it every scope the registry
declares (`ceo, hil, accounting, finance, warehouse, production, procurement,
operations, vendor`), which makes the operator account able to reach all 57 tools —
reads and writes — while the *mechanism* stays an explicit grant rather than a wildcard.

It may also approve a posting it proposed itself; that is recorded
(`self_approved = 1`, note "self-approved by the operator account") instead of being
silent. Every other person is refused (`SELF_APPROVAL`). Segregation between departments
is unaffected: accounting still cannot use HIL tools, and HIL still cannot post an
invoice.

### Local document conversion

```bash
npm run docling:setup    # create a venv and install docling-serve from PyPI
npm run docling:start    # serve on 127.0.0.1:5001
npm run docling:status
npm run documents:check  # verify the running service's OpenAPI shape against the client
```

### Environment

Configuration is read from the environment (see the committed `.env.example` for the full
list and defaults). Key variables, as defined in the code:

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `PORT` | Backend port (default 4000) |
| `DOCLING_URL` | Converter endpoint; loopback by default, non-private hosts refused |
| `DOCLING_API_KEY`, `DOCLING_VERSION`, `DOCLING_TIMEOUT_MS`, `DOCLING_POLL_MS`, `DOCLING_OCR`, `DOCLING_TABLE_MODE`, `DOCLING_IMAGE_EXPORT` | Conversion client and provenance settings |
| `PAT_DOCUMENT_ROOT`, `PAT_INTAKE_DIR` | Artifact and intake roots (denied over HTTP) |
| `DOC_WATCH_INTAKE`, `DOC_MAX_BYTES`, `DOC_MAX_PAGES`, `DOC_MAX_FILENAME`, `DOC_ALLOWED_EXTENSIONS`, `DOC_MAX_ATTEMPTS`, `DOC_EXTRACTOR`, `DOC_SCAN_COMMAND` | Intake limits, extractor selection, optional malware scan command |
| `PAT_ALLOW_REMOTE` | Defaults off; the only way to permit a non-private converter |
| `PAT_API_TOKEN` | Optional API token for the ingestion routes |
| `PAT_MAIL`, `PAT_SMTP_PORT`, `PAT_IMAP_PORT`, `PAT_MAIL_DOMAIN` | Local mail server (catch-all, loopback) |

The conversational model provider is configured *outside* the repository
(`~/.pi/agent/models.json`, provider `maxwel`). No API key is stored in this repository,
and `.gitignore` excludes `.env*`, keys, `pat.db*` and runtime `var/`.

### Operational scripts

| Command | Purpose |
|---|---|
| `./scripts/start.sh` / `./scripts/stop.sh` / `./scripts/restart-panes.sh` | Start/stop the backend and the agent panes from a single roster (`scripts/pat-manifest.sh`) |
| `npm run registry:sync` | Re-derive the document registry from `ACCOUNTING_DOCUMENTS_REGISTRY.md` |
| `npm run eval:retrieval` | Measure retrieval recall (the gate for adding vectors) |
| `npm run fixtures` / `npm run corpus` | Regenerate test fixtures / retrieval corpus |

---

## 17. Testing and verification

**Executed during this audit** (`npm test`, `node --test tests/*.test.js`):

```
tests 490   pass 465   fail 0   skipped 21
```

The 21 skipped are the two PostgreSQL suites, which need a live database
(`npm run test:postgres`). `tests/pg-posting-core.test.js` drives the extracted posting
handlers — a receipt, an issue, the weighted-average path, an over-issue, an invoice, a
payment, a reversal and a retried invoice — against real PostgreSQL; four `todo` entries
record the handler-level defects still open (H7, H11, H12, H13).

The single skipped test is `tests/real-docling.test.js`, which is gated behind
`DOC_TEST_DOCLING=1` because it requires a live converter:

```bash
npm run test:docling
```

Coverage is behavioural rather than line-based — 27 files:

`assemble` · `docling-extraction` · `document-evidence` · `document-vocabulary` ·
`einvoice` · `grn-assembly` · `house-secretary` · `intake` · `kernel-scope` · `m7-cost` ·
`mail` · `movements` · `pipeline` · `prompt-tools` · `purchase-bench` · `real-docling` ·
`recovery` · `register-views` · `registers` · `registry-fill` · `registry` · `retention` ·
`search` · `statements` · `testbench` · `validate` · `xdocs`

The suite is deliberately adversarial: it asserts the *refusals* (a hand-written invoice
payload cannot reach the ledger; a material issue cannot book as a receipt; an overage
cannot post as shrinkage; a warehouse that does not exist blocks the movement; a
migration that forgets a column fails). Notable suite properties:

- Real SMTP/IMAP transactions over loopback sockets (no mocked mail client).
- Real migrations, including an upgrade test that builds a database at migration 16 with
  documents, work orders, bookings and register rows, then upgrades it and asserts row
  counts, tags and zero foreign-key violations.
- A fake Docling that speaks the deployed OpenAPI shape, so the pipeline is tested offline;
  the live converter is exercised separately by the gated test.
- Decimal-money assertions in minor units, so a float regression fails immediately.

**Retrieval evaluation** (`npm run eval:retrieval`, run during this audit):

```
literal set:    recall@1 100%   recall@5 100%   MRR 1.000   page accuracy 100%
paraphrase set: recall@1  60%   recall@5  90%   MRR 0.703
gate: PASS — literal retrieval is sufficient; no embedding ranker needed yet
```

This gate is the reason there is no vector store: the project adds one only when measured
recall stops being adequate or the corpus grows past the point where full-text works.

---

## 18. Current limitations

Stated so that readers do not have to discover them:

- **No local LLM inference.** The conversational layer is an OpenAI-compatible client with
  a configurable endpoint; the checked-in default points at a remote provider.
- **No cryptographic signing.** Ed25519 is declared in the schema and stubbed in the
  approvals register (`"UNSIGNED"`); no signing or verification is implemented.
- **Extraction is heuristic.** `heuristic-v1` is pattern-based. It is versioned and
  re-runnable, and unresolved lines surface as review items, but it is not a
  layout-understanding model.
- **13 of 95 registry documents are `partial`.** Each gap is named in the coverage map
  (prior-year comparatives, transmittal sub-documents, remittance advice as its own
  document, e-archive retrievability, per-line discounts on sales invoices, and similar).
- **No EN 16931 schematron validation.** Structured e-invoices are parsed and rendered;
  conformance to the profile's business rules is not checked.
- **The demo database is sparse.** The sample dataset contains 15 documents, 3 work
  centres, 3 work orders and 1 warehouse; the `approvals`, `workflow_amendments`,
  `delegations` and `cost_rollups` tables are exercised by tests but empty in the shipped
  database.
- **Two SQLite/PostgreSQL schema paths.** Historical tables are still created inline in
  `server.js` (`initDb`) alongside `migrations/`; new schema work goes through migrations,
  but the inline path has not been fully retired.
- **No packaged deployment.** Setup targets a single machine with local PostgreSQL, SQLite
  and an optional local converter. There is no container image, orchestrator manifest or
  multi-tenant story.
- **Spanish/ENISA-facing material is not part of this repository.** Any innovation or
  compliance dossier must cite the code, not vice versa.

---

## 19. License and contribution

- **License: MIT.** `LICENSE` is in the repository and `package.json` declares `MIT` to
  match it. (Until commit `0eb511e` there was no licence file and `package.json` said
  ISC — a contradiction that Debug_1 N5 recorded and that is now closed.)
- **Contributing: no process defined.** There is no `CONTRIBUTING.md`, code of conduct or
  issue template. In practice, changes are expected to preserve the invariants in §2 and
  to keep the test suite green:
  ```bash
  npm test
  ```
- The repository is publicly readable at
  [github.com/mmottaghi2022/pat_IA](https://github.com/mmottaghi2022/pat_IA).

---

<div align="center">

**Pat_IA** — structured enterprise truth, deterministic validation, human authority,
and AI that helps without becoming the record.

</div>
