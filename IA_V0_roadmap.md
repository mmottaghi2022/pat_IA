# Pat ERP — IA V0 Roadmap (Multi-Agent, Memory, RAG, MCP)

> Contract for the next phase. Builds on the event-sourced accounting core and the
> workflow-learning loop already in `server.js` / `pat-ai.js` / `pat.db`.
> This document is the source of truth for V0. When a design question comes up,
> answer it here first, then code.

---

## 1. Where we are today (V0 baseline)

Already built and stable:

| Layer | What exists | Where |
|---|---|---|
| Accounting core | Event-sourced ledger (hash chain, double-entry, immutability), warehouse, multi-currency, invoice/payment posting, PI (non-posting) | `schema.sql`, `server.js` |
| Workflow | Skills with steps, workflow instances (editable step snapshot), amendments, HIL approval → version bump | SQLite `pat.db` |
| Decision engine | Decision points (thresholds), delegation (day-off), cumulative weekly caps, **immutable approvals register** (hash-chained), signature stubs | SQLite `pat.db` |
| Copilot | 23 tools via OpenAI function-calling, **single-pass** loop | `pat-ai.js`, `server.js` |
| Panes | 9 personas + 3 vendors, message polling, `tasks`/`workflows`/`inbox` commands | `pat-cli.js`, `pat-vendor-cli.js` |

**Known gap (the thing V0 fixes):** Pat's loop is **single-pass** — one LLM call, execute
tools, hand-built summary. It cannot *list → decide → act*, which is why "all confirmed"
sometimes ends in `get_followups`. Memory is written but not **retrieved**; feedback is
recorded but not **surfaced**.

---

## 2. Non-negotiables (carried forward, never waived)

1. **Immutability** — ledger events, approvals, traces, and skill versions are
   append-only and hash-chained. Corrections are new events, never UPDATE/DELETE.
2. **Double-entry** — every ledger event nets to zero, per currency.
3. **HIL gate** — nothing becomes "trusted" (a skill, a route, a decision-point rule)
   without a human (Ink/CEO/Accounting) approving. This is the learning gate.
4. **Signature identity** — every decision carries a signer + key stub; the security
   engine validates later without a schema change.
5. **CQRS** — balances, on-hand, and reports are derived views, never mutable tables.
6. **Skills are data, not code** — procedures, routes, thresholds, and delegations are
   editable records promoted through HIL, never hardcoded.
7. **One query kernel** — no LLM agent ever writes SQL or touches the DBs directly.
   Every data access is a `{tool, args}` call through the kernel (see §3.5).

---

## 3. Target architecture — four layers on one gate

```
┌──────────────────────────────────────────────────────────────────┐
│ L4  MCP tool registry   standardized tools/resources/prompts     │
├──────────────────────────────────────────────────────────────────┤
│ L3  Memory + feedback  episodic traces · skill versions ·        │
│                        decision outcomes · consolidated notes    │
├──────────────────────────────────────────────────────────────────┤
│ L2  Retriever (RAG)    pull relevant context per turn: skill+   │
│                        version, similar instances, decision      │
│                        points, open tasks, precedents            │
├──────────────────────────────────────────────────────────────────┤
│ L1  Agent loop (ReAct) plan → act → observe → reflect → … → done │
├──────────────────────────────────────────────────────────────────┤
│ L0  QUERY KERNEL       the single gate: every tool call passes   │
│                        through it — no raw SQL from any agent    │
└──────────────────────────────────────────────────────────────────┘
```

### Intake pipeline (before the loop, all deterministic)

When a message arrives, the LLM is the **last** thing that runs, not the first:

```
raw message
   │
   ▼
[Router]    classify intent + extract entities (objects/parties/persons/quantities)
            — deterministic: SQL match against objects/parties/persons/skills
   │  produces the ENVELOPE { intent, entities, quantities, confidence }
   ▼
[Retriever] fetch exactly what the envelope needs: matched skill + decision points,
            entity completeness bundles, precedents, open tasks
   │  produces the CONTEXT PACKET
   ▼
[Assembly]  system prompt (rules) + context packet + relevant tools
   │
   ▼
[Pat/LLM]   ReAct loop — reasons over the packet and acts
```

The **first response to Pat** is this packet: rules + envelope + context + tools. The
LLM never chooses its own context — that would be circular and poisonable. Entity
matching is a DB lookup (SQL), not a language task, so it stays in the kernel.

