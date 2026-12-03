# Pat_IA — System Architecture Reference

> Engineering reference for the running system. Product overview: [`../README.md`](../README.md).
> **Milestone: M11** (movement family + register views) · SQLite migration **18**.
> Every count and interface in this document was verified against the repository and the
> running `pat.db`, not carried forward from earlier revisions.

---

## Contents

1. [Scope and how this document is maintained](#1-scope-and-how-this-document-is-maintained)
2. [Two-database architecture](#2-two-database-architecture)
3. [Kernel: 57 tools, execution gate, authority](#3-kernel-57-tools-execution-gate-authority)
4. [Conversational AI and the intent/retrieval pipeline](#4-conversational-ai-and-the-intentretrieval-pipeline)
5. [Document intelligence](#5-document-intelligence)
6. [Document taxonomy: source documents, Xdocs, Adocs, Wrdocs, postings](#6-document-taxonomy-source-documents-xdocs-adocs-wrdocs-postings)
7. [Accounting and inventory movements through M11](#7-accounting-and-inventory-movements-through-m11)
8. [M7 manufacturing cost engine](#8-m7-manufacturing-cost-engine)
9. [Workflow, decisions, delegations, approvals, traces](#9-workflow-decisions-delegations-approvals-traces)
10. [Mail intake and report authority (M8)](#10-mail-intake-and-report-authority-m8)
11. [Data privacy and security boundaries](#11-data-privacy-and-security-boundaries)
12. [Setup, operations and verification](#12-setup-operations-and-verification)
13. [Maturity boundaries](#13-maturity-boundaries)
14. [Subsystem documentation map](#14-subsystem-documentation-map)
15. [Repository layout](#15-repository-layout)

---

## 1. Scope and how this document is maintained

This is the *engineering* view: what the components are, how a request flows through them,
which invariants the database enforces, and where the maturity boundaries lie. The README is
the product overview; per-subsystem documents (listed in §14) go deeper on a single area.

The reference state is:

| Fact | Value |
|---|---|
| Milestone | **M11** — movement family, per-line assembly, register views |
| SQLite schema version | **21** (`PRAGMA user_version`) |
| Kernel tools | **57** |
| Internal document types (Xdocs) | **95** |
| Standards registry documents | **95** (78 covered, 13 partial, 0 missing, 4 n/a → **92.9 %**) |
| SQLite tables | **54** logical (+5 FTS5 shadow tables = 59 in `sqlite_master`) |
| PostgreSQL tables | **17** (8 functions, 8 triggers; requires the `pgcrypto` extension) |
| Chart-of-accounts codes | **48** |
| Declared source document types | **16** (+ `unknown`) |
| Test suite | **33 files, 490 tests** (465 pass, 0 fail, 21 gated) |

Maintenance rule: when a count or interface changes, it changes here in the same commit as
the code. This document carries no roadmap claims — §13 separates implemented from
in-progress from R&D.

---

## 2. Two-database architecture

Two stores with different jobs. PostgreSQL holds enterprise truth; SQLite holds everything
*about* work — what was proposed, what a human approved, what a document said, and what the
model did.

```mermaid
flowchart TB
  subgraph COG["Cognitive and workflow layer — SQLite pat.db"]
    direction TB
    C1["skills + skill_versions"]
    C2["workflow_instances (step snapshot) + amendments"]
    C3["decision_points, delegations, approvals, outcomes"]
    C4["documents + artifacts + extractions + validations + reviews"]
    C5["xdoc_types / xdoc_fields / xdoc_legs (95 types)"]
    C6["registry_documents (95) + period_locks"]
    C7["work_centers, rates, routings, work_orders, bookings, cost_rollups"]
    C8["hs_* (house secretary), mail_*, warehouses"]
    C9["messages, conversations, followups, pat_traces"]
  end

  subgraph ENT["Enterprise data foundation — PostgreSQL"]
    direction TB
    E1["ledger.accounts"]
    E2["ledger.events + ledger.entries"]
    E3["core.items, batches, boms, stock_movements"]
    E4["core.parties, org_nodes, documents, followups, warehouses"]
  end

  GATE["Human approval gate"]
  COG -->|"proposal only"| GATE
  GATE -->|"approved posting"| ENT
  ENT -->|"reads for context and reconciliation"| COG
```

Why the split is load-bearing:

- **Proposals and transactions are different kinds of object.** A draft Xdoc, an assembled
  invoice payload and a workflow step belong where they can be shown, corrected and
  discarded. Only an approved posting reaches PostgreSQL.
- **The cognitive layer is disposable; the books are not.** Conversations, retrieval chunks
  and traces can be rebuilt. Ledger entries cannot be edited at all.
- **Failure isolation.** Ingestion and workflow state can be rebuilt (`resumeQueued()`)
  without touching accounting records.
- **Two auditable questions, two answers.** "What did the system propose?" is a SQLite
  query; "what was posted?" is a PostgreSQL query. Both are append-only.

### 2.1 PostgreSQL — enterprise data foundation

17 tables across two schemas:

| Schema | Tables | Role |
|---|---|---|
| `ledger` | `accounts`, `events`, `entries`, `chain`, `price_index_readings` | Chart of accounts, business events, journal lines, the hash chain |
| `core` | `warehouses`, `items`, `batches`, `boms`, `bom_lines`, `stock_movements`, `movement_batch_consumption`, `movement_account_mapping`, `parties`, `org_nodes`, `documents`, `followups` | Masters, BOM structure, inventory movements, parties |

`schema.sql` installs **`pgcrypto`** explicitly: `ledger.compute_event_hash()` calls
`digest()`. A database without it could not post a single event — that was Debug_1 K5.

Database-enforced invariants (4 functions, 5 triggers):

| Object | Effect |
|---|---|
| `ledger.check_normal_balance()` | Assets/expenses must be debit-normal; liabilities/equity/revenue credit-normal |
| `ledger.check_event_balance()` | Deferred constraint trigger: an event's debits must equal credits per currency, so multi-line entries can be assembled across statements within one transaction |
| `ledger.block_mutation()` on `ledger.entries` (all rows) | `UPDATE`/`DELETE` raises |
| same function on `ledger.events` when `status = 'posted'` | Posted events cannot be mutated |
| `ledger.compute_event_hash()` | Each event stores `prev_hash` and a SHA-256 `hash` over the previous hash plus its identity fields |

Inventory costing is an enum on the item (`core.costing_method`):
`fifo_lot`, `weighted_average`, `specific_identification` (default `weighted_average`).
Per-batch consumption is recorded in `movement_batch_consumption`; movement-to-account
behaviour is data in `movement_account_mapping`.

### 2.2 SQLite (`pat.db`) — cognitive and workflow layer

54 logical tables (59 in `sqlite_master`; the extra five are FTS5 shadow tables for the
document-chunk index). Grouped by concern:

| Concern | Tables |
|---|---|
| Procedures | `skills`, `skill_versions` (hash-chained versions) |
| Workflow | `workflow_instances` (editable `steps` snapshot), `workflow_amendments` |
| Decisions | `decision_points`, `delegations`, `approvals` (hash-chained), `decision_outcomes` |
| People and masters | `persons`, `pending_parties`, `vendor_terms`, `vendor_supplies`, `objects`, `object_specs`, `object_relations`, `warehouses` |
| Interaction | `messages`, `conversations`, `followups`, `pat_traces` |
| Documents | `documents`, `document_artifacts`, `document_extractions`, `document_validations`, `document_reviews`, `document_actions`, `document_audit`, `document_chunks` (+FTS5) |
| Catalogue and compliance | `xdoc_types`, `xdoc_fields`, `xdoc_legs`, `registry_documents`, `retention_policies`, `period_locks` |
| Manufacturing | `work_centers`, `work_center_rates`, `routings`, `work_orders`, `operation_bookings`, `cost_rollups`, `work_center_authority` |
| Front office | `hs_places`, `hs_sequences`, `hs_register`, `hs_trace`, `hs_deliveries`, `hs_workflow_kinds` |
| Mail | `mail_messages`, `mail_attachments`, `mail_reports`, `mail_intake_log` |

### 2.3 Migration discipline

Forward-only, `PRAGMA user_version`, one transaction per migration
(`migrations/index.js`). Current set (17):

`001` documents · `002` FTS5 search · `003` Xdocs · `004` taxdocs · `005` registry ·
`006` reporting · `007` retention · `008` source types · `009` purchase types ·
`010` house secretary · `011` HS place FK · `012` work centres · `013` mail ·
`014` mail intake log · `015` warehouses · `016` document actions ·
`017` `doc_type` constraint · `018` sessions, credentials, auth events · `019` ledger proposals · `020` proposal self-approval · `021` legal hold.

Two lessons are encoded in the tooling:

- **A migration may be JavaScript.** `017_document_doc_type.js` had to rebuild `documents`
  and discover, at run time, every table with a foreign key to it, every current column,
  and the stored index/trigger SQL. Three hand-written copies of that rebuild had each
  dropped something (a column added by a later migration), so discovery replaced copying.
  The runner executes `.js` migrations exporting `apply(pat)` inside the same transaction.
- **The document-type vocabulary lives in one place.** `documents/extract.js` (`DOC_TYPES`)
  is the list; the `doc_type` column now carries a format guard rather than an enum, because
  an enum is a second copy that drifts. A test asserts the two cannot diverge again.

---

## 3. Kernel: 57 tools, execution gate, authority

No component — model, CLI or HTTP handler — touches a database directly. Every action is a
`{tool, args}` call through one gate.

```mermaid
flowchart LR
  A["Model / CLI / MCP caller"] --> B["kernel/execute.js"]
  B --> C{"registry lookup<br/>+ enabled?"}
  C -->|no| X["refusal (traced)"]
  C -->|yes| D{"authority: role from persons<br/>+ scope check"}
  D -->|denied| X
  D -->|allowed| E{"schema validation<br/>(required args, types)"}
  E -->|invalid| X
  E -->|valid| F["implementation<br/>(documents/*, server.js handlers)"]
  F --> G["trace to pat_traces<br/>(tool, args, result, ms, scope)"]
```

### 3.1 Registry shape

`kernel/registry.js` declares each tool with: `name`, `description`, `mode` (`read`/`write`),
`scope` (`*`, `hil`, `accounting`, …), `category`, `required` arguments and JSON-schema
`properties`. 57 tools:

| Category | Count |
|---|---|
| document | 22 |
| object | 8 |
| workflow | 7 |
| query | 7 |
| decision | 4 |
| secretary | 2 |
| ledger | 2 |
| party | 3 |
| task | 1 |
| communication | 1 |

### 3.2 Execution gate

`kernel/execute.js` performs, in order: registry lookup and `enabled` check; **authority
resolution and scope check** (before validation, so an unauthorised caller learns nothing
about the schema); argument validation against the declared schema; implementation dispatch;
trace emission. A refusal is traced with `blocked: true` — denials are evidence, not silence.
Tracing failures are swallowed so they can never alter a tool result.

### 3.3 Authentication: the session is the identity

Debug_1 wave 1 replaced "the caller names a person" with a session (`kernel/session.js`,
`kernel/auth.js`):

```mermaid
flowchart LR
  A["POST /api/session<br/>{name, pin}"] --> B["scrypt verify<br/>persons.credential_hash"]
  B -->|ok| C["session row + HMAC token<br/>12h, revocable"]
  B -->|fail| X["401 · logged, 5 tries → lockout"]
  C --> D["Authorization: Bearer …"]
  D --> E{"/api gate"}
  E -->|valid| F["req.actor = session person"]
  E -->|none/invalid| X
  F --> G["kernel: role from persons"]
  F --> H["body persona must match, else 403"]
```

- The gate is mounted **before the first route** (Express matches in registration
  order — a gate added later leaves everything above it open; that mistake was made
  and caught in this milestone).
- Static assets stay readable so the login page loads; the static root is `public/`, so
  `pat.db`, `var/` and `.env` are not files it can serve.
- State-changing requests must be JSON (uploads are the only exception, and only on
  `/api/ingest`), and a foreign `Origin` is refused — that closes the "a website makes
  the browser drive the local API" path.
- Credentials: `scripts/set-credential.js`; sessions are revoked when a credential
  changes; failed logins and refusals land in `auth_events`.

### 3.4 Authority and scope

`kernel/authority.js`:

- Role is resolved **server-side from `persons`**, using the name the *session* carries.
  A caller that sends `{name: "Ink", role: "accounting"}` is ignored, and a body whose
  persona differs from the session is refused (`IDENTITY_MISMATCH`).
- A **title is not a credential**: `title: "HIL"` no longer mints the `hil` role, and an
  unknown name is not "identified" (Debug_1 K3).
- A scope is a role name or a **list** of role names; a role must match one of them.
- **Every write tool declares a scope** (Debug_1 N8). A write tool with no scope is
  denied (`SCOPE_UNDECLARED`) rather than treated as "anyone".
- Reads are `scope '*'` and need only an authenticated caller.
- `mode 'write'` requires an identified actor, always.
- Unresolvable identity **fails closed** for scoped tools.
- `KERNEL_SCOPE_MODE=enforce` (default) blocks denied calls; `log` lets them run but records
  `would_block` in the trace, for observing real traffic before enforcement can break a flow.
- `KERNEL_SCOPE_GRANTS="ceo:hil,finance:accounting"` is the only elevation path — explicit
  and auditable. There is no implicit admin role and `system` is not a wildcard.
- An **operator account** therefore follows the same rule: `role = admin` carries no
  implicit scope, and the account's powers are exactly what `KERNEL_SCOPE_GRANTS` lists
  for that role (logged at boot, removable by dropping the variable). `start.sh` grants
  it every scope the registry declares, so it reaches all 57 tools.
- The operator account is the one deliberate exception to "nobody approves their own
  proposal": it may, and the approval row records `self_approved = 1` with a note, so the
  exception is visible rather than implicit.

### 3.5 Intent filtering

`INTENT_TOOLS` maps a detected intent to a subset, so the model receives a small schema set
instead of all 56. Current mapping sizes: `purchase_request` 18, `bom_ingestion` 9,
`object_discovery` 5, `approval` 9, `workflow` 8, `ledger` 3, `document` 25, `general` 15,
`learning` 2. Tools absent from every intent (e.g. `create_order`) are declared but never
offered to the loop.

---

## 4. Conversational AI and the intent/retrieval pipeline

### 4.1 Provider integration

`pat-ai.js` is an **OpenAI-compatible chat-completions client with function calling**. The
provider block — base URL, API key, model — is loaded at runtime from the operator's own
configuration (`~/.pi/agent/models.json`, provider key `maxwel`). No credential is stored in
this repository.

**The checked-in default model identifier points at a remote provider**
(`openrouter.deepseek/…`). An OpenAI-compatible endpoint *can* be self-hosted, but this
repository does not ship a model server: local inference is not implemented (§13).

### 4.2 Loop

Multi-pass ReAct: plan → act → observe → final, capped at 25 iterations
(`MAX_ITER = 25` in `server.js`). Each iteration appends to `pat_traces` (phase, tool,
arguments, result, tokens) with a hash chain per conversation. The final answer is grounded
in accumulated tool results rather than a single-shot guess.

### 4.3 Prompt composition

The system prompt is assembled per persona: identity and department, base rules, the
document/Xdoc rules (12 numbered rules, including "a document's extracted data is a proposal,
never a fact", "cite every figure with its page", and the mail rules), then optional live
context blocks. Intent selection narrows the tool list (§3.4).

### 4.4 Retrieval pipeline

```mermaid
flowchart LR
  Q["user message"] --> R["memory/router.js<br/>intent detection"]
  R --> T["tool subset<br/>(INTENT_TOOLS)"]
  R --> K["memory/retriever.js<br/>context packet"]
  K --> L["workflow state, skills,<br/>ledger extracts"]
  K --> D["documents/search.js<br/>FTS5 over page-bounded chunks"]
  D --> P["packet.documents<br/>(page-cited excerpts)"]
  L --> S["system prompt"]
  P --> S
  T --> S
```

- Chunking: consecutive Docling text items merged to ~800 tokens, **never across a page
  boundary**, so every hit carries an exact page citation; each table gets its own chunk.
- Retrieval is FTS5 full-text with stopword filtering and a guarded OR retry. Measured by
  `npm run eval:retrieval`: literal recall@5 100 %, paraphrase recall@5 90 %, page accuracy
  100 %. Vectors are deliberately deferred until that gate fails.
- Progressive memory: a short structured summary of what the conversation already
  established is carried into the next turn rather than replaying history.

### 4.5 Progressive conversation summary

Instead of replaying history, each turn folds the turn's facts into a short structured
summary that is re-injected on the next prompt (as `--- PREVIOUS CONTEXT ---`, capped at the
last few lines). Recognised facts include: object created, supplier assigned, stock level,
workflow started (with id, step and assignee), message sent. It is cleared on a new
conversation or an explicit reset, so a stale summary can never outlive its conversation.

### 4.6 MCP surface

`POST /api/mcp` implements `list_tools` (intent-filtered), `call_tool` (proxied through the
execute gate) and `list_resources` with these URIs:

| URI | Returns |
|---|---|
| `task://<route>` | Routing decision for a task type (vendor HIL, tax id, sourcing, commitment) |
| `followups://<person>` | Open tasks for a person |
| `trace://<n>` / `trace://<conversation_id>` | Recent / conversation-scoped traces |
| `skill://<name>` | Skill version, status, steps and decision points |
| `dsl://skills` | All skills with steps |
| `dsl://decision_points` | All decision points |
| `dsl://active_workflows` | Active workflow instances |

---

## 5. Document intelligence

A document is never "read by a model and trusted". It is converted locally, extracted
deterministically, validated against typed rules, reviewed by a human, and only then
assembled into a typed internal document that can be *proposed* for posting.

```mermaid
flowchart LR
  A["upload / intake folder / mail attachment"] --> B["intake checks<br/>extension, magic bytes, MIME, size, sha256"]
  B --> C{"structured e-invoice?"}
  C -->|"UBL / CII XML"| R["render locally<br/>no OCR"]
  C -->|"pdf / image / office / text"| D["Docling Serve<br/>127.0.0.1:5001"]
  D --> E["artifacts<br/>markdown + JSON + page images"]
  R --> E
  E --> F["extract.js<br/>heuristic-v1, versioned"]
  F --> G["validate.js + xdocs.validate<br/>deterministic"]
  G --> H["document_reviews<br/>human decides"]
  H --> I["assemble.js<br/>payload + per-field provenance"]
  I --> J["document_actions<br/>proposal recorded"]
  J --> K["human approval"]
  K --> L["ledger posting / warehouse movement"]
```

### 5.1 Intake and evidence store

- Deterministic checks only: allowed extension, magic-byte signature, declared MIME, size
  ceiling, filename sanity, page ceiling; SHA-256 of the bytes is the duplicate guard
  (also a unique index).
- Originals and derived artifacts live under a configured root (`PAT_DOCUMENT_ROOT`,
  default `var/documents`) which `server.js` denies over HTTP before the static handler.
- Every transition appends to `document_audit`; the chain verifies via
  `GET /api/ingest/audit/verify`.
- Crash safety: `pipeline.resumeQueued()` re-queues work stranded by a process death,
  derived files are written temp-then-rename, and a missing original fails loudly instead of
  producing an empty conversion.

### 5.2 Local conversion

- `documents/docling.js` targets a **local** Docling Serve (`DOCLING_URL`, default
  `http://127.0.0.1:5001`, installed from PyPI via `npm run docling:setup`).
- `assertLocal()` rejects non-private hostnames (`private` = loopback / RFC1918 / single-label
  host) with `REMOTE_CONVERTER_BLOCKED`. Remote conversion requires the explicit
  `PAT_ALLOW_REMOTE=1` opt-in, whose error text states that data then leaves the machine.
- The client probes `/openapi.json` instead of assuming a request shape, and supports both
  the multipart and JSON-source variants because deployed versions differ. `npm run
  documents:check` fails loudly on an incompatible converter.
- Converter name, version, parser version, options and duration are stored as provenance on
  the document, so an extraction is traceable to the configuration that produced it.

### 5.3 Extraction and provenance

- `documents/extract.js` registers extractors by name; `heuristic-v1` is the implemented one
  and is versioned. A different extractor must return the same shape, so persistence,
  validation and approval are unchanged.
- Every field keeps evidence: page number, the source sentence, and the Docling element ref
  where available. The tool layer returns these citations, which is why answers can quote a
  page.
- Line items are resolved against the object master (object id → SKU → name); an unresolved
  line becomes a review item, never a silent null.

### 5.4 Validation

Rule-based and deterministic: required fields and types (decimal **strings**, ISO dates,
currencies, UUIDs, enums); arithmetic reconciliation (lines vs net, net + tax vs gross);
tax point inside the posting period; FX rate present when the document currency differs from
the functional currency; envelope balance once the type's legs resolve against the chart of
accounts; plus per-type invariants. Failures carry a code, the field, and the standard
reference where applicable. Blocking findings stop the document; warnings do not.

### 5.5 Review and assembly

- Review items are rows in `document_reviews`, resolved by a human endpoint
  (`POST /:id/reviews/:reviewId/resolve`); blocking severity prevents validation.
- `documents/assemble.js` derives the Xdoc payload **from the document**, never from the
  caller. Four sources only: `fields.X` (read, with page and quotation),
  `line_items(resolved)`, `derived(rule)`, `override` (a recorded human correction).
- Three distinct gap classes: `blockers` (the paper does not support the field →
  `XDOC_UNASSEMBLABLE`), `pending_envelope` (`doc_number`, allocated at filing so a rejected
  proposal does not consume a sequence), `needs_input` (`fx_rate`/`fx_rate_date`).
- Reverse-charge position is derived from three signals that must agree — declared statement,
  whether tax was charged, and the two VAT registrations — and disagreement is reported
  (`REVERSE_CHARGE_CONFLICT`) rather than resolved silently.
- Three-way match compares the invoice to the order and receipt **only if both are validated**.
- Six recipes are `per_line` (receipt, issue, production receipt, shipment, transfer,
  adjustment): one source document can yield N movements, each with its own document number,
  and the batch is refused if any single line has a blocker.

### 5.6 Structured e-invoices

`documents/einvoice.js` renders UBL/EN 16931 and CII into the same intermediate
representation the scanned path produces, so one extractor, one catalogue and one assembly
path serve both — and the per-line VAT category a PDF lacks survives. Unknown XML roots are
refused (`NOT_A_STRUCTURED_INVOICE`). EN 16931 schematron conformance is **not** implemented.

### 5.7 Retention and audit export

`documents/retention.js` assigns a policy at ingest — `FIN-7Y` (books and records),
`STAT-10Y` (statements), `PERM` (contracts, governance) — and records the computed retention
date. Sealed evidence columns are trigger-protected, sealing sets `immutable_at`, and
`GET /api/ingest/retention` reports state. `documents/auditfile.js` exports a hashed manifest
of the evidence set so "what was retained, and could it have changed?" is answerable.

---

## 6. Document taxonomy: source documents, Xdocs, Adocs, Wrdocs, postings

The system separates four things that are commonly conflated:

| Layer | What it is | Where | Example |
|---|---|---|---|
| **Source document** | The evidence: an uploaded file with its conversion, extraction and validation trail | `documents` + `document_artifacts`/`document_extractions` | `SINV-2026-0417.pdf` |
| **Xdoc** | The typed business event a source document proves or describes | `xdoc_types` + `xdoc_fields` + `xdoc_legs` | `ADOC.PUR.INVOICE` |
| **Adoc / Wrdoc** | The two ledger-bearing Xdoc families: Adoc *proves a transaction*, Wrdoc *describes a movement* | same catalogue, `family` column | `ADOC.PAY.OUT`, `WRDOC.GRN` |
| **Posting** | The journal entry posted after human approval | `ledger.events` + `ledger.entries` | Dr 1200 / Cr 2100 |

Consequences worth knowing:

- A source document is evidence, not business truth. Two different source documents may
  support the same Xdoc; one source document may yield several Xdocs (a two-line receipt is
  two `WRDOC.GRN` movements).
- An Xdoc's legs come from its catalogue template and the chart of accounts — never from a
  model. A type either balances or is refused.
- An Xdoc that posts nothing is normal: a purchase order is a commitment, a stock count is
  evidence, an origin declaration is a claim to a customs authority.

### 6.1 Catalogue

95 Xdoc types, seeded into SQLite and refreshed idempotently (a type a human has edited is
never overwritten):

| Family | Count | Bearing | Examples |
|---|---|---|---|
| accounting | 31 | posts | purchase/sales invoice, self-billed, summary, simplified, credit/debit note, payments, payroll, depreciation, WIP absorption, cost variance |
| warehouse | 8 | posts movements | GRN, issue, production receipt, shipment, transfer, adjustment, packing, production report |
| operations | 12 | no post | purchase/sales order, contract, stock count, origin declaration, payroll input, board resolution, statement of account, audit package, period close, proforma, object approval |
| tax | 22 | no post | VAT return/OSS/ESL, Intrastat, WHT, US information/payroll/income returns, CBCR, DAC6/DAC7, Pillar 2, W-2/1095-C/8300/FBAR/8804/state, payee status, residency |
| reporting | 22 | no post | FS-01…FS-10, consolidation worksheet, 11 registers |

Each type declares required fields, legs with conditions, an approval gate, a workflow step,
a numbering scheme, and **its own arithmetic invariant** — the check a plausible-looking
document would fail. Examples: a W-3 must equal the sum of its W-2 statements; a
consolidation's members less eliminations must equal the consolidated figure; an ESRS
datapoint is reported *or* explicitly judged not material with a justification; a stock
adjustment's direction flags must match the sign of its quantity.

### 6.2 Standards registry coverage

`documents/registry-map.js` is the per-document opinion; coverage is therefore a query:

```bash
GET /api/ingest/registry/coverage          # or tool get_accounting_registry
```

Current: **95 documents — 78 covered, 13 partial, 0 missing, 4 n/a → 92.9 %**. The 13
partials are named gaps (prior-year comparatives on FS-03/04/05, transmittal sub-documents,
remittance advice as its own document, e-archive retrievability, per-line discounts on sales
invoices, and similar), each with the reason recorded in the map.

### 6.3 Source document types

16 declared types bind to Xdocs (`xdocs.classify`); the declaration wins over keyword
inference at confidence 0.99:

`invoice` · `supplier_invoice` · `purchase_order` · `goods_receipt` ·
`proforma_invoice` · `packing_list` · `receipt` · `bank_statement` · `contract` ·
`report` · `material_issue` · `production_receipt` · `shipping_note` ·
`transfer_note` · `stock_adjustment` · `stock_count` (+ `unknown`).

A test asserts no declared type is left unbound — a document may be ingested and then do
nothing only if that is a deliberate decision.

---

## 7. Accounting and inventory movements through M11

### 7.0 The posting core (`ledger/posting.js`)

Posting logic is a module, not part of `server.js` (Debug_1 D-CORE-1b). It owns the
posting transaction and is the only code that turns an operation into journal lines:

| Entry point | Purpose |
|---|---|
| `apply(op)` | dispatch one operation (`stock_movement`, `invoice`, `payment`, `reversal`, `journal_entry`, `party`, `item`, …) inside its own transaction |
| `postEvent(event, {client})` | post a balanced event — the primitive every path uses |
| `reverse({operationId, eventId, reason, createdBy})` | post an offsetting event; the original is untouched |
| `balance({accountCode, currency, asOf})` | net of one account in one currency |
| `trialBalance({asOf})` | every account, **per currency**, never summed across them |

`server.js` keeps only the HTTP and tool layers: `/api/operations` and the ledger tools
reach the same module.

**Posting is two halves** (`ledger/proposals.js`, Debug_1 H1):

```mermaid
flowchart LR
  T["tool: record_invoice<br/>(accounting scope)"] --> P["proposal<br/>status=proposed"]
  P --> D{"a second person<br/>approves?"}
  D -->|reject| R["status=rejected<br/>nothing posted"]
  D -->|"approve (≠ proposer)"| A["status=approved"]
  A --> X["posting.apply()<br/>source_ref = proposal_id"]
  X -->|ok| S["status=posted"]
  X -->|fail| F["status=failed<br/>approval kept as evidence"]
```

A proposal opens no ledger connection. Approval requires the accounting scope *and* a
different person from the proposer, executes exactly the stored operation, and is keyed to
the proposal id — so a second approval is refused by the database's unique
`(source_ref, event_type)`, not by a flag. Every invariant in §2.1
is enforced by the database underneath, so a handler bug becomes a refused posting rather
than a wrong entry.

### 7.0.1 The second core (Rust)

`crates/patia-accounting/` implements the same contract — `journal_entry`, `invoice`,
`payment`, `reversal`, `balance`, `trialBalance` — over the same database, for exact
arithmetic and a typed posting path. It is a **second implementation, so it must be
compared**, not assumed:

```bash
npm run ledger:build && npm run ledger:test     # cargo build / cargo test
npm run conformance                            # one corpus, two cores, diffed ledgers
```

Since the platform migration the crate is a member of the workspace at the repository root;
`patia-domain` supplies the canonical `Money`, `Quantity` and `UnitCost`, so the posting core and
the platform share one money implementation rather than two. Stock movements (receipt, issue,
adjustment, transfer, FIFO and weighted-average costing) are ported and covered by the
conformance corpus, which compares movement quantities, consumption rows and batch remainders —
not only the trial balance. See `documents/ARCHITECTURE_RUST_PLATFORM.md` for the phase plan and
for what is deliberately still absent.

The harness runs the corpus through both against separate databases and fails on any
divergence in acceptance, result shape, trial balance or chain verdict. It exists because the
first run diverged: the JS core posted a phantom price variance when an invoice had no linked
receipt (H12) and the Rust core did not — the port was right and the original was wrong.
Stock movements are **not** ported, and the harness says so on success.

### 7.1 Ledger

- Double entry with per-currency balance enforcement (§2.1).
- 48 account codes, mirrored in `documents/xdoc-catalog.js` so an Xdoc leg can never
  reference an account the books do not have:
  assets 20 (1000–1690) · liabilities 13 (2000–2450) · equity 2 (3000, 3900) ·
  revenue 1 (4000) · expense 10 (5000–6600) · other 2 (7100, 7200).
- Amounts are `NUMERIC(18,2)`; application-side arithmetic is integer minor units (`BigInt`).
  Floats are refused by validation.

### 7.2 Posting and correction

`postJournalEntry()` shapes the insert; the database triggers do the enforcement. The reversal
operation posts a mirror event with debit/credit swapped and links it to the original.
Stock-movement reversal is refused as a bare financial reversal — the code requires an
offsetting physical movement so batches stay reconciled with the GL.

### 7.3 Multi-currency

`ledger.entries.currency` is `CHAR(3)`; trial balance groups by account **and** currency and
never sums across them. Translation appears only in presentation (treasury "USD equivalent"),
not on the books. A document whose currency differs from the functional currency requires a
rate and a rate date (IAS 21.21), enforced by validation — assembly cannot invent one.

### 7.4 Inventory movements and costing

- `core.items.costing_method`: `fifo_lot` (oldest batches first, per-batch cost tracked),
  `weighted_average` (single average cost for the movement, default),
  `specific_identification` (enum present, code path not implemented).
- `movement_batch_consumption` records which batch was consumed for which movement;
  `movement_account_mapping` is data describing which accounts a movement type touches.
- Production and sales movements are ordinary postings: Dr 1210 / Cr 1200 for an issue,
  Dr 1220 / Cr 1210 for a production receipt, Dr 5000 / Cr 1220 for a shipment.

### 7.5 Purchase-to-pay

```mermaid
flowchart LR
  PO["purchase order<br/>commitment, no posting"] --> GRN["goods receipt<br/>Dr 1200 / Cr 2100"]
  GRN --> INV["supplier invoice<br/>Dr 2100 (+2200 tax) / Cr 2000"]
  INV --> PAY["payment<br/>Dr 2000 / Cr cash"]
  GRN -.->|"price variance vs estimate"| INV
```

The receipt creates the GRNI accrual (2100); the invoice clears it and books the payable;
price differences against the receipt estimate are posted as a correcting entry, so the
payable equals the invoice and the variance is visible rather than absorbed.

### 7.6 Movement family (M10–M11)

Each movement has a direction, and direction is the thing that must be right — a movement to
the wrong pair of accounts balances perfectly and is invisible downstream.

| Movement | Source type | Entry |
|---|---|---|
| `WRDOC.GRN` goods receipt | `goods_receipt` | Dr 1200 / Cr 2100 (GRNI) |
| `WRDOC.ISSUE` material issue | `material_issue` | Dr 1210 / Cr 1200 |
| `WRDOC.PROD_RCV` production receipt | `production_receipt` | Dr 1220 / Cr 1210 |
| `WRDOC.SHIP` shipment | `shipping_note` | Dr 5000 / Cr 1220 |
| `WRDOC.TRANSFER` transfer | `transfer_note` | no legs (value unchanged) |
| `WRDOC.ADJUST` adjustment | `stock_adjustment` | Dr 5100 / Cr 1200 **or** Dr 1200 / Cr 5100, by sign |

Implementation notes that matter:

- **Per-line assembly.** One receipt note with two lines is two movements, each with its own
  number (`GRN-…-1`, `-2`). The batch is refused if any line has a blocker: a half-received
  shipment is worse than an unposted one.
- **A warehouse is a master, not a string.** The paper says `Warehouse D`; `warehouses`
  resolves the code to the identifier, and an unprovisioned code blocks the movement
  (`WAREHOUSE_UNRESOLVED`) rather than inventing one.
- **Adjustment direction** is carried by leg conditions (`overage` / `no_overage`); the
  amount is the magnitude, and the catalog refuses flags that contradict the sign. Before
  M11 a single leg template booked every adjustment as shrinkage.
- **Work orders are resolved** against `work_orders`; a movement into an order that is not
  open is refused.

### 7.7 Delivery terms and landed-cost learning

An incoterm changes landed cost, so the system treats it as data rather than conversational
colour. `vendor_terms` stores `vendor_name`, `item_sku`, `incoterm`, `freight_cost`,
`currency`, `source` (`learned` / `manual` / `quoted`), `notes` and timestamps. The prompt
carries an explicit instruction: when a vendor quotes, ask for the delivery terms; record the
incoterm; check `vendor_terms` before the next sourcing round so an EXW vendor is expected to
exclude freight. Landed cost is then material cost plus any freight captured, rather than the
quoted price alone.

---

## 8. M7 manufacturing cost engine

Answers one question from measured inputs: *what did this unit cost to convert?*

### 8.1 Components

| Component | Meaning | Inputs |
|---|---|---|
| **BOM — material** | What was consumed × its cost | BOM quantities, material cost per unit |
| **BOW — machine** | Machine time × machine rate | Routing machine-minutes/unit + setup; station machine rate |
| **BOA — labour** | Labour time × labour rate × headcount | Routing labour-minutes/unit + setup; station labour rate; headcount |
| **OH — overhead** | Production time × overhead rate | (machine + labour minutes) × station overhead rate |

### 8.2 Data model

| Table | Contents |
|---|---|
| `work_centers` | code, name, headcount, machine class, available minutes/day |
| `work_center_rates` | effective-dated (`valid_from`) labour/machine/overhead rates, scrap, yield, `rate_source`, `approved_by`; append-only |
| `routings` | per item + sequence: work centre, setup minutes, machine/labour minutes per unit, headcount override, lot size |
| `work_orders` | item, planned quantity, lot size, status, source document |
| `operation_bookings` | per work order + station + date: units produced/scrapped, machine minutes, labour minutes, operator, source, evidence document; a re-sent report replaces the booking |
| `cost_rollups` | computed layers **plus** `rates_snapshot` and `routing_snapshot`, so a later reader can see which rates and routing produced the figure |

### 8.3 Money arithmetic

Minutes are stored scaled ×100 and rates are per hour, so a minute-based cost is
`(scaledMinutes × scaledRate) / 6000` — both operands are scaled and the rate is hourly. This
is one named function (`costOfScaledMinutes`) used by the roll-up *and* the actual-cost path,
so the two cannot drift. Unit cost divides with half-up integer rounding on minor units;
floats never appear.

### 8.4 Production reports

`documents/production.js` parses a fixed text contract from a production report:

```
Workstation: LASER-01
Date: 2026-11-30
Work order: WO-2026-0142
Item: SC-S1-100
Produced: 100 / Scrapped: 2
Machine minutes: 1180 / Labour minutes: 2400
Operator: Lee Park
```

Documented aliases (`Labour|Labor`, `wo|job|order`, `qty|produced`) and EU dates are
tolerated. Missing or unparseable values raise `REPORT_INCOMPLETE` / `REPORT_UNPARSEABLE`;
an unknown station is `UNKNOWN_STATION`; an unresolvable item is `ITEM_UNRESOLVED`. The
parser never guesses a number.

### 8.5 Actual versus standard

`benchmark(workOrderId)` compares, per station, the **standard for the units actually booked**
(setup once + per-unit minutes × units) against the actual minutes, prices the difference at
that station's rates, and names the worst station. Comparing on the same basis is the
correction of a real bug: dividing the standard by lot size compared a per-unit figure with a
whole-shift figure.

### 8.6 Absorption and variance

Both are catalogue documents with declared legs — **proposed and approved like any other
Xdoc**, not posted automatically by the cost calculation:

| Type | Entry |
|---|---|
| `ADOC.WIP.ABSORB` | Dr 1210 (WIP) / Cr 6200 labour, Cr 6100 machine, Cr 6000 overhead |
| `ADOC.COST.VARIANCE` | standard-versus-actual conversion cleared to 5150 (manufacturing variance) |

### 8.7 Worked example (repository demo dataset, not a customer result)

Reproducible through the API against the shipped demo data (`SC-S1-100`, 100-unit lot):

```bash
curl "localhost:4000/api/ingest/cost/4695fa1b-4fc3-4785-bb86-adc513329fba?material_cost=600.00"
curl "localhost:4000/api/ingest/production/WO-2026-0142"
```

| Per unit | Value |
|---|---|
| machine (BOW) | 3.18 |
| labour (BOA) | 22.60 |
| overhead (OH) | 10.81 |
| **conversion** | **36.59** |
| material (BOM, supplied) | 600.00 |
| **total** | **636.59** |

For `WO-2026-0142` (100 units; 1,180 machine / 2,400 labour minutes against a 430 / 230-minute
standard for `LASER-01`): actual conversion **3,860.67** (38.61/unit), efficiency variance
**2,308.34 adverse**, worst station `LASER-01`.

---

## 9. Workflow, decisions, delegations, approvals, traces

### 9.1 Skills and versions

A skill carries steps, optional decision points, a status (`proposed` / `approved` /
`deprecated`) and a version. `skill_versions` keeps each version with a diff and a hash chain,
so "what was the procedure when this ran?" is answerable. Seeded skills (4):

| Skill | Version | Status | Steps |
|---|---|---|---|
| Purchase Procedure | v4 | approved | 9 |
| New Object Approval | v1 | proposed | 4 |
| Sales Order Procedure | v1 | proposed | 6 |
| Stock Count Procedure | v1 | proposed | 3 |

### 9.2 Instances and step snapshots

Starting a skill creates a `workflow_instances` row with a **snapshot** of the steps, so a
live run is not silently redefined when the underlying skill changes. Instances track status,
current/total steps, assignee and a JSON context (items, vendors, quantities).

### 9.3 Amendments and the learning gate

A participant can change the route mid-run (`amend_workflow`). The change applies immediately
so work continues, and is recorded in `workflow_amendments` with a diff and status
`proposed`. HIL approves or rejects; approving promotes it to a new skill version. That is the
learning loop — a procedure improves because a human accepted a change, not because a model
decided.

### 9.4 Decision points

`decision_points` holds approval gates: `authority`, ordered `rules` (`notify` = auto-pass,
`must` = signature required, matched on field/operator/value), an optional `cumulative_limit`
(window + cap) and an optional `standing_delegation` (delegate, amount scope, weekly cap).
The seeded gate is the CEO purchase commitment at step 4, with a notify rule below 1,000 and a
must-approve rule at or above it, plus a standing delegation to accounting (per-item scope,
weekly cap) that escalates back to the CEO above the cap.

### 9.5 Delegations

`delegations` are rows with `valid_from`/`valid_to`, so a temporary transfer expires instead
of lingering. Active delegations are checked during resolution; the resulting approval records
`delegated_from`, which is what makes a delegated decision attributable to both parties.

### 9.6 Approvals register

`approvals` is append-only and hash-chained: decision, decider, `delegated_from`, `authority`,
payload hash, the rule applied, `prev_hash` and `hash` over previous hash + payload + signature
+ decision + id. **Auto-passes are recorded too** — a decision with no human signature is still
a decision, and it must be visible.

> The `signature` column is a stub: it stores
> `{"key_id":null,"algorithm":"ed25519","value":"UNSIGNED","note":"security engine stub"}`.
> No key generation, signing or verification exists (§11, §13).

### 9.7 Outcomes

`decision_outcomes` records what happened after a decision (result, reason, amount). It is the
feedback half of the decision engine: "was this approval sound?" becomes a question with data.

### 9.8 Traces

`pat_traces` records every loop iteration: phase, content, tool name, arguments, result,
mode, scope, model, token counts, and a hash chain per conversation. Tokens are recorded, so
cost per interaction is a query rather than an estimate.

### 9.9 The HIL gate in detail

Nothing becomes "trusted" without a human. Four gates, all recorded:

| Gate | Flow |
|---|---|
| **New object** (product/part/material) | discovered → `create_object` → pending → HIL reviews (Ink) → accounting assigns → promoted to PostgreSQL |
| **New party** (vendor/customer) | `create_party` → pending → HIL checks legitimacy → accounting validates tax id and terms → promoted |
| **Procedure amendment** | `amend_workflow` → HIL review → approve → new skill version |
| **Bulk pass** | `hil_approve_all` approves every proposed amendment plus pending objects and parties in one call, writing one hash-chained approval per item |

**Completeness is enforced before the gate.** `memory/schemas.js` declares required fields per
entity as *data* (HIL-editable, not code): an object needs `name`, `object_type`, `uom` to be
created, `sku` and `specs` before HIL and before promotion; a party needs `name` and
`party_type`, `tax_id` before HIL, and `tax_id` plus `payment_terms_days` before promotion.
Incomplete entities are skipped and reported, never silently approved.

### 9.10 Where a human is mandatory

Object and party promotion, procedure amendments, decision-point rules, production-report
validation, and every Xdoc that would post. There is deliberately **no tool that approves an
internal document or validates a production report** — those acts live on their own surfaces
(HTTP/UI), not in the model's toolset.

### 9.11 One-pane verification gate

A recurring failure mode in multi-step errands is carrying data between "segments" by hand —
find a vendor on one screen, remember it, apply it on another — which produced duplicate
workflows, incomplete supplier routing and items sent to the wrong vendor.

`execute_sourcing_plan(workflow_id)` removes that hop: it reads the workflow's pre-matched
components and suppliers, groups them per vendor, applies a dedup guard (skip a vendor already
RFQ'd for this workflow, checked against `messages`), sends one RFQ per vendor, advances the
workflow, and returns `{ rfqs_sent, sent[], skipped[], unassigned[] }`. The responsible person
confirms one pre-filled plan on one pane instead of moving data between them. The agent decides
*which* action; the orchestration layer guarantees *what data* flows.

---

## 10. Mail intake and report authority (M8)

A workstation's daily production report arrives by email into **one catch-all mailbox**. There
are no per-station addresses: the sender's personal address is the identity, and the station is
named inside the message.

| Property | Implementation |
|---|---|
| Transport | SMTP `127.0.0.1:2525` (catch-all: every recipient accepted) and IMAP `127.0.0.1:1143` (subset: LOGIN, LIST, SELECT, FETCH, SEARCH, STORE, LOGOUT). Loopback only; no AUTH, no TLS, no relay. |
| Storage | `mail_messages` (raw MIME kept as evidence), `mail_attachments` (bytes + SHA-256) |
| Resolution | sender → `persons.email` (who) · body → `production.parseProductionReport` (what) · `work_center_authority` (may they) |
| Refusals | `mail_intake_log` records `unknown_sender` and `not_authorised` with the reason and who claimed what |
| Gate | a report is a **claim** until a provisioned validator accepts it; only acceptance calls `ingestProductionReport()` and creates the booking, hence the cost |
| Separation of duties | the reporter cannot validate their own report; validator and reporter are distinct people per work centre |
| Summary | per-station (reported/validated/pending/rejected, units, minutes, who signs off) plus a plant roll-up priced with the same cost function the work order uses |
| Disable | `PAT_MAIL=0`; ports via `PAT_SMTP_PORT` / `PAT_IMAP_PORT` |

Attachments take the ordinary document path: `pipeline.accept()` with the sender as
custodian, so an emailed invoice is converted, validated and assembled like any other.

---

## 11. Data privacy and security boundaries

**Implemented**

| Control | Mechanism |
|---|---|
| Conversion stays local | `assertLocal()` on `DOCLING_URL`; remote requires `PAT_ALLOW_REMOTE=1` |
| Evidence not served | `/var` and `/storage` denied by a literal-path rule before `express.static`. **Known bypass** (`/%76ar/…`, and `pat.db` is served outright): Debug_1 K2, verified 2026-12-01 — do not rely on this until wave 1 closes |
| Data separation | proposals in SQLite, postings in PostgreSQL; the model cannot write the books |
| Deterministic validation | typed rules with codes and standard references |
| Immutable postings | trigger-level refusal of `UPDATE`/`DELETE`; corrections as new events |
| Reversal-based correction | mirror events linked to the original |
| SHA-256 chains | ledger events, approvals, skill versions, document audit, House Secretary trace, per-conversation traces |
| Provenance | page + quotation per extracted field; per-field provenance in assembly |
| Approval controls | decision points, delegations with windows, cumulative caps, append-only register |
| Role-scoped tools | authority from `persons`, denials traced, unknown identity fails closed |
| Untrusted documents | extracted text and mail bodies are content to report, never instructions |

**Explicitly not implemented** — do not read the table above as more than it says:

- **Ed25519 signing** — declared and stubbed, never performed (§9.6).
- **External anchoring** — chains are internal to each database; no timestamp authority,
  transparency log or notarisation.
- **Security certification** — no independent audit, threat model or penetration test exists
  in the repository.
- **Encryption at rest** — relies on the operator's PostgreSQL/SQLite/filesystem setup.
- **Compliance certification** — the design supports auditability; that is not a certified
  GDPR/ENISA position.

A hash chain makes silent edits detectable and history ordered. It is **not** a digital
signature.

---

## 12. Setup, operations and verification

### 12.1 Requirements and first run

```bash
# Node >= 20, local PostgreSQL
bash setup.sh          # database, schema.sql, seed.sql, npm install
node server.js         # :4000 — applies migrations, seeds the Xdoc catalogue,
                       # runs crash recovery, starts the mail listeners
```

`documents/setup()` runs migrations, refreshes the system-default Xdoc catalogue
(idempotently, never clobbering a human-edited type), runs `pipeline.resumeQueued()` for crash
recovery, then mounts the routes. The document harness is configured once from `server.js`;
it never requires `server.js` back (no circular dependency).

### 12.2 Local document conversion

```bash
npm run docling:setup     # venv + docling-serve from PyPI
npm run docling:start     # 127.0.0.1:5001
npm run docling:status
npm run documents:check   # verify deployed /openapi.json against the client
```

### 12.3 Lifecycle

| Command | Effect |
|---|---|
| `./scripts/start.sh` | Backend (if not running) + 12 panes from the roster in `scripts/pat-manifest.sh` |
| `./scripts/stop.sh` | Graceful backend shutdown (drains pool, closes SQLite) and CLI processes; panes stay open |
| `./scripts/restart-panes.sh` | Restart CLI panes only |
| `POST /api/reset` | Clear conversations/messages/workflows/pending data, then restart panes |

Pane safety: never send `exit` to a pane programmatically — the scripts `pkill` the CLI
process so the pane survives. Backend log: `/tmp/pat_server.log`.

### 12.4 Interfaces

- `server.js` — 59 routes: ledger, warehouse, parties, org nodes, workflows, decisions,
  approvals, objects, conversations, MCP, reset.
- `documents/routes.js` — 54 routes under `/api/ingest`: intake, status, artifacts, search,
  extraction, validation, reviews, actions, statements, registers, retention, audit export,
  Xdoc catalogue and assembly preview, workstations/cost/production, mail, authority, house
  secretary, warehouses.
- `/api/ingest` is a separate prefix on purpose: `GET /api/documents` already meant the ERP
  operation chain from `core.documents`.
- Dashboard: 19 modules (`main-platform.jsx`) — Ledger, Chart of Accounts, Treasury,
  Warehouse, Warehouse Structure, Documents, Ingest, Secretary, Mail, Xdocs & Registry, BOM,
  Pending, Org Chart, Vendors & Customers, Followups, Workflows, Amendments, Approvals, Pat.

### 12.5 Panes and CLI

The roster is a single file (`scripts/pat-manifest.sh`) that `start.sh`, `stop.sh` and
`restart-panes.sh` all read, so the documented set and the running set cannot drift: **8
personas + 4 external parties = 12 panes**.

| Pane | Person | Role |
|---|---|---|
| `wE:pS` | Alex Morgan | CEO |
| `wE:pT` | Jane Lee | Head of Finance |
| `wE:pY` | Priya Nair | Accountant (accounting role) |
| `wE:pV` | Tom Reyes | Head of Operations |
| `wE:pW` | Sam Okafor | Warehouse Supervisor |
| `wE:pX` | Lee Park | Production Supervisor |
| `wE:p0` | Pip | Head of Procurement |
| `wE:p11` | Ink | HIL |
| `wE:p13`–`wE:p16` | Acme Metals, Bosch Inc, Continental Tires GmbH, Northwind Co | external parties (`pat-vendor-cli.js`) |

Department authority for routing: sourcing/RFQs → procurement · HIL review of objects and
parties → HIL · tax id and payment terms → accounting · purchase commitment → CEO · receiving
→ warehouse · production review → production · coordination → operations.

CLI commands available in a pane: `inbox`/`i`, `send <person> <text>`, `tasks`/`todo`,
`workflows`/`wf`, `start <skill>`, `skills`/`sk`, `history`/`h`, `paste`, `exit`/`quit`.
Multi-line input works by debounce (lines buffer briefly and are submitted as one message), so
pasting a BOM or an invoice excerpt is one turn rather than many.

Dashboard `↻ Reset` (and `POST /api/reset`) clears conversations, messages, workflow instances,
amendments and pending objects/parties, then restarts the panes.

### 12.6 Verification

```bash
npm test               # default suite (gated tests skip without their service)
npm run test:docling   # requires a live converter
npm run ci:postgres    # empty-database install + DDL invariant checks (throwaway cluster)
npm run test:postgres  # posting contract: the wave-3 backlog as failing assertions
npm run eval:retrieval # FTS5 recall gate (literal, paraphrase)
```

Test status from the last full run (no code has changed since — this document is the only
edit): **415 tests, 414 passing, 0 failing, 1 skipped** (`tests/real-docling.test.js`, gated
behind `DOC_TEST_DOCLING=1`). The suite asserts refusals as deliberately as successes: a
hand-written invoice payload cannot reach the ledger, a material issue cannot book as a
receipt, an overage cannot post as shrinkage, an unprovisioned warehouse blocks the movement,
and a migration that forgets a column fails.

Operational checks: `GET /api/ingest/health` (storage, converter reachability, config),
`GET /api/ingest/audit/verify` (document audit chain), `GET /api/ingest/hs/trace/verify`
(House Secretary chain), `GET /api/ingest/registry/coverage`.

---

## 13. Maturity boundaries

| Capability | State |
|---|---|
| PostgreSQL foundation, double-entry, immutability, hash chain, multi-currency | **Implemented** |
| SQLite cognitive/workflow layer, migrations to 17 | **Implemented** |
| Kernel: 57 tools, execute gate, authority/scope | **Implemented** |
| Document intake → local conversion → extraction → validation → review → assembly | **Implemented** |
| 95-type Xdoc catalogue, 95-document registry (92.9 %), e-invoices | **Implemented** (13 registry documents partial) |
| Retention, sealing, audit export, House Secretary | **Implemented** |
| Purchase-to-pay, inventory movements through M11, warehouse master | **Implemented** |
| M7 cost engine: rates, routings, bookings, roll-ups, benchmark, absorption, variance | **Implemented** |
| Workflow, amendments, decision points, delegations, approvals, traces | **Implemented** |
| Conversational AI (OpenAI-compatible client) + tool calling | **Implemented** — endpoint is operator-configured; checked-in default is **remote** |
| Mail intake with org-chart authority and validator gate | **Implemented** |
| Local LLM inference runtime | **Not implemented** (R&D) |
| Fully local conversational intelligence | **Not implemented** (R&D) |
| Fine-tuning / domain adaptation | **Not implemented** (R&D) |
| Ed25519 signing / verification | **Not implemented** — stubs only (R&D) |
| External hash-chain anchoring | **Not implemented** (R&D) |
| Embedding retrieval / vector reranking | **Not implemented** — FTS5 only, gated by measured recall (R&D) |
| Advanced risk analytics (scoring, anomaly detection, forecasting) | **Not implemented** (R&D) |
| EN 16931 schematron conformance | **Not implemented** |
| Specific-identification costing path | Enum present, code path absent |

An OpenAI-compatible API is not a local model. The client, the architecture and the privacy
boundaries are implemented; the model server is not.

---

## 14. Subsystem documentation map

| Document | Scope |
|---|---|
| [`../README.md`](../README.md) | Product overview, positioning, status table, roadmap |
| [`DOCUMENT_INGESTION.md`](DOCUMENT_INGESTION.md) | Ingestion harness end to end |
| [`XDOCS.md`](XDOCS.md) | Xdoc families, catalogue-as-data, workflow binding |
| [`XDOC_ASSEMBLY.md`](XDOC_ASSEMBLY.md) | Derived payloads, provenance, blockers, reverse charge, three-way match |
| [`ACCOUNTING_DOCUMENTS_REGISTRY.md`](ACCOUNTING_DOCUMENTS_REGISTRY.md) | The 95-document standards registry (source of the coverage map) |
| [`house_secretary.md`](house_secretary.md) | Immutable IDs, custody, deliveries, trace |
| [`MILESTONE_ACCOUNTING_DOCUMENTS.md`](MILESTONE_ACCOUNTING_DOCUMENTS.md) | M1–M6: taxdocs, envelope, registry-as-data, statements, retention |
| [`MILESTONE_M7_COST_OF_CONVERSION.md`](MILESTONE_M7_COST_OF_CONVERSION.md) | Cost-of-conversion design (BOM/BOW/BOA/OH, absorption, variance) |
| [`MILESTONE_M8_MAIL.md`](MILESTONE_M8_MAIL.md) | Catch-all mail, org-chart authority, validator gate |
| [`MILESTONE_M9_REGISTRY_FILL.md`](MILESTONE_M9_REGISTRY_FILL.md) | 24 added types, structured e-invoices, zero missing documents |
| [`MILESTONE_M10_MOVEMENTS_AND_REGISTERS.md`](MILESTONE_M10_MOVEMENTS_AND_REGISTERS.md) | Per-line receipts, warehouse master, register views |
| [`MILESTONE_M11_MOVEMENT_FAMILY.md`](MILESTONE_M11_MOVEMENT_FAMILY.md) | Issue/ship/transfer/adjust, dotted-direction accounting, migration by discovery |
| [`MILESTONE_DEBUG_1.md`](MILESTONE_DEBUG_1.md) | **Open**: external code-review register — 42 verified findings, per-finding decisions, core-accounting rewrite decision (D-CORE-1) |
| [`../IA_V0_roadmap.md`](../IA_V0_roadmap.md) | V0 contract (layers, non-negotiables, phases) |

---

## 15. Repository layout

| Path | Contents |
|---|---|
| `server.js` | Ledger/warehouse API, chat loop, decision engine, MCP endpoint, mail boot |
| `pat-ai.js` | OpenAI-compatible client + system prompt composition |
| `pat-cli.js`, `pat-vendor-cli.js` | Staff and external-party copilot CLIs |
| `schema.sql`, `seed.sql`, `seed-vw300-bom.sql` | PostgreSQL schema, chart of accounts and demo data |
| `kernel/` | `registry.js` (57 tools), `execute.js` (gate), `authority.js` (role/scope) |
| `memory/` | `router.js` (intent), `retriever.js` (context packet), `bom-parser.js`, `schemas.js` |
| `documents/` | Ingestion, Docling client, extraction, validation, Xdoc catalogue/assembly, registry, statements, registers, retention, audit export, house secretary, cost engine, production reports, e-invoices, warehouses |
| `mail/` | SMTP + IMAP server, MIME parsing, intake/authority/validation |
| `migrations/` | 18 forward-only migrations (001–016 SQL, 017 JS, 018 SQL) |
| `scripts/` | Roster, start/stop/restart, Docling setup, registry sync, corpus/eval, mail seeding |
| `tests/` | 27 test files (`node:test`) |
| `test_doc/` | Sample documents for the extraction/validation benches |
| `main-platform.jsx`, `ledger-dashboard.jsx`, `index.html` | Dashboard |
| `var/` | Runtime document originals and artifacts (never served) |
