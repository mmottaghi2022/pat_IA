# Pat ERP — System Documentation

> Comprehensive reference for the event-sourced accounting ERP with workflow copilot.
> Last updated: 2026-09-11

---

## 1. System Overview

Pat is an **AI manufacturing assistant** — a single-entry-point copilot that handles
everything from raw BOM text to production setup, procurement, accounting, and approval
workflows. It runs on **two databases**: SQLite (`pat.db`) for conversations, workflows,
and approvals; PostgreSQL (`core`) for production items, BOMs, ledger, and parties.

**Core philosophy:**
- Pat is the single entry point for creating products, BOMs, workflows
- Immutability: ledger events, approvals, traces, skill versions are append-only & hash-chained
- Double-entry accounting: every ledger event nets to zero, per currency
- HIL gate: nothing becomes "trusted" without human approval
- Skills are data, not code — procedures are editable records promoted through HIL
- No LLM agent writes SQL directly — all data access through the Query Kernel

---

## 2. Architecture

```
┌────────────────────────────────────────────────────────┐
│  MCP Protocol — Model Context Protocol endpoint        │
│  list_tools (filtered by intent) / call_tool /          │
│  list_resources (skills, traces, followups, DSL)        │
├────────────────────────────────────────────────────────┤
│  ReAct Loop — multi-pass plan→act→observe→final         │
│  MAX_ITER=25, hash-chained traces, intent-filtered tools│
├────────────────────────────────────────────────────────┤
│  Query Kernel — execute gate (validation + trace)       │
│  kernel/registry.js (33 tools) / kernel/execute.js      │
├────────────────────────────────────────────────────────┤
│  Memory Layer — router + retriever + schemas            │
│  memory/router.js (intent detection)                    │
│  memory/retriever.js (context building)                 │
│  memory/bom-parser.js (deterministic BOM parsing)       │
├────────────────────────────────────────────────────────┤
│  Databases                                              │
│  SQLite (pat.db): conversations, skills, workflows,     │
│    approvals, followups, traces, objects, parties       │
│  PostgreSQL (core): items, BOMs, ledger accounts,       │
│    parties, batches, stock movements                    │
└────────────────────────────────────────────────────────┘
```

### 2.1 Key Files

| File | Purpose |
|---|---|
| `server.js` | Main backend — Express API, ReAct loop, all tool handlers, DB init |
| `pat-ai.js` | LLM integration — system prompt builder, chat function |
| `pat-cli.js` | Persona CLI — 9 personas with inbox, tasks, paste detection |
| `pat-vendor-cli.js` | Vendor CLI — inbox, reply, PI issuance |
| `kernel/registry.js` | Tool definitions (33 tools), intent mapping, MCP schemas |
| `kernel/execute.js` | Tool execution gate — validates args, delegates, traces |
| `memory/router.js` | Intent classifier — detects purchase, BOM, approval intents |
| `memory/retriever.js` | Context builder — builds skill index, entities, precedents |
| `memory/bom-parser.js` | Deterministic indented-BOM parser |
| `memory/schemas.js` | Completeness schemas for objects and parties |
| `scripts/restart-panes.sh` | Restart all 12 panes after reset |

---

## 3. Personas & Panes

| Vendor Pane | Company | Type |
|---|---|---|
| `wE:p13` | Acme Metals | Vendor |
| `wE:p14` | Bosch Inc | Vendor |
| `wE:p15` | Continental Tires GmbH | Vendor |
| `wE:pZ` | Northwind Co | Customer |

### 3.3 Personas (8)

| Pane | Name | Title | Department |
|---|---|---|---|
| `wE:pS` | Alex Morgan | CEO | Executive |
| `wE:pV` | Tom Reyes | Head of Operations | Operations |
| `wE:pW` | Sam Okafor | Warehouse Supervisor | Operations |
| `wE:pX` | Lee Park | Production Supervisor | Operations |
| `wE:pT` | Jane Lee | Head of Finance | Finance |
| `wE:pY` | Priya Nair | Accountant | Finance |
| `wE:p11` | Ink | HIL | IT |
| `wE:p0` | Pip | Head of Procurement | Purchase |

