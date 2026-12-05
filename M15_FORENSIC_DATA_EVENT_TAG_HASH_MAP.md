# M15 forensic map — data model, event identity, data tags, hash dependencies, actual tooling

**READ-ONLY investigation.** No code, schema, migration, test, configuration, database or document was modified. No
migration, seed, posting, repair or recovery was run. Nothing committed, pushed, or reset.

Date of inspection: current working tree, branch `m12-p0a-isolation`, HEAD `9701654`, 21 working-tree entries.

---

## 0. Headline findings (the five that change how M15.2 must be reasoned about)

1. **Three different schema realities coexist.** `schema.sql` (declared canonical), the **live `core` database**
   (older, partially migrated), and the **disposable test clusters** (schema.sql + proposed 011). Statements about
   "the schema" are only true relative to one of them.
2. **The unique index that blocks partial receipts does not exist in the live database.** Live `ledger.events` has
   **only** `events_pkey`; `uq_events_source_ref_type` is in `schema.sql:95` and in test clusters, not live.
3. **The live ledger is unchained.** Live has `compute_event_hash()` + trigger `trg_compute_event_hash` writing
   `ledger.events.prev_hash/hash`; there is **no `ledger.chain` table, no `append_chain()`, no `verify_chain()`**. The
   authoritative chain described in `schema.sql` is not deployed.
4. **`source_ref` is inside the ledger content hash; tags are not.** `ledger.compute_event_hash` hashes
   `event_id, event_type, source_ref, created_by, event_timestamp` + entry lines. `tags`, `description`, `status` and
   `confidence` are **outside** every ledger hash.
5. **There are five independent canonical-JSON/chain implementations** (three JS, two Rust) plus one chain that uses
   bare `JSON.stringify`. Rust and JS agree today by comment and by `BTreeMap` ordering, not by a shared definition.

---

## 1. Environment and genuinely available tooling

| Item | Verified value |
|---|---|
| Repo root | `/Users/mehdimottaghi/projects/pat_IA` |
| Branch / HEAD | `m12-p0a-isolation` / `9701654` |
| Upstream | **none configured** (`git rev-list @{upstream}` → "no upstream configured") — cannot compute ahead/behind |
| Working tree | 21 entries (modified/untracked); **not** reset, not stashed |
| Node | v22.23.2 |
| Cargo | 1.100.1 |
| PostgreSQL | 18.6 (Postgres.app), reachable on `127.0.0.1:5432` |
| SQLite | 3.54.0 |
| Databases visible | `postgres`, `mehdimottaghi`, `core`, `eos_v13`, and an unrelated `core` on port 58355 |

**Tools I actually used (all read-only in this task):**

| Capability | Mechanism | Mutating? |
|---|---|---|
| File read | `read` tool | no |
| Shell | `bash` | **yes in principle** — used only for `git status/log/rev-parse`, `grep`, `sed`, `find`, `wc`, version probes |
| PostgreSQL inspection | `psql -h 127.0.0.1 -d core -tAc "SELECT …"` (information_schema, pg_constraint, pg_proc, pg_trigger, counts) | no (SELECT only) |
| SQLite inspection | `sqlite3 pat.db "SELECT …"` | no |
| HTTP probe | `curl` (health endpoints) | no |

**Not available / not verified:** no MCP server was found or used; no database migration runner was invoked; no agent
"skill" is an executable tool (skills are Markdown instructions). I did **not** use `psql` against the live DB with any
write statement, and did not run `cargo`, `npm`, `node scripts/*` in this task.

---

## 2. Persistence inventory

| Store | Actual location | Purpose | Authoritative for | Schema source | Runtime consumers |
|---|---|---|---|---|---|
| PostgreSQL `core` | `127.0.0.1:5432/core`, app pool from `DATABASE_URL` (`server.js:34`) | financial + inventory truth | ledger, stock, documents, parties, accounts, warehouses | `schema.sql`, `migrations/pg/002_platform.sql`, `proposed/00x` | `server.js`, `ledger/posting.js`, `patia-api`, `patia-accounting` |
| SQLite `pat.db` | repo root (`server.js:50` `new Database(patDbPath)`) | platform settings, workflow/cognitive state | jurisdiction config, sessions, hs register, mail log | `migrations/0xx` (SQLite series) | `settings/jurisdiction.js`, `documents/house_secretary.js`, `security/*` |
| SQLite `var/pat.db` | **0 bytes** | legacy path | nothing | — | none observed |
| Filesystem | `var/documents/<yy>/<mm>/<uuid>/` | document originals, page artifacts | document bytes + sha256 | `documents/store.js` | `documents/store.js`, `auditfile.js`, `index-reconcile.js` |
| Test clusters | `initdb` temp dirs, ports 58xxx–60xxx | M15 matrix, conformance | nothing durable | `schema.sql` + `seed.sql` + `migrations/pg/*` | tests, `scripts/conformance.js` |