### L0 — Query Kernel (data-access gate)

Every LLM call — today's Pat, future sub-agents, external MCP agents — goes through ONE
gate. An agent never constructs SQL or queries the DBs directly; it only emits
`{ tool, args }` against the registry, and the kernel executes.

```
LLM (any agent) → Tool Registry (schema + agent_scope) → Query Kernel → DBs
```

The kernel enforces:

1. **No raw SQL** — SQL lives in the kernel only; the LLM picks a tool + JSON args.
2. **Parameterized queries** — LLM output is bound as parameters, never string-interpolated.
3. **Read/write split** — `get_*` tools vs `post/approve/decide` tools carry distinct policy.
4. **Agent scope** — each agent may call only its `agent_scope` subset of tools.
5. **Persona authority** — HIL personas hold specific powers (Ink approves amendments,
   Priya accounting_approves); the kernel checks caller role + signature stub.
6. **Immutability** — ledger / approvals / traces / skill_versions are append-only; no
   UPDATE/DELETE is ever exposed to an LLM.
7. **Validation + trace** — args validated against JSON schema; every call logged to
   `pat_traces`; every mutation hash-chained.

Today `executeTool` is a proto-kernel (one switch statement). V0.0 formalizes it.

### L1 — Agent loop (ReAct)

Replace the single-pass handler with a bounded loop:

```
turn = 0
messages = [system + retrieved context, …history, user message]
while turn < MAX_ITER (default 5):
    response = llm(messages, tools)
    if no tool_calls: final = response.content; break
    for each tool_call:
        result = execute(tool_call)          # from the L4 registry
        append assistant(tool_call) + tool(result) to messages
        record trace (phase=act/observe)
    turn += 1
```

- `MAX_ITER` guard prevents runaway loops; on exhaustion, return the last observation.
- The **final** LLM turn writes the natural-language summary (removes the hand-built
  summary block that misrenders tools today).
- Every iteration is written to `pat_traces` (L3).

### L2 — Retriever (RAG over structured memory)

`buildContext(persona, message)` assembles **only** what's relevant, not the whole DB:

1. **Route** — classify intent (purchase / decision / HIL-review / chat / query).
2. **Pull** (SQL):
   - matched skill + its decision points + delegation + cumulative limits
   - active workflow instance for the same item/vendor (dedupe)
   - last N decisions on the relevant decision point (precedents + cap status)
   - persona's open followups
   - chart-of-accounts + recent ledger events (if money-related)
3. **Attach a data completeness bundle** (see §L2.1) for any entity being worked on.
4. **Trim/rank** — keep the top N blocks by relevance (no embedding yet).
5. **Inject** as a compact `--- CONTEXT ---` block.

This is RAG in spirit; the "documents" are our structured tables, so **no vector DB in
V0**. The schema is left *embedding-ready* (see §5) so vector search can be added later
without migration.

### L2.1 — Data completeness bundles (the "what's still missing" contract)

For every entity Pat is creating/editing, the retriever computes a **structured diff**
against that entity type's schema — so the LLM knows exactly what data is required and
what's missing before it may hand the entity to the next step.

```json
{
  "entity_type": "object",
  "entity_id": "…",
  "name": "Headlight Socket",
  "schema": {
    "core_required": ["name", "object_type", "uom", "costing_method"],
    "required_before_hil": ["sku", "specs"],
    "required_before_promote": ["inventory_account", "cogs_account"],
    "optional": ["reorder_point", "safety_stock"]
  },
  "state": { "name": "Headlight Socket", "object_type": "part", "sku": null, "uom": "EA", "specs": [] },
  "completeness": {
    "filled": ["name", "object_type", "uom"],
    "missing_for_hil": ["sku", "specs"],
    "missing_for_promote": ["sku", "specs", "inventory_account", "cogs_account"],
    "next_required": "specs — before HIL review",
    "blocked": true
  }
}
```

Two consumers of the same diff:

1. **Informational** — the LLM reads `missing_for_hil` and collects the data first.
2. **Enforced** — the kernel rejects `advance_workflow` / `create_followup` / promotion
   on an entity whose required fields are incomplete (a wrong LLM can't assign a task
   to a half-filled object).

The schemas themselves are **data, not code**: a `data_schemas` table (or JSON module)
sourced from `operations-schema.md`, so adding a required field is a HIL-approved edit,
not a code change.