### 3.4 Vendors (4)

| Pane | Company | Type |
|---|---|---|
| `wE:p13` | Acme Metals | Vendor |
| `wE:p14` | Bosch Inc | Vendor |
| `wE:p15` | Continental Tires GmbH | Vendor |
| `wE:pZ` | Northwind Co | Customer |

### 3.3 Department Boundaries

| Task Type | Responsible Person |
|---|---|
| Vendor sourcing, RFQs | **Pip** (Procurement) |
| HIL review (objects, vendors) | **Ink** (HIL) |
| Tax ID, payment terms validation | **Priya Nair** (Accounting) |
| Purchase commitment, PO approval | **Alex Morgan** (CEO) |
| Warehouse receiving | **Sam Okafor** (Warehouse) |
| Production review | **Lee Park** (Production) |
| Operations coordination | **Tom Reyes** (Operations) |

---

## 4. Database Schema

### 4.1 SQLite (`pat.db`)

| Table | Purpose |
|---|---|
| `conversations` | Chat history per persona + summary (progressive memory) |
| `messages` | Inbox — internal messages between personas |
| `skills` | Workflow procedures with steps and decision points |
| `skill_versions` | Immutable version history with diffs |
| `workflow_instances` | Active workflow runs with per-instance step snapshots |
| `workflow_amendments` | Proposed step changes → HIL review → promotion |
| `objects` | Discovered products/parts/materials — HIL-gated promotion |
| `object_specs` | Specifications attached to objects |
| `object_relations` | Discovery-layer BOM edges (deprecated — use production BOM) |
| `pending_parties` | New vendors/customers awaiting HIL + Accounting approval |
| `followups` | Persistent task memory (open/done/cancelled) |
| `approvals` | Immutable, hash-chained approvals register |
| `decision_points` | Threshold-based decision rules + delegations |
| `delegations` | Temporary authority delegations |
| `decision_outcomes` | Feedback memory for decision results |
| `pat_traces` | Hash-chained ReAct loop trace log |
| `persons` | Persona registry for role resolution |

### 4.2 PostgreSQL (`core`)

| Table | Purpose |
|---|---|
| `core.items` | Production items (sku, description, type, default_supplier) |
| `core.boms` | Production BOM headers |
| `core.bom_lines` | BOM component links with quantity_per |
| `core.parties` | Vendors and customers |
| `core.batches` | Inventory batches with quantity_remaining |
| `core.stock_movements` | Receipts, issues, adjustments |
| `ledger.accounts` | Chart of accounts |
| `ledger.journal_entries` | Journal entries |
| `ledger.journal_lines` | Individual line items (double-entry) |
| `core.followups` | Postgres followups for workflow steps |

---

## 5. Tools Registry (33 tools)

### 5.1 Tool Categories

| Category | Tools |
|---|---|
| **Object** | `create_item`, `create_bom`, `add_bom_line`, `set_item_supplier`, `create_object`, `create_relation` |
| **Party** | `create_party`, `search_parties` |
| **Workflow** | `start_workflow`, `advance_workflow`, `amend_workflow`, `start_skill_workflow` |
| **Messaging** | `send_message`, `get_followups`, `get_messages` |
| **Ledger** | `get_ledger`, `get_assets`, `record_invoice`, `record_payment`, `record_pi` |
| **Approval** | `confirm_object`, `hil_approve_all`, `decide`, `list_pending` |
| **Query** | `search_objects`, `lookup_bom`, `check_stock`, `lookup_skill` |
| **System** | `hil_approve_all` |

### 5.2 Intent → Tool Mapping (MCP filtering)