### Live `core` table inventory (verified)

`core.batches, core.bom_lines, core.boms, core.documents, core.followups, core.inventory_subledger_balance, core.items,
core.movement_account_mapping, core.movement_batch_consumption, core.org_nodes, core.parties, core.stock_movements,
core.warehouses, ledger.accounts, ledger.entries, ledger.events, ledger.price_index_readings, ledger.trial_balance`

**Absent live:** the whole `platform` schema (no `platform.operation`, no `platform.event_outbox`, no
`platform.audit_event`, no `platform.membership`), the whole `rag` schema, `ledger.chain`, `ledger.fx_rates`,
`canonical` tables.

### Key table shapes (live, verified with `information_schema.columns`)

| Table | Columns (live) |
|---|---|
| `ledger.events` | `event_id:uuid, event_timestamp:timestamptz, source_ref:text, event_type:text, description:text, status:USER-DEFINED, created_by:text, confidence:numeric, prev_hash:text, hash:text, created_at:timestamptz` |
| `ledger.entries` | `entry_id:uuid, event_id:uuid, account_id:uuid, debit_amount:numeric, credit_amount:numeric, currency:char(3), tags:jsonb, created_at:timestamptz` |
| `core.stock_movements` | `movement_id:uuid, movement_type:USER-DEFINED, item_id:uuid, from_warehouse:uuid, to_warehouse:uuid, quantity:numeric, movement_timestamp:timestamptz, source_ref:text, tags:jsonb, ledger_event_id:uuid, created_at:timestamptz` |
| `core.documents` | `operation_id:uuid, operation_type:text, direction:text, party_id:uuid, linked_order_id:uuid, status:text, payload:jsonb, next_move:jsonb, created_at:timestamptz` |

**None of these four tables has a `tenant_id` or `organisation_id`.** Tenant ownership exists only where
`migrations/pg/002_platform.sql` was applied (not live).

### Live row counts (redacted, structural only)

`13 ledger.events · 1 core.stock_movements · 40 core.documents · 0 ledger.chain (table absent)`

### Live indexes and triggers (verified)

- `ledger.events`: **`events_pkey` only** — no `uq_events_source_ref_type`.
- Functions present: `block_mutation`, `compute_event_hash`. **Absent:** `append_chain`, `verify_chain`.
- Triggers on `ledger.*`: `trg_check_normal_balance`, `trg_check_event_balance`, `trg_block_entries_mutation`,
  `trg_block_events_mutation`, `trg_compute_event_hash`.
- Extensions: `plpgsql`, `pgcrypto`.

### Schema initialization paths (plural, and they disagree)

1. `schema.sql` — base DDL + functions + `uq_events_source_ref_type` (`:95`) + `ledger.chain` (`:290`) +
   `compute_event_hash` (`:303`) + `append_chain` (`:333`) + `verify_chain` (`:368`).
2. `seed.sql` — chart of accounts + items + warehouses.
3. `migrations/pg/002_platform.sql` — `platform` schema, RLS, `event_outbox` (`:170`).
4. `migrations/pg/003_fx_rates.sql` — `ledger.fx_rates`.
5. `migrations/pg/proposed/004…009…011` — **unapplied** (011 = `platform.operation`).
6. `migrations/0xx` (SQLite series, e.g. `022_jurisdiction.sql`) — a **second schema world** for `platform_settings`.
7. `migrations/upgrades/001_wave3_invariants.sql` — an upgrade path that also touches ledger invariants.

Live `core` corresponds to an **older** state than (1): it has the pre-refactor `trg_compute_event_hash` design.

---

## 3. Event identity map

### 3.1 Who creates what