### L3 — Memory + feedback

Three memory types, each with a home:

| Type | Purpose | Table |
|---|---|---|
| **Working** | the loop's message stack + current plan (ephemeral) | in-process |
| **Episodic** | every plan/act/observe step, immutable | `pat_traces` |
| **Procedural** | how to do things (skills) with immutable history | `skills` + `skill_versions` |
| **Semantic** | what things are (CoA, objects, parties, ontology) | existing core tables |
| **Feedback** | decision → outcome ("CEO postponed: cash") | `decision_outcomes` |

The **learning loop**, end to end:

```
observe   → trace written (L3)
deviate   → participant does something different → amend_workflow (proposed)
HIL gate  → Ink approves → skill_versions row + version bump (L3)
retrieve  → next run pulls the new version + precedents (L2)
consolidate → (offline) memory agent scans traces → proposes new skills/amendments
```

### L4 — MCP tool registry

One **single source of truth** for tools — consumed by both function-calling (today) and
MCP (soon). We adopt the MCP *shape* now (name, description, JSON schema, agent scope),
and expose it as a real MCP server when external tools/agents arrive.

- **Tools** → the existing 23 actions (`send_message`, `decide`, `amend_workflow`, …).
- **Resources** → read-only views: skills, decision points, CoA, approvals, parties.
- **Prompts** → persona templates + workflow-step templates.

Rationale: adopting MCP now means future agents (or a second model provider, or external
connectors) discover the same tools through one interface, instead of us re-wiring
function-calling per provider.

---

## 4. Multi-agent orchestration

Start **small** — one coordinator per persona pane — and split only when the single
agent demonstrably needs it.

```
persona pane
   │
   ▼
Coordinator (Pat)   ← owns conversation, loop, router, planner (L1+L2)
   │
   ├─ Executor      ← runs tools from the registry (L4)   [split later]
   ├─ Critic        ← self-check before HIL               [reflection step first]
   └─ Memory agent  ← retrieval (L2) + offline consolidation (L3)
   │
   ▼
HIL (humans: Ink, Priya, CEO, …)  ← approval gates with signature keys (NOT LLM agents)
```

Phase rule:

- **V0.1–V0.4**: one Coordinator (router + planner + reflection inline) + shared
  retriever + shared tool registry. No separate LLM processes.
- **V0.5+**: promote `Executor`, `Critic`, `Memory` to distinct sub-agents (own system
  prompts + tool subsets) **only** where the traces show the single agent failing.

The herd (architect / coder / cons_acc) already exists at the pi level and stays
orthogonal to this — it reviews *code*, not runtime decisions.

---

## 5. Data model additions (SQLite `pat.db`, all append-only)

### 5.1 `skill_versions` — immutable skill history

Today `skills` overwrites steps on each bump and keeps only the latest. Add:

```sql
CREATE TABLE IF NOT EXISTS skill_versions (
  version_id   TEXT PRIMARY KEY,
  skill_id     TEXT NOT NULL REFERENCES skills(skill_id),
  version      INTEGER NOT NULL,
  steps        TEXT NOT NULL,          -- JSON
  decision_points TEXT,                -- JSON snapshot
  diff         TEXT,                   -- JSON {from_version, added, removed, changed}
  status       TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('proposed','approved','deprecated')),
  approved_by  TEXT,
  prev_hash    TEXT,
  hash         TEXT,
  created_at   TEXT DEFAULT (datetime('now')),
  UNIQUE(skill_id, version)
);
```

Every `approve_amendment` / `hil_approve_all` writes a `skill_versions` row before
bumping `skills.version`. The `diff` is what the retriever shows as "this changed since
you last did it".

### 5.2 `pat_traces` — episodic memory (immutable, hash-chained)

```sql
CREATE TABLE IF NOT EXISTS pat_traces (
  trace_id       TEXT PRIMARY KEY,
  conversation_id TEXT,
  persona        TEXT,
  workflow_instance_id TEXT,
  iteration      INTEGER,       -- loop turn
  phase          TEXT,          -- route|plan|act|observe|reflect|final
  content        TEXT,          -- thought / tool name / observation
  tool_name      TEXT,
  tool_args      TEXT,          -- JSON
  tool_result    TEXT,          -- JSON
  model          TEXT,
  tokens_in      INTEGER,
  tokens_out     INTEGER,
  prev_hash      TEXT,
  hash           TEXT,
  created_at     TEXT DEFAULT (datetime('now'))
);
```