| Intent | Tools Included |
|---|---|
| `purchase_request` | 15 tools — messaging, workflow, parties, ledger, BOM, stock |
| `bom_ingestion` | 9 tools — items, BOM creation, suppliers, stock |
| `object_discovery` | 4 tools — objects, relations, parties, search |
| `approval` | 5 tools — confirm, approve, advance, list, decide |
| `workflow` | 6 tools — start, advance, amend, followups, messaging |
| `ledger` | 4 tools — query, assets, invoice, payment |
| `general` | 12 tools — messaging, search, query, parties |
| `learning` | 2 tools — amend, lookup |

### 5.3 Key Tools Detail

| Tool | Mode | Description |
|---|---|---|
| `create_item` | write | Create production item (raw/wip/finished). Dedupes by SKU. Accepts `default_supplier`. |
| `create_bom` | write | Create BOM for an output item. Dedupes by active BOM. |
| `add_bom_line` | write | Add component line to BOM with quantity_per. Upserts. |
| `set_item_supplier` | write | Learn supplier association for an item. |
| `check_stock` | read | Query on-hand quantity from core.batches. |
| `search_parties` | read | Search vendors/customers by name (empty query = all). |
| `search_objects` | read | Fuzzy-search SQLite objects + Postgres items. |
| `lookup_bom` | read | Explode BOM to raw materials with quantities + supplier_name. |
| `send_message` | write | Send message to any persona or vendor inbox. |
| `start_workflow` | write | Start a workflow instance from a skill. |
| `advance_workflow` | write | Move workflow to next step, notify assignee. |
| `amend_workflow` | write | Propose a step change → HIL review → version bump. |
| `hil_approve_all` | write | Bulk HIL approval — amendments, objects, parties (hash-chained). |
| `decide` | write | Execute a decision point (threshold, delegation, approval gate). |
| `confirm_object` | write | HIL or Accounting confirms an object/party → promotes. |

---

## 6. MCP Protocol

### 6.1 Endpoint

```
POST /api/mcp
Content-Type: application/json
```

### 6.2 Methods

#### `list_tools`
Returns tools filtered by intent (instead of dumping all 33).
```json
{"method":"list_tools","params":{"intent":"purchase_request"}}
→ 15 tools (~2,200 tokens vs 4,600 for all 33)
```

#### `call_tool`
Proxies to kernel execute gate.
```json
{"method":"call_tool","params":{"name":"check_stock","arguments":{"sku":"MOTOR-500W"}}}
```

#### `list_resources`
Returns data resources by URI pattern:

| URI Pattern | Returns |
|---|---|
| `task://vendor.hil` | Route: → Ink (HIL) |
| `task://vendor.tax_id` | Route: → Priya (Accounting) |
| `task://purchase.source` | Route: → Pip (Procurement) |
| `task://purchase.commit` | Route: → Alex (CEO) |
| `skill://<name>` | Full skill steps + decision points |
| `followups://<person>` | Open tasks for a person |
| `trace://<n>` | Last N ReAct traces (replaces file logging) |
| `trace://<conversation_id>` | All traces for a conversation |
| `dsl://skills` | All skills with steps, versions |
| `dsl://decision_points` | All decision points |
| `dsl://active_workflows` | All active workflow instances |

### 6.3 Token Savings

| Before (all 33 tools) | After (MCP filtered) |
|---|---|
| ~4,600 tokens schemas | ~800-2,200 tokens (per intent) |
| ~1,700 tokens base prompt | ~1,700 tokens base prompt |
| **~6,300 total** | **~2,500-3,900 total** |

---

## 7. Workflow System

### 7.1 Skills

Skills are stored in SQLite with:
- `name`, `version`, `status` (proposed / approved / deprecated)
- `steps` — JSON array of `{ step, role, action }`
- `decision_points` — JSON array of decision rules
- `approved_by`, `created_at`

Current skills:
1. **New Object Approval** (v1 proposed) — 4 steps: requester → Ink (HIL) → Priya (Accounting) → system promote
2. **Purchase Procedure** (v4 approved) — 9 steps: requester → procurement → requester → CEO → CEO → accounting → warehouse → accounting → accounting

### 7.2 Workflow Instances