| Identity | Table / field | Created by | Meaning | Uniqueness scope | Consumers | Immutable? |
|---|---|---|---|---|---|---|
| `event_id` | `ledger.events.event_id` | **database** (`gen_random_uuid()` default) | global ledger event identity | PK, global | chain, entries FK, `stock_movements.ledger_event_id`, API reads | **yes** — `trg_block_events_mutation` refuses UPDATE/DELETE when `status='posted'` |
| `source_ref` | `ledger.events.source_ref` | **caller** (free text: email id, PO number, delivery note) | parent document reference | `UNIQUE (source_ref, event_type)` in `schema.sql:95`; **no constraint live** | chain hash input; reconciliation by document | no constraint on value; immutable once posted |
| `source_ref` | `core.stock_movements.source_ref` | caller | document reference for the physical movement | none | registers, statements | not protected |
| `idempotency_key` | `platform.operation.idempotency_key` (**proposed/011, not live**) | **application** (derived) | retry identity of one requested operation | `UNIQUE (tenant, organisation, idempotency_key)` | M15 `find_operation`/`claim_operation` | intended |
| `source_operation_id` | `patia_accounting::model::Operation` field (`model.rs:79`) | **caller** | identity of *this* physical event (partial receipt) | none at database level; feeds the key | `stock_identity`, fingerprint | request-scoped |
| `fingerprint` | `platform.operation.fingerprint` | application (SHA-256 of canonical request) | payload equivalence test | within an operation row | conflict detection | yes once written |
| `operation_id` | `core.documents.operation_id` | application | Xdoc/operation identity | PK | followups, workflow | n/a |
| `movement_id` | `core.stock_movements.movement_id` | database | physical movement identity | PK | batches consumption, ledger link | no triggers |
| `trace_id` / `prev_hash` / `hash` | `hs_trace` (SQLite) | application | house-secretary audit chain | per-trace | `hs.verifyChain()` | append-only by code |

### 3.2 JavaScript path (`ledger/posting.js`)

`postJournalEntry(client, {eventType, sourceRef, …})` (`:30`):

1. balance check in integer minor units (`:35-44`),
2. `INSERT INTO ledger.events (event_type, source_ref, description, status, created_by, confidence) … RETURNING event_id` (`:47-51`),
3. per line: resolve `account_id` by **code**, `INSERT INTO ledger.entries (… tags …)` (`:53-71`),
4. chain append happens later by **deferred constraint trigger** (`schema.sql:333-366`) at commit.

**Identity facts:** the JS path has **no operation identity, no fingerprint, no retry record**. Its only retry guard is
`queue`-level idempotency at call sites plus `uq_events_source_ref_type` where that index exists. A retry therefore
either hits `23505` (where installed) or **double-posts** (live, where it is not installed).

### 3.3 Rust path (`crates/patia-accounting/src/posting.rs`, `stock.rs`)

`apply_scoped(client, op, scope)` order:

1. `identity_for(op, scope)` → `stock_identity(...)` (`idempotency.rs`),
2. pre-check transaction: `set_scope`, `find_operation` → replay if found (`posting.rs:170-180`),
3. business transaction: `set_scope`, `claim_operation` (INSERT `platform.operation`), `dispatch` (which calls
   `post_event` / stock handlers), `complete_operation`, **`tx.commit()`** (M15 fix),
4. on `23505` from `claim_operation`: fresh transaction, re-read, replay or `IDEMPOTENCY_CONFLICT`.

`post_event(tx, draft)` (`posting.rs:97`) inserts into `ledger.events (event_type, source_ref, description, status,
created_by)` — **same columns as JS, no `source_operation_id` column**, no tenant.

`stock.rs:153` inserts `core.stock_movements (…, source_ref, tags)`.

### 3.4 Behaviour matrix (verified by M15 tests where marked)

| Situation | JS path | Rust path |
|---|---|---|
| Same key, same payload | `23505` on the event index (where installed) → **error**, not a replay | `replayed:true` with the original result (**tested, passing**) |
| Same key, different payload | `23505` (indistinguishable from a retry) | `IDEMPOTENCY_CONFLICT` (**tested, passing**) |
| Two physical events, one parent document | **refused** by `(source_ref, event_type)` in schema.sql; **allowed** (and double-posting) live | identity distinct (**tested**), refused by the ledger index (**tested**) |
| Two tenants, same source reference | collide in schema.sql (index is tenant-blind) | operation rows scoped (**tested**: identical key text, two rows); ledger event still collides |
| Process restart mid-flight | commit-or-abort; no retry record | operation row is the record (**tested** for the failed-commit window via failure injection) |