The trace log is the agent's **diary** and the raw material for consolidation and audit.

### 5.3 `decision_outcomes` — feedback memory

`approvals` records *that* a decision happened (immutable). Outcomes record *what
happened next*:

```sql
CREATE TABLE IF NOT EXISTS decision_outcomes (
  outcome_id     TEXT PRIMARY KEY,
  approval_id    TEXT,          -- link to the signed decision
  workflow_instance_id TEXT,
  decision_point_id TEXT,
  result         TEXT NOT NULL, -- proceeded | postponed | rejected | modified
  reason         TEXT,          -- e.g. "CEO postponed: cash plan"
  amount         NUMERIC,
  recorded_by    TEXT,
  created_at     TEXT DEFAULT (datetime('now'))
);
```

The retriever turns these into precedents: *"3 of the last 4 purchase commitments
> $1,000 were postponed by the CEO for cash planning."*

### 5.4 `agent_memories` — consolidated notes (embedding-ready)

```sql
CREATE TABLE IF NOT EXISTS agent_memories (
  memory_id   TEXT PRIMARY KEY,
  agent       TEXT,              -- which persona/agent owns it
  category    TEXT,              -- precedent | preference | fact | procedure
  content     TEXT NOT NULL,
  source_trace_ids TEXT,         -- JSON array, provenance
  embedding   TEXT,              -- reserved for future vector search
  created_at  TEXT DEFAULT (datetime('now')),
  updated_at  TEXT DEFAULT (datetime('now'))
);
```

### 5.5 `tool_registry` — MCP-shaped catalog

```sql
CREATE TABLE IF NOT EXISTS tool_registry (
  tool_name   TEXT PRIMARY KEY,
  description TEXT,
  parameters  TEXT,              -- JSON schema
  agent_scope TEXT,              -- '*' | coordinator | executor | memory
  enabled     INTEGER NOT NULL DEFAULT 1,
  source      TEXT NOT NULL DEFAULT 'internal'   -- internal | mcp
);
```

Seeded from the existing 23 tools; both the function-calling schemas and (later) the MCP
server read from here. One registry, no drift.

---

## 6. RAG — what "retrieval" means here

- **Phase A (V0.2, now):** structured SQL retrieval (§L2). No embeddings.
- **Phase B (V0.6, later):** add embeddings for unstructured text (free-text specs,
  message bodies, email) and do **hybrid** search (SQL filters + vector similarity).
  `agent_memories.embedding` and a `chunks` table are the seam — no migration needed.

Deliberate choice: our knowledge is *already* structured (CoA, skills, decisions), so a
vector store would be premature complexity. We build the retriever, not the vector DB.

---

## 7. MCP — what "adopt now" means

We adopt the **shape**, not yet the wire protocol:

1. Centralize all tools into `tool_registry` (single source of truth).
2. Refactor `executeTool` to read from the registry (keep behavior identical).
3. Expose a thin `mcp/` module describing tools + resources + prompts in MCP's JSON
   format, disabled by default behind a flag.
4. When a real consumer appears (second provider, external connector, sub-agent fleet),
   flip on a minimal MCP server over stdio/HTTP that serves the same registry.

Net effect: we never re-write the tool schemas again; future agents inherit them.

---

## 8. Phases / milestones

| Phase | Deliverable | Exit criterion | Status |
|---|---|---|---|
| **V0.0** | Query Kernel (L0) + tool registry (L4) — `executeTool` becomes the kernel: schema validation, agent_scope, read/write policy, trace hook | all 23 tools still work via function-calling; no raw SQL anywhere outside the kernel | ✅ done |
| **V0.1** | ReAct loop (L1) + `pat_traces` (L3) | multi-step request completes; trace log hash-chain intact | ✅ done |
| **V0.2** | Router (intent+entities) + Retriever `buildContext` (L2) + data completeness bundles (L2.1) | context packet contains matched skill + precedents + open tasks + entity completeness diff; envelope produced deterministically before the loop | ✅ done |
| **V0.3** | `skill_versions` history + diffs (L3) | every approval writes a version row; retriever shows "since last time" | ✅ done |
| **V0.4** | `decision_outcomes` feedback memory (L3) | precedents surface in context for a repeat decision | ✅ done |
| **V0.5** | Multi-agent split: Executor / Critic / Memory (L4) | only where traces show the single agent failing | ⏸ deferred (see test results) |
| **V0.6** | Hybrid vector RAG (L2 optional) | unstructured text retrievable; no schema migration | later |