When a skill is started, an instance is created with a snapshot of the steps.
- `status`: active / done / cancelled
- `current_step`, `total_steps`, `assigned_to`
- `context` — JSON with items, vendors, quantities
- Steps are editable per-instance (amendments change the skill template)

### 7.3 Amendments

Users can propose step changes mid-workflow. Amendments are:
1. Created via `amend_workflow`
2. Reviewed by HIL (Ink)
3. On approval → skill version is bumped, steps updated
4. Recorded in `skill_versions` with diff

---

## 8. Procurement Flow (End-to-End)

```
Tom (Ops) → "need 100 scooters"
  → Pat checks BOM (lookup_bom)
  → Pat checks stock (check_stock)
  → Pat starts Purchase Procedure workflow
  → Step 1: Tom (requester) confirms specs
  → Step 2: Pip (procurement) — Pat pre-fills suppliers from default_supplier
      → Pip confirms → Pat sends RFQs to vendors
  → Step 3: Tom reviews quotes
  → Step 4: CEO reviews cash plan, approves commitment (decide)
  → Step 5: CEO creates PO
  → Step 6: Accounting confirms payment terms
  → Step 7: Warehouse receives goods, records batch
  → Step 8: Accounting matches invoice to PO
  → Step 9: Accounting processes payment
```

### 8.1 Supplier Routing

Each item has a `default_supplier_id` in `core.items`. When sourcing:
1. Pat checks `lookup_bom` which returns `supplier_name` for each component
2. Pat presents the pre-filled supplier plan to Pip
3. Pip confirms or changes
4. Pat sends RFQs to the correct vendors

### 8.2 Current Supplier Assignments

| Item | Supplier |
|---|---|
| MOTOR-500W (Hub Motor) | Bosch Inc |
| BATT-48V (Battery Pack) | Bosch Inc |
| BOLT-M8 (M8 Bolt) | Acme Metals |
| FRAME-01 (Steel Frame) | Acme Metals |
| WHEEL-10 (Wheel) | Continental Tires GmbH |

---

## 9. BOM System

### 9.1 Production BOM (Postgres)

The single BOM concept. Stored in `core.boms` + `core.bom_lines`:

```sql
core.boms (bom_id, output_item_id, version, status, created_at)
core.bom_lines (line_id, bom_id, component_item_id, quantity_per, uom)
core.items (item_id, sku, description, item_type, default_supplier_id)
```

Item types: `finished` (end product), `wip` (subassembly), `raw` (purchased material)

### 9.2 BOM Parser

`memory/bom-parser.js` converts indented text BOMs to explicit parent→child→qty rows.
Supports:
- Root line: `Name (SKU) — type`
- Indented children: `qty× Name (SKU) — type`
- Flat tagged: `BOM SKU: CHILD qty N`

The parser inserts the authoritative flat representation into the prompt as
`BOM (parsed, authoritative): ...` before the LLM sees it.

### 9.3 Example BOM: SCOOT-100 (Electric Scooter)

```
SCOOT-100 (finished)
├── BATT-48V (raw) from Bosch Inc ×1
├── MOTOR-500W (raw) from Bosch Inc ×1
├── SCOOT-FRAME (wip) ×1
│   ├── BOLT-M8 (raw) from Acme Metals ×4
│   └── FRAME-01 (raw) from Acme Metals ×1
└── WHEEL-10 (raw) from Continental Tires GmbH ×2
```

---

## 10. Accounting

### 10.1 Ledger

Double-entry accounting with hash-chained immutability:
- Every journal entry has debits = credits (per currency)
- Accounts: Cash (1000), AR (1100), Inventory (1200-1220), AP (2000), Revenue (4000), COGS (5000)
- Multi-currency support (USD, EUR)
- Trial balance groups by currency

### 10.2 Purchase-to-Pay Cycle

```
PO created → Goods receipt (Dr Inventory / Cr GRNI)
→ Invoice posted (Dr GRNI / Cr AP)
→ Payment posted (Dr AP / Cr Cash)
```

