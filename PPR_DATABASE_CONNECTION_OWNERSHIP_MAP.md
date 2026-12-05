# PPR database connection ownership map

Read-only. Confidence: **O** observed · **T** tested · **RV** runtime-verified · **D** documented · **I** inferred · **U** unknown.

## 1. PostgreSQL connections

| # | Component | Creation site | Pool impl | DB / schemas | Transactions | Commit/rollback owner | Retry | Lifecycle | Tenant context | Migrations |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Node API (`server.js`, port 4000) | `new Pool({connectionString: DATABASE_URL \|\| "postgres://localhost/core"})` `server.js:34` | `pg.Pool` (library) | `core`, `ledger` | `ledger/posting.js:319` `conn = target.connect()`; `BEGIN :321 / COMMIT :323 / ROLLBACK :326`; second path `:758-772` | **the caller** of `postTransaction` | none (no `40001`/`40P01` retry) **O** | `pool.end()` in `shutdown()` `server.js:4105` | none at connection level; per-call scope only in Rust paths | SQLite only via `migrations/index.js`; **no PG migration runner** |
| 2 | Rust API (`patia-api`, service on 4100) | `Pool::new(dsn)` `main.rs:53`; hand-rolled pool `server.rs:41-102`, `Client::connect` at `:62` | **custom** (`idle: Mutex<Vec<Client>>`) | `core`, `ledger`, `platform` (where present) | `pool.with(...)` wraps `apply_scoped` etc. (`:462,474,481`) | `apply_scoped` (M15: commits) | none explicit | no signal handling in `main.rs` · **O** | `ResolvedContext` → `OperationScope` → `set_scope` (`SET LOCAL`) | none |
| 3 | Context resolution inside API | `Database::connect(self.pool.dsn())` `server.rs:153,355,394` | **extra dedicated connection per request context** | `platform` | `scoped.rs:130` | that closure | none | per request | yes — `SET LOCAL patia.tenant_id` | none |
| 4 | Accounting CLI (`patia-accounting`) | `postgres::Client::connect` `main.rs:30` | none (single client) | `core`, `ledger` | `posting.rs:173,183,190`; `stock.rs:58` | each function | none | process exit | `apply()` derives from env, fails closed · **O** | none |
| 5 | Retrieval indexer / jobs | own client in `crates/patia-retrieval/src/jobs.rs` | custom lease loop (`FOR UPDATE SKIP LOCKED`) | `rag`, `platform.event_outbox` | per job | job runner | lease expiry | long-running loop | explicit tenant/org on work items | none |
| 6 | Diagnostics/reconcile (Node) | `documents/index-reconcile.js` own client; `BEGIN :112/171`, `COMMIT :117/179/202`, `ROLLBACK :137/206` | none | PG index tables | scoped per document | recognizer | idempotent by key | service lifecycle (`unref`) | producer reads tenant/org | none |
| 7 | RAG context (Node) | `documents/rag-context.js:49 BEGIN` | none | `rag` | per query | caller | n/a | request | via filters | none |
| 8 | Tests / CI | `scripts/ci-postgres.sh`, `pg-runtime-check.sh`, `ci-eval.sh`, Rust test harnesses | n/a | throwaway clusters | n/a | n/a | n/a | ephemeral | n/a | **these are the only things that apply `schema.sql`** (`ci-postgres.sh:53-55`, `ci-eval.sh:40`, `pg-runtime-check.sh:5`) |

**There is no connection registry.** `documents/PPR_RECOVERY_CAPABILITY_MAP.md` records the same finding · **D/O**.

## 2. SQLite connections

| Component | Site | DB file | Owns | Notes |
|---|---|---|---|---|
| Node API | `new Database(path.join(__dirname,"pat.db"))` `server.js:50` | `./pat.db` | settings, documents/xdocs, claims, HIL, mail log, hs register, sessions, people/credentials | single shared handle, closed in `shutdown()` `server.js:4109` · **O** |
| `settings/jurisdiction.js` | `db(pat)` `:57` | same | `platform_settings` + history | jurisdiction lives here (ES) · **O** |
| `security/people.js`, `tax/rates.js` | `db(pat)` | same | people/permissions, tax rates | **O** |
| House secretary | `hs_trace`, `hs_register` | same | audit chain (JSON.stringify hash) | **O** |
| 13 scripts (`set-jurisdiction`, `presumption-cycles`, `eval-retrieval`, …) | own `new Database` | same | read/write | **O** |
| `var/pat.db` | **0 bytes** | — | nothing | legacy path · **O** |

**`documents/xdocs.js` uses SQLite 18× (`prepare(`) and PostgreSQL 0× (`pool.query`).** The entire document/Xdoc
layer is SQLite; only *posting* is PostgreSQL · **O**. This is the single largest cross-database boundary in the system.

## 3. Migration responsibility

| Store | Runner | Where invoked | Gap |
|---|---|---|---|
| SQLite | `migrations/index.js` (one transaction per migration, `:36-41`) | `server.js:3747` `documents.setup({migrate:true})`, plus a legacy inline migration at `:203` | two initialisation paths exist |
| PostgreSQL | **none in production** | only `scripts/ci-postgres.sh:53`, `ci-eval.sh:40`, `pg-runtime-check.sh:5` | live DB is therefore at an arbitrary older schema (verified: no `platform` schema, no `ledger.chain`, no `uq_events_source_ref_type`) · **O/RV** |

## 4. Assessment

Independent pools are normal in a modular system; **the defect is not the number of pools. It is that no component owns
schema/migration for PostgreSQL, and that transaction ownership changes per path.** Two owners (Node posting, Rust
`apply_scoped`) can perform the same business operation, and one of them (`reversal`) still runs in JS even in
`PAT_LEDGER_CORE=rust` mode (`ledger/core.js:155`) · **O**.
