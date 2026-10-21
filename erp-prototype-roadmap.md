# ERP Prototype Roadmap — Event-Sourced Accounting Core + "Pat" Workflow Copilot

## Core architecture decisions (confirmed)

- **Accounting core**: event-sourced. An immutable, append-only event log is the single source of truth; the ledger, trial balance, and reports are all *derived* views computed from that log (CQRS pattern), not separately maintained tables.
- **Chart of Accounts**: reference metadata, not hardcoded schema. Reports are declarative queries over the event log grouped by account/tag/period.
- **Tagging is smart, not rigid**: every event carries a flexible `tags` field (vendor, cost center, project, entity, department) rather than being locked into thousands of pre-built relational tables.
- **AI tagging**: LLM-based extraction + classification + confidence scoring, with human-in-the-loop (HIL) review for low-confidence or high-value items. Skill/RAG method, not model fine-tuning — the knowledge lives in retrievable data (chart of accounts, ontology), not in model weights.
- **Pat (mail copilot)**: a second, related system that sits on the enterprise email system, discovers real workflows (purchasing, quoting, aftersales, manufacturing, sales) as employees run them, verifies them conversationally, and — with HIL approval — promotes recurring patterns into reusable, versioned procedures. Two roles: **implementation** (discovery) and **operation** (execution/enforcement).
- **Ontology model**: Jobs, Objects, Data_objects, Procedures, People, and the Relations between them — modeled as a graph, not flat tables.
- **Skill self-improvement**: skills/procedures are versioned documents (propose → diff → HIL approve → promote), not model weights. This is a read-write reflective loop, not a training pipeline.

## Local prototype stack (MacBook)

| Concern | Tool | Why |
|---|---|---|
| Relational + tag queries | **PostgreSQL** (via Postgres.app) | JSONB + GIN indexes give fast tag containment queries; mature, no extra infra |
| Immutable ledger | **PostgreSQL** (separate DB) or SQLite | INSERT-only table + `prev_hash`/`hash` chain for tamper-evidence; no need for a dedicated event-native DB yet (KurrentDB) at prototype scale |
| Graph / ontology | **Neo4j Desktop (Community)** | Native Mac app, Cypher query language, built-in Browser for visualizing the ontology as you build it |

Reference points worth knowing about (not needed day one): KurrentDB (formerly EventStoreDB) for a production-grade event store; Memgraph as a faster Cypher-compatible graph DB with native vector search (BSL license, watch for commercial-use restrictions); Modern Treasury / Open Ledger as the closest existing commercial reference architectures for the accounting core; Celonis / Tekst as reference points for process-mining-from-conversation.

## 8-phase build roadmap

### Phase 1 — Environment & schema skeleton
Install Postgres.app, create two local databases: `core` (relational + tags) and `ledger` (immutable event log). In `core`, sketch your Chart of Accounts table and a `tags` JSONB column pattern with a GIN index. In `ledger`, create the events table with an INSERT-only trigger (reject UPDATE/DELETE) and a `prev_hash`/`hash` column for tamper-evidence. Get comfortable with psql or a GUI (TablePlus/Postico) before writing app code.

### Phase 2 — Event log core (accounting backbone)
Define your canonical event schema: `event_id`, `timestamp`, `source_ref`, `type`, `amount + currency`, debit/credit account pair, `tags` (JSONB), `status` (draft/validated/posted), `provenance`. Write a small script that inserts a handful of hand-crafted sample transactions (a purchase, a payment, an accrual) directly via SQL, and validate the hash chain works by tampering with a row and confirming it breaks.

### Phase 3 — Chart of Accounts & tagging model
Build the CoA as reference tables in `core` (account → group → type, with normal-balance rules for assets/liabilities/equity baked in as a constraint or lookup). Manually tag your sample events against this CoA to prove the relational link works before any AI is involved — this manual pass also becomes your first labeled dataset for later automated tagging.

### Phase 4 — Projections & smart reports
Write your first materialized view or query: a trial balance computed purely by grouping the event log by account and period. Then build 2–3 declarative report specs (GL detail, simple P&L) as parameterized SQL queries, not ad hoc strings — this is the seed of your "smart report" layer. Confirm debits and credits net to zero before trusting any output.

### Phase 5 — AI tagging layer (single source type first)
Pick one narrow input type (e.g. vendor invoices via email or manual upload) and build the extraction → classification → confidence pipeline: LLM extracts fields, classifies against your real CoA, gets a confidence score, and routes low-confidence items to a simple review queue (even a basic script or spreadsheet is fine at this stage). Log every correction — this becomes training data for your skill library later.

### Phase 6 — Graph ontology stand-up
Install Neo4j Desktop and model your first ontology slice: Person, Object, Procedure, Job nodes with a handful of real relationship types (initiates, approves, is_step_of). Manually create nodes/edges for one real procedure (e.g. a purchase request) to prove the model shape before automating anything. This graph will later be what Pat retrieves from during workflow discovery.

### Phase 7 — Pat prototype: passive observation only
Build the simplest possible version of Pat: feed it a handful of real or synthetic email threads and have it extract candidate events (actor, activity, timestamp, case_id guess) into a process-mining-style log. Don't attempt live verification or HIL promotion yet — just prove you can turn messy email threads into a structured event sequence, since case correlation (which emails belong to the same "case") is the hardest part and worth isolating early.

### Phase 8 — Skill library scaffolding
Set up the versioned skill/procedure document pattern: each discovered procedure becomes a markdown/JSON file with a version number, a status (proposed/approved), and a diff against the prior version. Wire a minimal approval step (even a manual CLI command) so a human must promote a proposed procedure before it's "trusted." This is the seed of the self-improvement loop — don't over-build it, just get the read/write/approve mechanics working.

## Sequencing notes

- **Phases 1–4 are pure Postgres**, no AI, no agents — get the accounting core provably correct by hand first.
- **Phase 5 comes before 6–8 on purpose**: build the AI tagging loop against your own accounting data first, where correctness is checkable (debits/credits balance or they don't) — safer ground to learn the extraction/confidence/review pattern than jumping into ambiguous workflow discovery.
- **Phase 7 is isolated as observation-only** deliberately: case correlation is the hardest unsolved problem in the whole plan, so prove it standalone before layering live verification and HIL promotion on top.
- **Phase 8 is intentionally minimal**: get the propose → diff → approve mechanics working with dummy data before worrying about the model actually improving skills well.

**Rough time expectation for a solo prototype**: Phases 1–4 are a few days to a week if you already know SQL. Phase 5 is where most real time goes — a week or two of iterating on extraction/classification quality. Phases 6–8 are a few days each for a thin vertical slice, not production quality. Avoid heavy parallelization — each phase's output is what the next phase tests against.
