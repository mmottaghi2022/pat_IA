# Pat ERP — Event-Sourced Accounting + Workflow Copilot

Two-database ERP core: **PostgreSQL** for the immutable accounting/warehouse spine, **SQLite** for discovered objects, skills, messages, and workflow state. Pat (LLM copilot) chats through terminal panes.

## Architecture

```
PostgreSQL (core DB)        SQLite (pat.db)
├── ledger.accounts         ├── skills (procedures)
├── ledger.events/entries   ├── workflow_instances (+ steps snapshot)
├── core.items/batches      ├── workflow_amendments (route/policy changes)
├── core.parties            ├── persons (signature keys)
├── core.documents          ├── decision_points (approval gates)
├── core.followups          ├── delegations (temporary transfers)
├── core.org_nodes          ├── approvals (immutable, hash-chained)
└── core.warehouses         ├── messages (inboxes)
                            ├── conversations (chat history)
                            ├── objects (+ promotion_status)
                            ├── object_specs/relations (BOM)
                            ├── vendor_supplies (catalog)
                            └── pending_parties
```

Everything discovered by Pat starts **pending** in SQLite → **HIL (Ink) confirms** → **Accounting (Priya) approves** → **promoted to PostgreSQL**.

## Decision engine (approval gates)

Every workflow step that needs a decision carries a **decision point**: rules with
a `notify` (auto-pass) or `must` (signature) mode, an optional standing delegation
(e.g. CEO → accounting, $1,000/item, $10,000/week), temporary delegations (day-off
transfers with validity windows), and cumulative weekly caps that escalate back to
the authority when exceeded.

Every decision — including auto-passes — is appended to the **approvals register**
(SQLite), hash-chained like the ledger so the full decision track is immutable and
traceable. Each person carries a digital-signature key stub (real Ed25519 signing
comes from the not-yet-built security engine).

| Endpoint | Purpose |
|---|---|
| `GET /api/pat/decision-points` | List approval gates |
| `GET /api/pat/approvals` | The immutable decisions register |
| `POST /api/pat/decisions/evaluate` | Resolve a gate without recording |
| `POST /api/pat/decisions/record` | Evaluate + record a decision |
| `GET/POST /api/pat/delegations` | Temporary approval transfers |

## Start the backend

```bash
cd ~/projects/pat_IA
bash setup.sh       # First time only: installs deps, creates DB, runs schema + seed
node server.js      # Starts on :4000
```

## File roles

| File | Purpose |
|---|---|
| `server.js` | Backend: 25+ API routes, LLM chat with 14 tools, tool execution |
| `pat-ai.js` | LLM integration (DeepSeek V4 Flash via Maxwel AI) |
| `pat-cli.js` | 9-persona copilot CLI — natural language → LLM |
| `pat-vendor-cli.js` | 3-party vendor CLI — inbox + reply |
| `schema.sql` | PostgreSQL schema: events, entries, hash chain, items, batches, documents, followups, org chart, parties |
| `seed.sql` | Chart of accounts, movement mappings, 9 treasury accounts, sample parties/items |
| `index.html` | React CDN frontend — 9 dashboard tabs |
| `ledger-dashboard.jsx` | Standalone ledger view (trial balance, GL, reports) |
| `main-platform.jsx` | Full dashboard (Ledger, Treasury, Warehouse, Documents, BOM, Pending, Org Chart, Parties, Followups, Workflows, Amendments, Approvals, Pat) |
| `setup.sh` | Auto-install script (Postgres.app → DB → schema → seed → npm) |
| `pat.db` | SQLite database (auto-created on first server start) |

## herdr layout

```
wE:t1 — arch_pat     (architect, coder, cons_acc)
wE:t7 — copilots     (9 internal personas with pat-cli.js)
wE:t9 — outsiders    (3 vendors with pat-vendor-cli.js)
```

## Key commands (in any copilot pane)

| Type | What happens |
|---|---|
| `inbox` or `i` | Check messages |
| Natural language | Routes to LLM (DeepSeek) — Pat extracts intent, calls tools |
| `send <name> <text>` | Direct message to someone |
| `skills` | List known procedures |
| `workflows` | My active workflow instances |

## Tools Pat has (22 tools)

`create_object` `add_spec` `create_relation` `send_message` `create_followup`
`start_workflow` `advance_workflow` `create_party` `create_order`
`record_invoice` `record_payment` `record_pi` `get_followups` `get_messages` `get_ledger`
`list_pending` `confirm_object` `amend_workflow` `list_amendments`
`approve_amendment` `decide` `delegate`

Invoice and payment operations post real journal entries to the ledger — a vendor
invoice is Dr GRNI 2100 / Cr Trade Payables 2000 (plus a price-variance correcting
entry against the receipt estimate), and an outgoing payment is Dr Payables 2000 /
Cr cash. The full procure-to-pay cycle (PO → goods receipt → invoice → payment)
now closes on the books, not just in the documents table.

## Workflow learning loop

A workflow instance carries an **editable step snapshot**. When a participant
changes the route (`amend_workflow`), the change applies immediately so work keeps
moving, and is recorded as a **proposed amendment**. HIL (Ink) approves or rejects
(`approve_amendment`); approving promotes the amended route back to the skill as a
new version — that is how the system learns the *real* procedure rather than a
frozen checklist.

## Skills

1. **Purchase Procedure** (7 steps): request → source → quote → PO → receive → invoice → pay
2. **New Object Approval** (4 steps): submit → HIL review → Accounting assign → promote to warehouse

## Accounting structure

5 account types (asset/liability/equity/revenue/expense) with hard normal-balance enforcement.
Double-entry: every event nets to zero (deferred constraint trigger).
Immutable: posted records cannot be UPDATE/DELETEd — corrections are new offsetting events (the `reversal` operation posts debit/credit-swapped mirror entries).
Hash chain: each event includes `prev_hash` + SHA-256 hash of previous.

## Accounts seeded

1000 Operating Cash · 1001 Petty Cash · 1002 Checking (USD) · 1003 Savings (USD)
1004 EUR Account · 1010 Cash Equivalents · 1020 Short-term Investments · 1030 Cash Clearing
1100 Receivables · 1200 Raw Materials · 1210 WIP · 1220 Finished Goods · 1500 Equipment
2000 Payables · 2100 GRNI · 3000 Retained Earnings · 3900 Revaluation Reserve
4000 Revenue · 5000 COGS · 5100 Shrinkage · 6000 Labor · 6100 Depreciation · 7100 FX Gain/Loss

## Current money (seed)

- Checking (1002): $50,000
- Savings (1003): $100,000
- EUR account (1004): €25,000 (native, held in EUR)

Currencies are never summed — USD and EUR are reported per currency and only
translated (at a seed rate of €1 = $1.10) for the Treasury tab's "USD
equivalent" line, not merged on the books.