---

## 4. Data tags and metadata map

| Mechanism | Field(s) | Location | Canonical definition | Free-form? | Persisted? | In identity? | In hash? | Affects filter/replay? |
|---|---|---|---|---|---|---|---|---|
| Journal line tags | `ledger.entries.tags jsonb` (`NOT NULL DEFAULT '{}'`) | `schema.sql:106` | **none found** (no tag vocabulary/registry) | **free-form** | yes | no | **no** | reporting only |
| Movement tags | `core.stock_movements.tags jsonb` | `schema.sql` | none | free-form | yes | no | **no** | reporting |
| Followup tags | `core.followups.tags jsonb` | `schema.sql` | none | free-form | yes | no | no | workflow routing |
| Document payload | `core.documents.payload`, `.next_move` jsonb | live schema | per-Xdoc `fields` spec in `documents/xdoc-catalog.js` | schema-ish (catalogue-driven, not DB-enforced) | yes | no | no | drives `next_move` routing |
| Xdoc type/provenance | `documents/xdoc-catalog.js` `type_code`, `family`, `next_move_type`, `standard_ref` | catalogue | **the catalogue is the registry** | no (declared) | derived | no | no | yes (routing) |
| Claim fields | `documents/claims.js` (page, currency, unit, status) | code | CLAIMS doc + code | validated in code | yes | no | **yes** — inside `content_sha256` |
| hs trace detail | `hs_trace.detail` (SQLite) | `documents/house_secretary.js` | none | free-form | yes | no | **yes** via `JSON.stringify` |
| Kernel scopes | `KERNEL_SCOPE_GRANTS`, tool `scope` | `kernel/registry.js` | enumerated in code | no | no | no | no | authorisation |
| Tenant/org | `platform.*` only | `migrations/pg/002_platform.sql` | schema | no | yes | **yes** (M15 key) | no | **yes** (RLS) |

**Conclusion:** tags are metadata, not identity. Nothing in the ledger hash depends on them; **a tag change is
undetectable** by `verify_chain()`, and a tag does not participate in replay or conflict detection.

---

## 5. Complete hash / integrity dependency map

### 5.1 Ledger chain (declared; **not deployed live**)

```
core.stock_movements / ledger.entries
        │  (JS: posting.js:53-71  |  Rust: post_event)
        ▼
ledger.events  (event_id, event_type, source_ref, created_by, event_timestamp, status)
        │
        │  AFTER INSERT ON ledger.entries — CONSTRAINT TRIGGER, DEFERRABLE INITIALLY DEFERRED
        │  (schema.sql:361-366) so all entry rows exist first
        ▼
ledger.compute_event_hash(event_id)                    schema.sql:303
   sha256( event_id|event_type|source_ref|created_by|event_timestamp
           '\n'
           string_agg(account_code|debit|credit|currency ORDER BY …) )
        │
        ▼
ledger.append_chain()                                  schema.sql:333
   pg_advisory_xact_lock(hashtext('ledger.chain'))      ← serialises concurrent posters
   skip if already chained / event not 'posted'
   INSERT ledger.chain(event_id, content_hash, prev_hash, hash=sha256(prev_hash||content))
        │
        ▼
ledger.verify_chain()                                  schema.sql:368
   (a) posted-but-unchained holes
   (b) prev_hash linkage
   (c) recompute content hash  → "entry content changed after posting"
   (d) sha256(prev||content)  → "hash does not match prev_hash + content"
        │
        ├──► CRATES: patia-api server.rs:282 (health/`verify_chain`), :480 (detail), main.rs:64 (CLI)
        └──► TESTS: tests/pg-posting-core.test.js:110
```

Hash inputs **included**: `event_id`, `event_type`, `source_ref`, `created_by`, `event_timestamp`, entries (code,
debit, credit, currency).
Hash inputs **excluded**: `tags`, `description`, `status`, `confidence`, `core.stock_movements` (entirely),
`platform.operation`, tenant/organisation.