Each phase ships independently and does not break the panes or the ledger.

---

## 8.5 Test results (gathered before deciding V0.5)

Ran a battery against the live system on V0.0–V0.4. Findings drive the next step.

| Test | Result |
|---|---|
| Router intent classification (6 messages) | **6/6 correct** (purchase / hil_review / query / workflow / ledger / chat) |
| Entity extraction (word-boundary) | Headlight Socket + Bosch Inc + Pip + qty 500, no false "LED Tail Light" |
| Completeness bundle | Headlight Socket → `missing_for_hil: ["specs"]`, `blocked: true` |
| Decision engine — threshold | $850 → notify/accounting; $5000 → must/ceo |
| Decision engine — cumulative cap | 11×$850 then 12th escalates to must/ceo (`overLimit: true`) |
| ReAct loop — "all confirmed" (historically failed) | now calls `hil_approve_all`, clean reply |
| ReAct loop iterations | stable at 2 passes (plan→act, plan→final) per single-tool request |
| Trace chain | intact (14 traces, hash linkage unbroken) |
| Ledger | USD 0.0 / EUR 0.0 — untouched by all tests |

**Requisites/demands the data reveals:**

1. The single Coordinator (router + retriever + ReAct loop + kernel) handles the tested
   multi-step cases correctly — **no evidence yet that V0.5 (multi-agent split) is needed.**
2. The completeness bundle is currently **informational only** — the LLM reads
   `missing_for_hil` but the kernel does **not** enforce it. That is a real gap:
   a wrong LLM can still `advance_workflow` / `create_followup` on an incomplete entity.
3. Therefore the next slice should be **V0.2.1 — enforce completeness in the kernel**
   (the "Enforced" half of §L2.1), not V0.5.

**Decision:** defer V0.5; next slice = V0.2.1 (kernel rejects advancing/promoting an
entity whose required fields are incomplete).

**V0.2.1 — enforce completeness in the kernel** — ✅ done.
`confirm_object` rejects `hil_approved` on `missing_for_hil` and `accounting_approved` on
`missing_for_promote` (clear "Blocked — missing: …" error, no approval/promotion);
`hil_approve_all` skips incomplete entities into `skipped_incomplete[]`. Added
`objectCompleteness()` / `partyCompleteness()` helpers. Verified: Headlight Socket
(`missing_for_hil: ["specs"]`, `blocked: true`) would now be rejected at the gate.

---

## 9. File map (intended)

```
pat_IA/
├── server.js            # routes + posting engine + decision engine (current)
├── pat-ai.js            # LLM client → becomes the ReAct loop (L1)
├── kernel/              # NEW: Query Kernel (L0) — the ONLY place SQL lives
│   ├── registry.js      #     tool catalog + JSON schemas + agent_scope
│   └── execute.js       #     validation + parameterization + trace hook
├── tools/               # NEW: tool implementations (called by the kernel)
├── memory/              # NEW: traces, outcomes, retriever (L2+L3)
│   ├── retriever.js
│   ├── traces.js
│   └── consolidate.js
├── mcp/                 # NEW: MCP-shaped tool/resource/prompt definitions (L4)
├── pat-cli.js           # persona panes (message/task polling)
├── pat-vendor-cli.js    # vendor panes (inbox/reply/send/pi)
├── schema.sql / seed.sql# Postgres core (unchanged)
├── pat.db               # SQLite (skills, workflows, decisions, memory)
└── IA_V0_roadmap.md     # this file — the contract
```

---

## 10. Definition of done for V0

- A multi-step instruction ("ask warehouse + accounting, then tell the vendor")
  completes end-to-end in one chat turn through the loop — no `get_followups` detour.
- Every decision, tool call, and outcome is traceable via `pat_traces` + `approvals`
  + `decision_outcomes`, all hash-chained and append-only.
- A workflow that deviates gets amended → HIL-approved → `skill_versions` bumped →
  retrieved on the next run.
- Tools live in one registry; the MCP shape is ready to serve without a rewrite.
- The ledger still nets to zero per currency, always.