Price variances between PO and invoice are recorded.

### 10.3 Reversal

Financial documents and journal entries can be reversed. Stock movements are rejected
with a clear error (physical transactions can't be undone).

---

## 11. Decision Engine

### 11.1 Decision Points

Stored in SQLite with:
- `name`, `authority` (who decides)
- `mode`: `notify` (inform only), `must` (requires approval)
- `threshold_amount` — if exceeded, auto-escalate
- `cumulative_weekly_cap` — spending limit
- `conditions` — JSON rule conditions

### 11.2 Delegations

Temporary authority transfers (e.g., "CEO delegates to Accounting while on leave"):
- `delegate_from`, `delegate_to`, `decision_point_id`
- `start_date`, `end_date`
- Active delegations are checked during decision resolution

### 11.3 Approvals Register

Immutable, hash-chained:
- `payload_hash` — SHA-256 of the decision data
- `prev_hash` — previous approval's hash (or "GENESIS")
- `hash` — SHA-256(prev_hash + payload_hash + signature + decision + approvalId)
- `signature` — Ed25519 stub (key stub, algorithm, value)
- Every `hil_approve_all` call records an approval for each amendment, object, and party

---

## 12. HIL Gate

Nothing becomes "trusted" without human approval:

1. **New objects** (products/parts): discovered via conversation → `create_object` → pending →
   Ink (HIL) reviews → Priya (Accounting) assigns accounts → promoted to Postgres
2. **New vendors/customers**: `create_party` → pending → Ink (HIL) checks legitimacy →
   Priya (Accounting) validates tax_id → promoted
3. **Skill amendments**: proposed change → Ink (HIL) reviews → approved → version bump
4. **Bulk approval**: `hil_approve_all` — approves all pending amendments, objects, parties
   in one pass with hash-chained records

### 12.1 Completeness Enforcement

Before HIL approval, objects are checked for required fields:
- Objects: name, type, description, specs
- Parties: name, type, tax_id (for vendors)
- Incomplete entities are skipped with a report

---

## 13. Conversation Summary (Progressive Memory)

Every chat turn generates a structured summary that persists across the conversation:

```
created item: MOTOR-500W (500W Hub Motor) as raw
supplier set: MOTOR-500W → Bosch Inc
stock: BATT-48V = 0 (need to buy)
workflow 1e47248e started: Purchase Procedure step 1/9 → Tom Reyes
```

- Captures tool results (creates, suppliers, stock, workflows, messages)
- Merges with existing summary (last 6 lines max)
- Injected as `--- PREVIOUS CONTEXT ---` in the next prompt
- Cleared on new conversation or explicit reset

---

## 14. RAG / MCP Retrieval Loop

Three-tier retrieval that keeps prompts small:

| Tier | When | What | Size |
|---|---|---|---|
| **0** | Always | Identity + base rules | ~1,700 tokens |
| **1** | On intent (MCP) | Filtered tool schemas + matched skill steps | ~800-2,200 tokens |
| **2** | Mid-loop (tools) | `check_stock`, `lookup_bom`, `dsl://skills` on-demand | Variable |

The DSL server (`dsl://*` resources) replaces the hardcoded skill index injection.
Pat queries `dsl://skills` when it needs to discover capabilities instead of
carrying them in every prompt.

---

## 15. Pane Management

### 15.1 Workspace Layout

herdr workspace `wE` (pat_IA):
- **Tab t1**: Agents (architect, coder, cons_acc)
- **Tab t7**: Personas (8 CLI panes — pip, alex, tom, sam, lee, jane, priya, ink)
- **Tab t9**: Vendors (4 CLI panes — Acme, Bosch, Continental, Northwind on wE:pZ after removing Max)

### 15.2 Reset Button

Dashboard top-right: `↻ Reset` button that:
1. Clears conversations, messages, workflow_instances, amendments
2. Clears pending_parties, objects, object_specs, object_relations
3. Calls `scripts/restart-panes.sh` to restart all 12 panes

### 15.3 Paste Detection

CLI supports multi-line paste via debounce:
- Lines buffer for ~400ms after last input
- Empty lines are ignored (formatting, not submit signals)
- After debounce expires, buffer is submitted as one message
- Both `paste + wait` and `paste + Enter` work

---

## 16. Dashboard Features

| Tab | Content |
|---|---|
| **Ledger** | Trial balance, account balances (grouped by currency) |
| **Chart of Accounts** | Full COA with account codes |
| **Treasury** | Cash position and bank accounts |
| **Warehouse** | Stock movements and inventory |
| **Warehouse Structure** | Production BOM lookup (enter SKU → see tree) |
| **Documents** | Invoices, PIs, stock movements |
| **BOM** | Unified production BOM — list all products with BOMs, select to expand |
| **Pending** | Objects and parties awaiting approval |
| **Followups** | Overdue and open tasks |
| **Workflows** | Active workflow instances |
| **Amendments** | Proposed skill changes |  
| **Approvals** | Immutable, hash-chained approval register |
| **Pat** | Pat's activity feed |
| **Org Chart** | Reporting lines for routing |

---

## 17. Key Commands (CLI)

| Command | Action |
|---|---|
| `inbox` / `i` | Read messages |
| `send <person> <text>` | Send a message |
| `tasks` / `todo` | View open followups |
| `workflows` / `wf` | View active workflows |
| `start <skill>` | Start a workflow (falls back to Pat LLM if skill not found) |
| `skills` / `sk` | List available skills |
| `history` / `h` | View conversation history |
| `paste` | Enter multi-line paste mode |
| `exit` / `quit` | Disconnect |

---

## 18. Development Notes

### 18.1 Running

```bash
node server.js           # Backend on :4000
node pat-cli.js --name "Sam Okafor" --title "Warehouse Supervisor" --dept "Operations"
node pat-vendor-cli.js --name "Acme Metals"
```

### 18.2 Reset

```bash
# Via dashboard: click ↻ Reset button
# Via API:
curl -X POST http://localhost:4000/api/reset
# Via script:
bash scripts/restart-panes.sh
```

### 18.3 MCP Query Examples

```bash
# List tools for purchase intent
curl -X POST /api/mcp -d '{"method":"list_tools","params":{"intent":"purchase_request"}}'

# Get skill details
curl -X POST /api/mcp -d '{"method":"list_resources","params":{"uri":"skill://Purchase Procedure"}}'

# Get recent traces  
curl -X POST /api/mcp -d '{"method":"list_resources","params":{"uri":"trace://5"}}'

# Get all skills
curl -X POST /api/mcp -d '{"method":"list_resources","params":{"uri":"dsl://skills"}}'

# Route a task
curl -X POST /api/mcp -d '{"method":"list_resources","params":{"uri":"task://vendor.hil"}}'
```

### 18.4 Token Budget

| Component | Tokens |
|---|---|
| Base system prompt (rules) | ~1,700 |
| Context blocks | ~300 |
| Tool schemas (all 33) | ~4,600 |
| Tool schemas (filtered, purchase) | ~2,200 |
| Tool schemas (filtered, BOM) | ~1,000 |
| Conversation summary | ~200 |
| **Total per request (filtered)** | **~2,500-3,900** |
---

## 19. Costing & Compliance

### 19.1 Costing Methods

Items support three costing methods (`core.costing_method` enum):

| Method | Behavior |
|---|---|
| `fifo_lot` | First-in-first-out — consumes oldest batches first. Tracks per-batch consumption. |
| `weighted_average` | Running average — all batches contribute to a single average cost. No per-batch tracking. |
| `specific_identification` | Reserved for future use. Specific batch assignment. |

Default for new items: `weighted_average`.

### 19.2 Weighted Average Implementation

When a movement consumes a `weighted_average` item (server.js):
1. Calculate: `SUM(quantity_remaining × unit_cost) / SUM(quantity_remaining)` across all batches
2. Use the resulting average as the single unit cost for the entire movement
3. All batches are consumed proportionally with the same average cost

For `fifo_lot` items, batches are consumed oldest-first with individual batch costs tracked in `movement_batch_consumption`.

### 19.3 BOM Cost Roll-Up

The `/api/warehouse/bom/:item_id` endpoint now returns cost data:

```json
{
  "item": { "sku": "SCOOT-100", ... },
  "tree": {
    "sku": "SCOOT-100",
    "unit_cost": 0,
    "total_cost": 45.50,
    "children": [
      { "sku": "MOTOR-500W", "quantity_per": 1, "unit_cost": 25.00, "total_cost": 25.00 },
      { "sku": "BOLT-M8", "quantity_per": 4, "unit_cost": 0.50, "total_cost": 2.00 }
    ]
  },
  "cost_summary": {
    "material_cost": 45.50,
    "total_cost": 45.50,
    "note": "unit_cost from weighted-average batch value. labor_rate/overhead_rate are placeholders for absorption costing (IAS 2.14-15)."
  }
}
```

- `unit_cost`: weighted-average cost from batches (or 0 if no stock received)
- `total_cost`: `quantity_per × unit_cost` + sum of children's total_cost (subassembly roll-up)
- `cost_summary.material_cost`: total material cost for one unit of the finished good
- `labor_rate`, `overhead_rate`, `machine_hours`: placeholder null fields for future absorption costing

### 19.4 Compliance Status

| Standard | Requirement | Status |
|---|---|---|
| IAS 2.14-15 | Include purchase cost + direct labor + allocated overhead | ✅ Material cost rolled up. Labor/overhead placeholders added. |
| ASC 330 | Capitalize all direct + allocated costs | Partial — material tracked, labor/overhead pending |
| COSO / ISA 501 | Traceable cost roll-up audit trail | ✅ Hash-chained batch consumption tracked per movement |

### 19.5 Future Work

- [ ] Labor rate and overhead rate absorption (ProductionOrder schema)
- [ ] Specific identification costing code path
- [ ] Scrap factor in BOM cost calculation
- [ ] Cost center / dimension enforcement in tags
- [ ] Standard cost vs actual cost variance tracking

---

## 20. Delivery Terms & Learning

### 20.1 Incoterm Awareness

When vendors quote pricing, the terms of delivery affect total landed cost:

| Incoterm | Freight Included | Duty/Taxes | Risk Transfer |
|---|---|---|---|
| **EXW** (Ex Works) | No — buyer pays all transport | Buyer | At seller's premises |
| **FOB** (Free On Board) | To port of origin | Buyer | When goods pass ship's rail |
| **CIF** (Cost, Insurance, Freight) | To destination port | Seller | At destination port |
| **DDP** (Delivered Duty Paid) | Yes — all inclusive | Seller | At buyer's premises |

### 20.2 Learning Table: `vendor_terms`

Pat stores learned vendor term preferences in the SQLite `vendor_terms` table:

| Column | Description |
|---|---|
| `vendor_name` | Vendor company name |
| `item_sku` | Item SKU (optional, for item-specific terms) |
| `incoterm` | EXW, FOB, CIF, DDP, etc. |
| `freight_cost` | Known freight cost (if applicable) |
| `source` | 'learned', 'manual', or 'quoted' |
| `notes` | Free-text notes about delivery arrangements |

### 20.3 Learning Flow

1. Vendor quotes an item → Pat asks "What are the delivery terms?"
2. Vendor responds "EXW" → Pat records `{ vendor_name, incoterm: "EXW" }` in `vendor_terms`
3. Pat asks "What is the estimated freight cost to our warehouse?"
4. On next purchase from same vendor → Pat checks `vendor_terms`, sees EXW, automatically asks about freight

### 20.4 Workflow Finalization

When a workflow completes (all steps done), Pat announces:
> "Purchase finalized for [item] — total landed cost: $X"

This includes material cost + freight + any other costs captured.

---

## 21. Start / Stop

### 21.1 Stop everything

```bash
bash scripts/stop.sh
```

Kills the backend server + all CLI processes. **Panes stay open** (their shells remain),
so you can restart without recreating panes.

### 21.2 Start everything

```bash
bash scripts/start.sh
```

Starts the backend (if not already running) + all 12 panes (8 personas + 4 vendors).

### 21.3 Restart just the panes

```bash
bash scripts/restart-panes.sh
```

Kills CLI processes and restarts all panes. Used by the dashboard `↻ Reset` button.

### 21.4 Notes

- **Ctrl+C** only stops the process in the *current terminal*. It does NOT stop the
  server (if running elsewhere) or the herdr panes. Use `stop.sh` for a clean shutdown.
- **Never** send `exit` to a pane via `herdr pane run` — it closes the pane permanently.
  The scripts use `pkill` instead to kill CLI processes while keeping panes alive.
- Backend log: `/tmp/pat_server.log`

### 21.5 Pane ID Reference

| Pane | Service |
|---|---|
| `wE:pS` | Alex Morgan (CEO) |
| `wE:pV` | Tom Reyes (Operations) |
| `wE:pW` | Sam Okafor (Warehouse) |
| `wE:pX` | Lee Park (Production) |
| `wE:pT` | Jane Lee (Finance) |
| `wE:pY` | Priya Nair (Accounting) |
| `wE:p11` | Ink (HIL) |
| `wE:p0` | Pip (Procurement) |
| `wE:p13` | Acme Metals |
| `wE:p14` | Bosch Inc |
| `wE:p15` | Continental Tires GmbH |
| `wE:p16` | Northwind Co |

---

## 22. One-Pane Verification Gate

### 22.1 The Problem It Solves

Manual multi-segment data handling causes errors. The failure mode:

```
Person finds vendor in segment A → must remember it → carries it to segment B
→ loses track → wrong vendor / duplicate workflow / dropped item
```

Every manual hop between "segments" (steps, panes, contexts) is a chance to lose data.
This produced real bugs: duplicate workflows, incomplete supplier routing, items sent
to the wrong vendor.

### 22.2 The Principle

**The responsible person must never move data between segments.** Pat pre-assembles
everything into a single verification surface; the person only cross-checks and confirms.

```
Agent calls:  execute_sourcing_plan(workflow_id)
System does:  ├─ read workflow context (components + matched suppliers)
              ├─ group components by supplier
              ├─ dedup guard (skip vendors already RFQ'd for this workflow)
              ├─ send one RFQ per vendor, listing their items + quantities
              └─ return a sent/skipped summary
```

### 22.3 Tool: `execute_sourcing_plan`

| Field | Description |
|---|---|
| `workflow_id` | Workflow whose context holds `components:[{sku,qty,supplier}]` |
| `notes` | Optional extra instructions added to each RFQ |

Returns `{ rfqs_sent, sent[], skipped[], unassigned[] }`.

**Dedup guard**: before sending, it checks
`messages WHERE to_role = supplier AND linked_workflow_id = workflow`. If an RFQ already
went out for this workflow, it is skipped — so repeated confirmations never spam vendors.

### 22.4 What the Person Sees

ONE message on ONE pane:

```
Item: SCOOT-100 Electric Scooter ×100
Components:
  BATT-48V ×100 → Bosch Inc
  MOTOR-500W ×100 → Bosch Inc
  BOLT-M8 ×400 → Acme Metals
  FRAME-01 ×100 → Acme Metals
  WHEEL-10 ×200 → Continental Tires GmbH

Confirm these assignments, or tell me what to change.
```

They reply "confirmed" — no vendor lookup, no matching, no data movement.

### 22.5 Why This Matters for the Agent

This is **not** an agent-intelligence problem. Requirements already live in the workflow
context; the orchestration layer must carry them automatically. The agent decides
*which* action, the system guarantees *what data* flows. This keeps the LLM out of the
error-prone data-plumbing role entirely.