**Consequence for schema evolution:** adding a nullable column to `ledger.events` (or `ledger.entries`) does **not**
change `compute_event_hash`, so historical rows stay verifiable — *unless* the new column is added to that function's
text. Changing `source_ref` or the entry ordering **would** break every historical hash. This is the single most
important constraint on any M15.2 identity change.

### 5.2 Live ledger hashing (pre-refactor)

Live: `compute_event_hash` exists + `trg_compute_event_hash` writes `ledger.events.prev_hash/hash`. There is **no
`ledger.chain`, no `append_chain`, no `verify_chain`**. So the live ledger has hashes **that nothing verifies**, and
`schema.sql:285-289` explicitly states `prev_hash/hash` are *legacy* and *"stay empty for new events; the authoritative
chain is `ledger.chain`"* — which contradicts what the live database actually does.

### 5.3 Independent integrity mechanisms

| # | Mechanism | Input | Algorithm | Function / location | Persisted | Consumers |
|---|---|---|---|---|---|---|
| 1 | Document bytes | original file | SHA-256 | `documents/store.js:23` `sha256(buf)` | `documents.sha256` (`intake.js:173`) | `auditfile.js`, `index-reconcile.js`, tools |
| 2 | Claims bundle | canonical JSON of `{document, claims}` | SHA-256 | `documents/claims.js:246` (`canonicalJson` at `:208`) | artifact `content_sha256` | indexer |
| 3 | Claims bundle (Rust mirror) | same JSON via `serde_json` (BTreeMap order) | SHA-256 | `crates/patia-retrieval/src/index.rs:182-188` | compared to #2 | reconciliation |
| 4 | Audit export | full text dump | SHA-256 | `documents/auditfile.js:34,104` + `verify()` `:118` | export filename/metadata | CLI/dashboard |
| 5 | hs trace chain | `prev_hash + JSON.stringify(payload)` | SHA-256 | `documents/house_secretary.js:171,186-192` | `hs_trace.hash` (SQLite) | `hs.verifyChain()` |
| 6 | Platform audit chain | `canonical_json` + prev hash + tenant | SHA-256 | `crates/patia-audit/src/lib.rs:37`, verified in `crates/patia-runtime/src/runtime.rs:215-233` | `platform.audit_event` (**not live**) | runtime verify |
| 7 | Context tokens | nonce + tenant | HMAC-SHA256 | `crates/patia-api/src/identity.rs:142,320` | token | API auth |
| 8 | Retrieval dataset/thresholds | canonical JSON | SHA-256 | `crates/patia-retrieval/src/eval/*` | eval records | promotion gate |
| 9 | Canonical JSON (duplicates) | — | — | `documents/claims.js:208`, `documents/xdocs.js:1911`, `documents/index-reconcile.js:28`, `patia_audit::canonical_json`, `patia-retrieval` inline | — | **five implementations, no shared definition** |

**Asymmetries that matter:**

- #5 uses `JSON.stringify` (insertion-order dependent) while #2/#3 use key-sorted canonical JSON. A key reorder
  changes #5's hash and does not change #2's.
- #2 (JS) and #3 (Rust) agree only because `serde_json::Value` uses `BTreeMap` and the JS canonicaliser sorts keys —
  an invariant asserted in a comment (`index.rs:186-188`), not by a test that compares the two on a shared fixture.
- #1..#4, #6..#8 are **not** part of the ledger chain; tampering with a document or an audit event does not affect
  `verify_chain()`.

---

## 6. Write-path and transaction map

### 6.1 JavaScript posting (invoice, payment, stock movement)

```
route / kernel tool
  → validation (schema, warehouse/item resolution, HIL gate)
  → BEGIN                                        ledger/posting.js:321, :767
  → INSERT ledger.events → event_id
  → INSERT ledger.entries (per line, tags)
  → INSERT core.stock_movements / batches / consumption   (stock path)
  → UPDATE core.documents.set payload.ledger_event_id
  → COMMIT     ← deferred constraint triggers fire here:
                   trg_assert_event_has_entries, trg_check_event_balance, trg_append_chain
```
Atomic: event + entries + movement + document link + chain row all in one transaction. **No operation/idempotency
record exists on this path.**

### 6.2 Rust posting (`apply_scoped`)

```
request (patia-api server.rs, scope from ResolvedContext)
  → identity_for(op, scope)            → key + fingerprint  (before any write)
  → pre-check tx: set_scope, find_operation  → replay? rollback, return
  → business tx: set_scope
      → claim_operation   (INSERT platform.operation, status 'committed')
      → dispatch → post_event / stock handlers  (ledger.events, entries, movements, batches)
      → complete_operation (result, event_id, movement_id)
  → COMMIT                             ← M15 fix; previously dropped → rollback
```
Atomic: identity + effect + result. **Chain append fires at commit via the deferred trigger** — i.e. it is inside the
same transaction, which is why the commit fix also made chaining real.

### 6.3 Uniqueness conflict behaviour per path

| Constraint | Path | On conflict |
|---|---|---|
| `uq_events_source_ref_type` (schema.sql only) | JS | `23505` → surfaced as an application error (not a replay) |
| same | Rust | `23505` inside `dispatch` → transaction aborts → error |
| `platform.operation` unique (011, not live) | Rust | `23505` on `claim_operation` → fresh tx → `replayed:true` or `IDEMPOTENCY_CONFLICT` |
| `platform.event_outbox (topic, idempotency_key)` | retrieval jobs only | `23505` → job not enqueued twice |
| `ledger.chain.event_id UNIQUE` | both (where deployed) | second append impossible; function also short-circuits |

---

## 7. Recovery / reconstruction dependencies

**Implemented and tested:** document-lifecycle recovery (`tests/recovery.test.js`, 7 tests), ledger chain append +
verify *where deployed* (`tests/pg-posting-core.test.js:110`, skipped without a DSN), audit chain verify.

**Implemented, untested live:** `verify_chain()` exists in schema.sql but **not in the live DB**; the live DB has no
chain table at all.

**Documented, unimplemented:** backup/WAL/PITR, restore orchestration, recovery manifests, RPO/RTO, reconciliation
jobs, outbox consumer for accounting.

| Reconstruct target | Possible from persisted data? | Required source |
|---|---|---|
| Ledger events + entries | **yes** (authoritative rows in `ledger.events/entries`) | the database itself |
| Chain continuity | **only where `ledger.chain` exists** — recomputable from events+entries by `compute_event_hash` | events + entries + ordering |
| Stock movements | **no** — they are authoritative themselves, not derived from events | `core.stock_movements` |
| Warehouse balances | derived: sum of movements, or `core.inventory_subledger_balance` | movements/batches |
| Document→event relation | partly: `stock_movements.ledger_event_id`, `documents.payload.ledger_event_id` | those columns |
| Partial receipt accumulation | **only by summing movements per `source_ref`** — no stored cumulative field | movements |
| Operation/retry state | **only where `platform.operation` exists** (not live) | proposed/011 |
| Tags | yes as data, but **unverifiable** (outside every hash) | rows only |

The ledger stream alone **cannot** reconstruct inventory — and that is consistent with the single-database design, not a
missing capability.

---

## 8. Test coverage and evidence matrix

| Conclusion | Test | Status |
|---|---|---|
| New operation persists exactly once (fresh connection) | `operation_idempotency.rs::a_*` | **passing** (10/10 matrix) |
| Replay / conflict / decimal equivalence / missing key | `b_`, `c_`, `d_`, `e_` | **passing** |
| Tenant+org scoping of identity | `f_other_tenant_does_not_collide` | **passing** |
| Two partial receipts of one document | `g_partial_receipts_blocked_by_ledger_event_index` | **passing by asserting the refusal** — the second event is blocked by `uq_events_source_ref_type` |
| Failure after mutation leaves no residue | `h_failure_after_business_mutation_…` | **passing** |
| Concurrent identical requests | `i_concurrent_identical_requests_produce_one_effect` | **passing** |
| Purchase vs sales identity separation | `j_purchase_and_sales_events_do_not_collide` | **passing** |
| Chain exists and verifies | `tests/pg-posting-core.test.js:110` | **skipped without PAT_TEST_PG** |
| Chain verifier exists (H8) | `tests/pg-posting-contract.test.js:112` | **skipped without a DSN** |
| Document audit chain append-only | `tests/retention.test.js:107`, `tests/pipeline.test.js:309` | passing (npm) |
| hs trace chain | `tests/house-secretary.test.js:232` | passing |
| Tampered artifact refused | `tests/index-reconcile.test.js:197` | passing |
| JS↔Rust parity | `scripts/conformance.js` | **FAILING — 30 divergences**, proven pre-existing by A/B (identical with and without the M15 commit line) |
| Historical chain verification after a schema change | **none** | **no test found** |
| Tags integrity (tamper detection) | **none** | **no test found** — by design, tags are outside every hash |

Suite state (last measured, unchanged by this task): `cargo test --workspace` **308 passed / 0 failed**;
`npm test` **715 tests, 621 pass, 0 fail, 91 skipped**; 92 `skip` gates across `tests/*.js`.

---

## 9. Open questions and contradictions

1. **Which schema is "the" schema?** `schema.sql` (chain + unique index) vs live (neither) vs test clusters. Every
   statement about identity/uniqueness must name its target.
2. **Live is pre-refactor:** `schema.sql` declares `ledger.events.prev_hash/hash` legacy and empty, but live fills them
   via `trg_compute_event_hash` and has no `ledger.chain`. Either live is behind a migration, or the refactor was never
   deployed.
3. **Retry semantics differ by path:** Rust answers `replayed:true`; JS raises `23505`. The same business retry gets
   different answers depending on `PAT_LEDGER_CORE`.
4. **Tags are unverifiable.** `verify_chain()` cannot detect a changed `tags` payload on a posted line, because tags
   are not hashed. Whether that is intended is not documented.
5. **Five canonical JSON implementations.** No test asserts JS (`claims.js`) and Rust (`index.rs`) produce the same
   digest for the same bundle; agreement rests on a comment.
6. **`hs_trace` uses `JSON.stringify`**, so its chain is sensitive to key insertion order — a source-code reorder would
   invalidate historical verification.
7. **`ledger.events` has no tenant columns**, so ledger uniqueness and any future chain scoping are platform-global.
8. **Conformance red** — the corpus is accepted differently by the two cores; until green, no parity claim is valid.

---

## 10. Facts that must be resolved before M15.2 can be designed

1. Which database(s) M15.2 targets: `schema.sql` only, or does live get migrated first? (Live has neither the unique
   index nor the chain.)
2. Whether `ledger.compute_event_hash` may change at all — it covers `source_ref`, so identity work that alters
   `source_ref` semantics **breaks every historical hash**.
3. Whether partial-receipt identity must be visible to the **ledger** event row or can live only in the operation layer
   (today it lives only in the operation layer; the ledger has no such column, JS or Rust).
4. Whether tags must become hash-covered (a decision with retroactive verification consequences).
5. Which single canonical-JSON definition is authoritative for cross-language digests.
6. Whether the JS path gains an operation identity or keeps `23505`-as-error semantics.
7. How tenant identity reaches `ledger.events` (none today) without a backfill that cannot attribute old rows.
8. Whether conformance (JS↔Rust) must be green before any identity change is accepted.

---

## What We Know / What We Do Not Know

**Known (verified by file, query or test):**
the three schema realities and their differences; live table/column/index/trigger inventory; that
`uq_events_source_ref_type` is absent live and present in schema.sql; that live has no chain table and no verifier;
that `compute_event_hash` covers `source_ref` and excludes tags/description/status; the JS and Rust insert order; the
transaction boundaries; the identity fields and their scopes; the M15 matrix results; the conformance failure and its
A/B proof; the five canonicalisers; that tags participate in no hash.

**Not known (no evidence, or evidence would require mutating state):**
whether the live `prev_hash`/`hash` values actually verify under the current `compute_event_hash` (would need to run
`verify_chain`-style recomputation — not run); which schema the production deployment will adopt; whether any consumer
depends on `23505` being an error rather than a replay; whether tag non-hashing is intentional; the real RPO/RTO; how
documents in `var/` and SQLite state would be reconciled with a restored PostgreSQL in practice.

**Not accessible from this environment:** the upstream remote (no branch configured), any production database,
any backup/WAL archive (none exists), and any MCP or external agent tooling.

---

*Investigation only. No schema change is proposed or implied. Nothing was modified, migrated, seeded, posted, repaired,
committed or pushed.*
