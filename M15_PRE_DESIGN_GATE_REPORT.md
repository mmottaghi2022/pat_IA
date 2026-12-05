# M15 pre-design gate report — what is true before M15.2 is designed

**Mode:** READ_ONLY. No code, schema, migration, test, configuration or database was modified. No migration, seed, posting, repair or reconciliation was executed. The only processes started were `node scripts/conformance.js` (and a copy of it in `/tmp`) which create and destroy a throwaway `initdb` cluster in `/tmp`; the live `core` database was never written by them.

**Companion reports (this investigation):**

1. `M15_LIVE_LEDGER_HASH_FORENSICS.md` (A)
2. `M15_PARTIAL_RECEIPT_FORENSICS.md` (B)
3. `M15_JS_RUST_CONFORMANCE_FORENSICS.md` (C)
4. `M15_SQLITE_POSTGRESQL_CONSOLIDATION_MAP.md` (D)
5. `M15_CROSS_STORE_RECOVERY_FORENSICS.md` (E)
6. `M15_SECURITY_AND_TENANT_FORENSICS.md` (F)

**Baseline at start of investigation**

| Item | Value |
|---|---|
| Repo root | `/Users/mehdimottaghi/projects/pat_IA` |
| Branch / HEAD | `m12-p0a-isolation` / `970165476c4059048ba4e8190b13cfee2333148c` |
| Working tree at start | 23 entries: 10 tracked modifications (incl. deleted `migrations/pg/proposed/010_stock_idempotency.sql`), 13 untracked |
| Node / SQLite | v22.23.2 / 3.54.0 |
| Rust | **absent** (`cargo`, `rustc`) — prebuilt `target/debug/{pat-ledger,patia-api}` from 2026-12-04 |
| PostgreSQL | 18.6 (Postgres.app), `core` @ `127.0.0.1:5432`, session TZ `Europe/Madrid` |
| Databases classified | `core` = **live**; `/tmp/pat-conformance-*` = **disposable**; no uncertain store touched |
| Upstream | none configured → no ahead/behind computation possible |

> **Stop condition triggered and reported (brief §11):** the working tree **changed during this investigation**, written by another process. See §13. No tracked file was modified by this investigation.

---

## 1. What is actually deployed?

**OBSERVED, confidence High.**

- **PostgreSQL `core`**: 16 tables in `ledger` + `core` only. No `platform` schema, no `rag` schema, no `ledger.chain`, no `ledger.fx_rates`, no `uq_events_source_ref_type`, no `trg_assert_event_has_entries`, no `trg_block_closed_event_entries`. **Zero RLS policies.** Extensions: `plpgsql`, `pgcrypto`.
- Its ledger hash is the **legacy** trigger: `sha256(prev_hash ‖ event_id ‖ event_type ‖ event_timestamp::text)`, predecessor by `ORDER BY created_at DESC LIMIT 1`, no lock, **no verifier, no consumer**.
- Its 13 events/26 entries **do verify** (13/13) — but only when `event_timestamp` is rendered in `Europe/Madrid`; in UTC or New York, **0/13**.
- `core` **cannot accept the current code's postings**: `ledger.entries` lacks the 8 `fx_*`/`amount_func` columns that `ledger/posting.js:53-73` writes, and the Rust core requires `platform.operation`, which does not exist. `scripts/pg-drift.sh` (read-only, run here) reports **22 declared tables missing, 0 extra**.
- **SQLite `pat.db`**: 68 tables. Identity, sessions, roles/scopes, approval gate (175 proposals), document lifecycle + audit chain (318 rows), house-secretary register (33) + trace chain (127), tenant settings (1 + 53 history), production orders (26), agent traces (1169), Xdoc catalogue (95 types/2242 fields).
- **Filesystem** `var/documents`: 47 files; 15 document originals whose `sha256` **all verify** against SQLite.
- **Conformance state**: `node scripts/conformance.js` → **30 divergences** (reproduced today).
- `var/pat.db`: 0 bytes (dead artefact).

**Deployed ⇒ live PostgreSQL + live SQLite + filesystem.** The live PostgreSQL is *behind* the code, not merely different.

## 2. What exists only in schema files or migrations?

**OBSERVED, confidence High.**

| Object | Where defined | Live? |
|---|---|---|
| `ledger.chain` + `append_chain()` + `verify_chain()` + advisory-locked sequencing | `schema.sql:290-395` | **No** |
| content-covering `compute_event_hash(uuid)` (entries, amounts, actor, source_ref) | `schema.sql:303-330` | **No** (a *different* function of the same name is live) |
| `uq_events_source_ref_type` | `schema.sql:95` | **No** |
| `trg_assert_event_has_entries`, `trg_block_closed_event_entries` | `schema.sql:248-256`, `400-412` | **No** |
| `ledger.fx_rates` + append-only trigger, `entries.fx_*` columns | `schema.sql:127-185` | **No** |
| `platform.*` (tenant, organisation, membership, person, config versions, organisation_settings, feature_flag, module_registry, policy_versions, audit_event, event_outbox) | `migrations/pg/002_platform.sql` | **No** |
| `platform.operation` (durable operation identity) | `migrations/pg/proposed/011` | **No** |
| RLS policies for platform/rag/operation/outbox | 002, proposed 004/005/006/007/009 | **No** |
| `rag.*` index tables | proposed 005/006 | **No** |
| Four SQLite hash chains' verifiers | `documents/audit.js:51`, `documents/house_secretary.js:186`, `server.js` (skill_versions, pat_traces) | live (in SQLite) |

## 3. What is implemented in code but not deployed?

| Capability | Code | Deployment state |
|---|---|---|
| Durable operation identity, replay, conflict detection, tenant-scoped keys | `crates/patia-persistence/src/idempotency.rs`, `crates/patia-accounting/src/posting.rs:apply_scoped` | needs `platform.operation` + scope env → **undeployable live** |
| Signed context token (person+tenant+organisation) with membership resolution | `crates/patia-api/src/identity.rs`, `server.rs:145-260` | needs `platform.person`/`membership` → **undeployable** |
| Ledger chain append/verify over content | `schema.sql`, `crates/patia-api/src/server.rs` (health + `/api/ledger/verify-chain`) | **absent live** (the route 500s there) |
| RLS-based tenant isolation | 002/004/011/005/006/007/009 | **absent live** |
| Outbox-driven indexing jobs | `documents/pipeline.js:535`, `crates/patia-retrieval/src/jobs.rs` | **absent live** (table missing) |
| Stock movement posting, FIFO/weighted average, batch consumption | `ledger/posting.js:116-255`, `stock.rs` | deployed (JS), but **cannot run against live** (fx columns) |
| GRN → ledger via document action | `documents/pipeline.js:789-830` | deployed — and posts **journal only, no stock** |
| Tenant/organisation filter on reads | **not implemented anywhere in JS** | n/a |

## 4. What is tested?

**TESTED (recorded results, plus what was re-run today).**

| Area | Test | Status |
|---|---|---|
| Conformance JS↔Rust (20 cases) | `scripts/conformance.js` | **re-run today: FAILS, 30 divergences** — cause identified (harness lacks scope env + `platform` schema), not semantics; see §8 |
| Same corpus with scope + 002/011 applied | `/tmp` probe (repo untouched) | **15 divergences**: 13 result-shape (LOW) + 1 semantic (`duplicate-source-ref`) |
| Rust idempotency A–J | `crates/patia-accounting/tests/operation_idempotency.rs` | documented passing in the M15 matrix; **not re-runnable here (no cargo)** |
| Partial receipts | `g_partial_receipts_blocked_by_ledger_event_index` | **asserts the refusal** — the feature is explicitly unimplemented |
| Document-lifecycle recovery | `tests/recovery.test.js` (7 tests) | not re-run |
| Document audit chain append-only | `tests/retention.test.js:107`, `tests/pipeline.test.js:309` | not re-run |
| House-secretary trace chain | `tests/house-secretary.test.js:232` | not re-run |
| Ledger chain exists and verifies | `tests/pg-posting-core.test.js:110`, `pg-posting-contract.test.js:112` | **skipped without a DSN** |
| Live hash integrity (13 rows) | **this investigation**, recomputed in Python | **PASSES 13/13 in Madrid TZ, FAILS 13/13 in UTC** |
| Document bytes ↔ SQLite sha256 (15 docs) | **this investigation**, recomputed | **PASSES 15/15** |

## 5. What is tested only against disposable databases?

Everything database-level in the M15 work: the Rust A–J matrix (gated on `PAT_TEST_PG`), the conformance corpus (its own `/tmp` cluster), the ledger chain (`pg-posting-core`), the FX boundary tests, and all RLS/tenant tests. **No test in the repository runs against the live `core` database** — which is just as well, because the live database cannot accept a posting.

## 6. What remains untested?

| Untested | Why it matters |
|---|---|
| Partial receipt, end to end | the feature M15.2 exists for; only its refusal is asserted |
| Cumulative received / outstanding / over-delivery | no implementation, no test |
| A crash between the SQLite approval commit and the PostgreSQL posting | the E1 window (report E §2); no failure-injection test exists for it |
| Master-data promotion (0/5 rows ever promoted) | the pointer has never been exercised |
| Historical verification after any hash change | no test exists (report A §10) |
| Tag tamper detection | no test — tags are outside every hash |
| Cross-store restore | no backup/restore artefact exists at all |
| Route-level authorisation on ledger reads | no test asserts a non-accounting role is refused (it is not) |
| Rust core under `--via-service` for the corpus | not run (would start `patia-api`) |

## 7. What is contradictory?

| # | Contradiction | Class | Evidence |
|---|---|---|---|
| X1 | `schema.sql:279-289` says `prev_hash/hash` are legacy and stay empty; live populates them via trigger | CONTRADICTED | report A §3 |
| X2 | `scripts/db-bootstrap.sh:1-15` says SQLite is "never authoritative for money **or identity**"; SQLite holds sessions, PIN hashes, roles, scopes and the approval gate for money | CONTRADICTED | report D §4 |
| X3 | `server.js:44-46` says "PostgreSQL accounting/warehouse, SQLite chat/messages/skills/workflows"; SQLite also holds documents, mail, production orders, jurisdiction settings | CONTRADICTED | report D §4 |
| X4 | The corpus asserts a duplicate `source_ref` must be **refused**; the Rust core **replays** it and returns success | CONTRADICTED | report C §2 |
| X5 | `ledger/posting.js:20-22` claims the DB enforces "idempotency on (source_ref, event_type)"; that index is absent live and is a *coarse* guarantee where present | CONTRADICTED | report B §2.5 |
| X6 | The previous forensic report describes "30 divergences" as a parity failure; they are a stale-harness failure, and the cores agree on every measured book quantity | REFINED (not contradicted on facts, contradicted in framing) | report C §0-§3 |
| X7 | `kernel/auth.js` says the body's claimed identity is "recorded and ignored"; `documents/routes.js` records `req.body.actor` as the actor | CONTRADICTED (partially) | report F §3.3 |
| X8 | `schema.sql` declares the signed/tenant-aware design; `schema.sql` also has **no tenant column at all** | CONTRADICTED (internal) | report F §1 |

## 8. What is unsafe to change before PostgreSQL consolidation?

| Change | Why unsafe now |
|---|---|
| Enabling RLS on `ledger`/`core` | no table has a tenant column to write a policy against; the JS path sets no scope → fail-closed outage |
| Changing `ledger.compute_event_hash` (live or declared) | it covers `event_timestamp::TEXT` (timezone-bound) and, in the declared form, `source_ref`; any change invalidates historical verification with no version marker |
| Changing `source_ref` semantics | it is the ledger's only duplicate-suppression input, the approval idempotency anchor (`proposal_id`), and it is hashed by the declared formula |
| Removing `uq_events_source_ref_type` | it is the only guard the JS path has; and the Rust path's guarantee depends on a table that is not deployed |
| Merging the four SQLite hash chains into `platform.audit_event` | their canonicalisation differs (`JSON.stringify` vs canonical JSON); historical verification would break |
| Migrating `documents.document_id` | PostgreSQL already stores those ids inside `jsonb` tags (report D §6) |
| Switching `PAT_LEDGER_CORE` to `rust` | the Rust core cannot run live (no `platform`), and the conformance gate is red for environmental reasons, so a switch would be untested |
| Deleting SQLite "platform" tables | they hold identity and the money approval gate |

## 9. What must be resolved before partial receipts can be implemented correctly?

1. **Where the parent lives.** A purchase order is a document payload today; a receipt has no typed link to it. A per-line parent identity must exist *before* a delivery can be "against" it.
2. **What `source_ref` means**, decided once and enforced at the boundary (parent vs receipt vs request vs approval).
3. **Whether the ledger event carries the delivery identity.** Today `source_operation_id` dies with the request; the ledger sees only `source_ref`.
4. **Whether one delivery = one movement.** `WRDOC.GRN` models a single item line; a three-line delivery is three documents today.
5. **Over-delivery / tolerance policy** — currently unexpressible, not merely unimplemented.
6. **The completion/reversal path**: a partial receipt that is later rejected, and a receipt posted after the order was cancelled.
7. **Which database owns "received so far"**: PG has the movements, SQLite has the order lines, and no store can answer the question alone.

## 10. What must be resolved before M15.2 can be designed?

1. **Which schema reality M15.2 targets** — live (legacy, cannot accept current postings), `schema.sql` (declared), or a fresh cluster (schema+002+011). Designing against "the schema" without naming it produced the current confusion.
2. **Whether the 13 live events are books to preserve or pilot data to abandon** (it determines whether any hash/identity change needs a historical compatibility layer).
3. **Whether `compute_event_hash`'s timezone dependency is fixed as part of M15.2** (it will otherwise be inherited by any new integrity mechanism).
4. **Whether tags become hash-covered** (retroactive verification consequences).
5. **Whether the approval record moves to PostgreSQL as part of the identity work** (it is the only record of a human decision, and it is in the other database).
6. **Whether the JS core gains operation identity or keeps `23505`-as-error** (the one genuine core divergence).
7. **Whether conformance must be green — and what "green" means** — before any identity change is accepted.

## 11. What must be migrated from SQLite?

34 tables (report D §3), in dependency order: identity/sessions/security → configuration → master data (`warehouses`, `objects`, `pending_parties`, `vendor_terms`) → **approval (`ledger_proposals`, 175 rows)** → document lifecycle → audit chains → house-secretary register → production/cost → workflow/chat traces.

The non-obvious members that a "chat and skills" mental model would miss: `sessions`, `persons`, `security_*`, `role_scopes`, `person_scopes`, `auth_events`, `security_audit`, `ledger_proposals`, `platform_settings(+history)`, `hs_*`, `documents` + `document_audit`, `work_orders`/`operation_bookings`.

## 12. What SQLite functions, if any, have a justified reason to remain?

Only one candidate survives scrutiny as *technically* justified, and it is a weak one:

| Candidate | Argument to remain | Counter-argument |
|---|---|---|
| FTS5 index (`document_chunks` + 5 shadow tables, 28 rows) | embedded full-text index; fast, local, rebuildable | it is **derived** — the intended destination is `rag.*`; keeping it means maintaining two retrieval paths |
| `xdoc_types/fields/legs` (95/2242/129) | read at boot, effectively static | it is **generated from `documents/xdoc-catalog.js`** — it may belong in code, not in any database |
| `pat_traces` (1169, hash-chained) | append-heavy telemetry | if it is audit evidence it belongs in PG; if it is telemetry it should be ephemeral — undecided |

**No table is justified as "local platform state" by evidence**: every one of them is shared, durable, or security-relevant. That is a conclusion, not a policy — see §14 decision 3.

## 13. Recommended migration sequence

Ordered by hard dependencies only (report D §7 has the full reasoning):

```
0  Decide the six gate questions (§14)
1  Apply platform (002) + operation identity (011); decide the approval table
2  Identity: persons, sessions, security_roles/scopes/role_scopes/person_scopes, auth_events
3  Configuration: platform_settings(+history), jurisdiction_bases
4  Master data: warehouses, objects, pending_parties, vendor_terms  → core.warehouses/items/parties
5  Approval: ledger_proposals  (must land WITH the posting-path failure-model change)
6  Documents: documents, document_extractions/artifacts/reviews/validations/actions/failures, retention_policies
7  Audit chains: document_audit, security_audit, skill_versions, pat_traces  (per-chain decision)
8  House secretary: hs_*
9  Production: work_orders, work_centers, work_center_rates, work_center_authority,
   operation_bookings, routings, cost_rollups
10 Workflow/chat: workflow_instances, skills, skill_versions, messages, conversations
11 Retire or replace the FTS index
```

Every step requires: a frozen `pat.db` snapshot with `PRAGMA user_version`, a parity report (counts + key sets + business-column checksums), a reverse export for rows written after cutover, and — for step 7 — a versioned verifier because those chains cannot be re-verified after a format change.

## 14. Critical integrity and security risks (ranked)

| Rank | Risk | Report |
|---|---|---|
| 1 | **The approval gate and the ledger effect commit in different databases** — a crash leaves `approved` with either no posting or an unrecorded posting, and `approve()` refuses to resume | E §2 |
| 2 | **No tenant column anywhere in the books, and zero RLS live** — any authenticated session reads every organisation's ledger, and any writer may attribute to any `source_ref` | F §1, §7 |
| 3 | **The live ledger's integrity mechanism is inert** — four-field digest, no verifier, no consumer, and it cannot be recomputed outside one timezone | A §3-§7 |
| 4 | **The JS and Rust cores answer "duplicate" differently**, and the gate that would catch it is structurally unable to (key-set-only comparison, no identity cases) | C §2, §4 |
| 5 | **`source_ref` means five things**; the only duplicate-suppression index is absent live and coarse where present | B §1, §2.5 |
| 6 | **No backup, PITR, restore, quiesce or RPO/RTO artefact exists**; a PostgreSQL backup is not a Pat_IA backup | E §6, §7 |
| 7 | **Attribution is forgeable on the ingest/house-secretary routes** (`req.body.actor`) | F §3.3 |
| 8 | **Tenant UUIDs hardcoded in the production retrieval path** | F §5 |
| 9 | **Posted events can still receive new entry lines on the live schema** | A §5 |
| 10 | **Two master-data universes** (`WH-North`/Pittsburgh in PG vs `D`/Rotterdam in SQLite; 0 of 5 objects/parties promoted) | D §5.5 |

## 15. Questions that require an explicit decision from the project owner

| # | Question | Blocks |
|---|---|---|
| 1 | Which database is the design target: live `core`, `schema.sql`, or a fresh cluster with 002+011? | everything in M15.2 |
| 2 | Are the 13 live events books to preserve or pilot data to discard? | any hash/identity change |
| 3 | Is SQLite to be *eliminated* or *minimised*? If minimised, does the FTS index stay? | migration scope |
| 4 | Does the approval record (`ledger_proposals`) become a PG table, an operation state, or audit rows? | steps 1, 5 |
| 5 | Is the Xdoc catalogue code or editable data? | step 11 |
| 6 | Must JS and Rust agree on duplicate-request semantics (replay vs refusal) before M15.2? | identity design |
| 7 | Which of the four SQLite hash chains are legal evidence (preserve byte-for-byte) vs telemetry? | step 7 |
| 8 | Which `warehouses`/`objects` identity wins when both stores hold master data? | step 4 |
| 9 | Is `event_timestamp`'s text rendering allowed to be part of any hash? (timezone portability) | any integrity design |
| 10 | Is per-request tenant scoping in scope for M15.2, or only per-deployment? | F, all of D |

---

## 16. Dependency graphs (separate edge types — deliberately not one graph)

### 16.1 Data-store graph (contains / references — *not* transactional edges)

```mermaid
flowchart LR
  subgraph PG["PostgreSQL core (LIVE)"]
    LE[ledger.events]
    LN[ledger.entries]
    SM[core.stock_movements]
    BA[core.batches]
    BC[core.movement_batch_consumption]
    CD[core.documents]
    FW[core.followups]
    WH[core.warehouses]
    IT[core.items]
    PA[core.parties]
  end
  subgraph SQ["SQLite pat.db"]
    PR[ledger_proposals]
    DOC[documents]
    DA[document_audit]
    EX[document_extractions]
    OB[objects]
    PP[pending_parties]
    SWH[warehouses]
    SS[sessions/persons/security_*]
    HS[hs_register/hs_trace]
    PS[platform_settings]
  end
  FS[("var/documents files")]

  LE -->|entries FK| LN
  SM -->|ledger_event_id| LE
  SM -->|batch created| BA
  BC -->|movement_id| SM
  BC -->|batch_id| BA
  CD -.->|"payload/tags hold document_id (string)"| DOC
  LN -.->|"tags.document_id (jsonb)"| DOC
  DOC -->|sha256 + stored_name| FS
  EX -->|document_id| DOC
  DA -->|document_id| DOC
  HS -->|"document_id FK (SQLite-internal)"| DOC
  OB -.->|"postgres_id (NULL in all rows)"| IT
  PP -.->|"postgres_id (NULL in all rows)"| PA
  SWH -.->|"NO reference: duplicate master"| WH
  PR -.->|"proposal_id = ledger.events.source_ref (string equality)"| LE
  SS -.->|"created_by = person_name (string)"| LE
  PS -.->|"functional currency / jurisdiction (read in memory)"| LE
```

Dotted edges are **unenforced** relationships (no FK, or a string, or a NULL pointer). This is the graph that shows why consolidation is hard: three dotted edges cross the store boundary and one of them (`tags.document_id`) already exists inside PostgreSQL.

### 16.2 Write-path graph (who writes which rows, per transaction)

```mermaid
flowchart TD
  H1["POST /api/ledger/apply"] --> JS1["ledger/core.js apply"]
  H2["kernel tool record_stock_movement"] --> JS1
  H3["approve proposal (POST /api/pat/proposals/:id/approve)"] --> PR1["ledger/proposals.js approve"]
  H4["Rust service POST /api/ledger/apply"] --> RS1["patia-api → apply_scoped"]

  JS1 --> TX1["PG transaction (posting.js withTransaction)"]
  TX1 --> W1[ledger.events]
  TX1 --> W2[ledger.entries]
  TX1 --> W3[core.stock_movements]
  TX1 --> W4[core.batches]
  TX1 --> W5[core.movement_batch_consumption]
  TX1 --> W6[core.followups]
  TX1 --> W7[core.documents]

  PR1 -->|"1: SQLite commit"| SQ1[ledger_proposals approved]
  PR1 -->|"2: PG transaction"| TX1
  PR1 -->|"3: SQLite commit"| SQ2[ledger_proposals posted]
  PR1 -->|"error path"| SQ3[ledger_proposals failed]

  RS1 --> TX2["PG transaction + platform.operation claim"]
  TX2 --> W1
  TX2 --> W3
  TX2 --> OP[platform.operation]

  DOCA["document action approve"] --> PROP["proposeFromAction"] --> SQ4[ledger_proposals insert]
  DOCA -.->|"journal only — NO stock"| TX1
```

### 16.3 Identity graph (which identifier is used where)

```mermaid
flowchart LR
  PO["PO number (text)"] -.->|"po_reference field"| GRN["GRN payload"]
  PO -.->|"tags->>'po'"| MOV[core.stock_movements]
  GRN -->|"document_id"| DOCS[SQLite documents]
  ACT["action_id"] -->|"source_ref"| EV[ledger.events]
  ACT -->|"proposal_id"| PRO[ledger_proposals]
  PRO -->|"source_ref on execute"| EV
  EVT["source_operation_id (Rust only)"] -->|"inside key only — NOT persisted"| KEY[platform.operation.idempotency_key]
  KEY -->|"tenant+org+key unique"| OPR[(platform.operation)]
  MOV -->|"source_ref"| EV
  MOV -->|"movement_id"| FW[core.followups.source_operation_id]
  EV -->|"event_id"| ENT[ledger.entries]
  PER["person_name (string)"] -->|"created_by"| EV
  SES[sessions.person_name] --> PER
```

### 16.4 Integrity / hash graph (all mechanisms, and what each covers)

```mermaid
flowchart LR
  subgraph LIVE["LIVE ledger digest"]
    LA[prev_hash] --> LB[sha256]
    LB1[event_id] --> LB
    LB2[event_type] --> LB
    LB3["event_timestamp::text (TZ-dependent)"] --> LB
    LB --> LH[ledger.events.hash]
  end
  subgraph DECL["DECLARED chain (schema.sql, absent live)"]
    D1[event_id/type/source_ref/created_by/timestamp] --> D2[compute_event_hash uuid]
    D3[entries: code/debit/credit/currency] --> D2
    D2 --> D4["ledger.chain (seq, advisory lock)"]
    D4 --> D5[verify_chain]
  end
  subgraph SQCH["SQLite chains"]
    S1[document_audit prev_hash+JSON.stringify] --> S1v["audit.verifyChain"]
    S2[hs_trace prev_hash+JSON.stringify] --> S2v["hs.verifyChain"]
    S3[skill_versions, pat_traces] --> S4[no independent verifier found]
  end
  FSH[document sha256] --> DBS[documents.sha256]
  CLM["claims canonical_json (JS)"] --> RSX["serde_json digest (Rust)"]
  AUD["platform.audit_event canonical_json"] --> NOLIVE["not deployed"]
```

Coverage gaps that this graph makes explicit: the live digest covers **no amounts**; the declared digest covers amounts but is **timezone-bound**; **tags are covered by no ledger hash**; the document `sha256` covers bytes, not metadata.

### 16.5 Cross-store consistency graph (transaction boundaries)

```mermaid
flowchart TD
  A["approve()"] -->|"T1 SQLite: status=approved"| B{crash?}
  B -->|yes| C["STUCK: approved, no ledger effect, approve() refuses"]
  B -->|no| D["T2 PG: posting + movement + batch (atomic)"]
  D -->|crash before T3| E["INCONSISTENT: posting committed, proposal not marked posted"]
  D --> F["T3 SQLite: status=posted + event ids"]
  G["promote object"] --> H["T1 PG insert item"]
  H -->|crash| I["ORPHAN: PG item, no SQLite pointer"]
  H --> J["T2 SQLite postgres_id"]
  K["document intake"] --> L["T1 filesystem write"]
  L -->|crash| M["ORPHAN FILE (no sweeper)"]
  L --> N["T2 SQLite documents row"]
```

### 16.6 Security boundary graph (deployed vs defined)

```mermaid
flowchart TD
  U[client] -->|"bearer session token (kernel/auth.js)"| GW["/api gate (deployed)"]
  GW -->|"authentication only"| R1["ledger reads: no scope check"]
  GW -->|"requireScope"| R2["people/roles/settings/approve"]
  GW --> R3["/api/ingest: actor from body"]
  R1 --> PG[("PG core: NO RLS, NO tenant column (deployed)")]
  R2 --> PG
  R3 --> SQ[("SQLite: sessions/roles/scopes (deployed)")]
  RS["Rust service: signed context (code)"] -->|"requires platform.person/membership"| PG2["(absent live)"]
  RLS["RLS policies (migration-defined only)"] -.->|"not applied"| PG
  HARD["hardcoded tenant UUID in rag-context.js"] -.->|"single org for all documents"| PG2
```

### 16.7 Recovery dependency graph

```mermaid
flowchart LR
  PGbk["PG backup"] -->|"restores"| PGstore["ledger/stock"]
  SQbk["SQLite file (no tooling)"] -->|"restores"| SQstore["identity/approval/documents"]
  FSbk["filesystem"] -->|"restores"| FSstore["document bytes"]
  PGstore -->|"needs documents + approvals"| SQstore
  SQstore -->|"needs event ids"| PGstore
  FSstore -->|"sha256 must match"| SQstore
  CHAIN["ledger chain (live: inert / declared: absent)"] -->|"can only DETECT"| PGstore
  CHAIN -.->|"cannot reconstruct"| PGstore
  OUTBOX["platform.event_outbox (retrieval only, not live)"] -.->|"does not cover accounting"| PGstore
```

---

## 17. Completion report

### 17.1 Report filenames produced

| # | File | Investigation |
|---|---|---|
| 1 | `M15_LIVE_LEDGER_HASH_FORENSICS.md` | A — live hash/ledger integrity |
| 2 | `M15_PARTIAL_RECEIPT_FORENSICS.md` | B — partial receipt lifecycle |
| 3 | `M15_JS_RUST_CONFORMANCE_FORENSICS.md` | C — 30 conformance divergences |
| 4 | `M15_SQLITE_POSTGRESQL_CONSOLIDATION_MAP.md` | D — SQLite footprint / consolidation |
| 5 | `M15_CROSS_STORE_RECOVERY_FORENSICS.md` | E — cross-store consistency & recovery |
| 6 | `M15_SECURITY_AND_TENANT_FORENSICS.md` | F — security & tenant isolation |
| 7 | `M15_PRE_DESIGN_GATE_REPORT.md` | synthesis + decision gate |

### 17.2 Investigations completed

**A, B, C, D, E, F: all completed.** Every one contains observed evidence, explicit classifications, and a findings register.

### 17.3 Blocked or partial (and why)

| Item | Status | Reason |
|---|---|---|
| Re-run the Rust A–J idempotency matrix | **BLOCKED** | `cargo` absent; binaries cannot be rebuilt or verified against sources |
| Prove the conformance Rust results correspond to the current sources | **BLOCKED** | same; mtimes are consistent but unverifiable |
| Reproduce a chain fork / concurrent post | **BLOCKED** | requires concurrent writes; not authorised (read-only) |
| Reproduce the `approved`-stuck state | **BLOCKED** | requires killing a process between two commits (mutation) |
| Verify security findings against a running service | **NOT PERFORMED** | starting `server.js` runs SQLite migrations — a mutation |
| PostgreSQL grants per role | NOT INSPECTED | not needed: RLS absence is decisive |
| Production deployment state | **UNKNOWN** | no production system accessible or identified |

### 17.4 Files or databases modified

- **Databases: none.** PostgreSQL: `SELECT` only, in `default_transaction_read_only=on` sessions. SQLite: opened read-only (`mode=ro`). No write, DDL, migration, seed or repair.
- **Tracked files: none.** `git status` shows the same 10 tracked modifications as at the baseline (verified at the end: `git diff --stat` unchanged in composition).
- **Files created:** the seven reports above (all untracked, in the repository root) — the requested deliverables.
- **Files created outside the repository:** `/tmp/patprobe.js` (a copy of the conformance harness with two lines changed, used to isolate the semantic divergence from the harness defects) and `/tmp/*.tsv` scratch files.

### 17.5 Tests run

| Command | Where | Effect |
|---|---|---|
| `node scripts/conformance.js` | `/tmp` throwaway cluster (port 55440) | cluster created and destroyed; **30 divergences** |
| `node scripts/conformance.js` + `PAT_TENANT_ID`/`PAT_ORGANISATION_ID` | same | **30 divergences**, cause now `platform.operation` missing |
| `node /tmp/patprobe.js` (repo script + 002/011) | `/tmp` cluster (port 55441) | **15 divergences**; trial balance/stock/batches/chain identical |
| `bash scripts/pg-drift.sh postgres://…/core` | live, read-only | 22 declared tables missing, 0 extra |
| Python `sha256` recomputation (ledger events, 13 rows; documents, 15 files) | in-memory | 13/13 and 15/15 |
| `psql` catalog queries | live, read-only | table/function/trigger/index/policy inventory |

No test wrote to a live database. No test ran against the repository's own database files. No `cargo`/`npm test` was run (toolchain absent / not needed).

### 17.6 Is the working tree unchanged?

**No — and this is reported, not silently accepted (stop condition, brief §11).**

At baseline the tree had 13 untracked entries. At the end it has **22**, and one tracked file was re-modified **during** this investigation by **another process**:

| File | mtime | Author |
|---|---|---|
| `PPR_BUSINESS_OPERATION_OWNERSHIP_MAP.md`, `PPR_DATABASE_CONNECTION_OWNERSHIP_MAP.md`, `PPR_RUNTIME_OWNERSHIP_FORENSICS.md` | 13:31:31 | not this investigation |
| `PPR_RUNTIME_ARCHITECTURE_DECISION_GATE.md`, `PPR_RUNTIME_ARCHITECTURE_OPTIONS.md`, `PPR_TRANSACTION_BOUNDARY_FORENSICS.md` | 13:33:35 | not this investigation |
| `documents/ACCOUNTING_*` (4 files), `documents/PAT_IA_LEDGER_COMPLIANCE_REQUIREMENTS.md` | 13:56–14:03 | not this investigation |
| `documents/ACCOUNTING_DOCUMENTS_REGISTRY.md` (tracked, modified again) | 14:03:11 | not this investigation |

A concurrent π session (`~/.pi/agent/sessions/…/2026-11-27T13-10-54-…jsonl`, last write 14:04) is the likely author. **None of these were written, edited or removed by me.** Their existence means:

- my §2/§3 conclusions about *code and databases* are unaffected (those files are documentation, not code);
- the **documentation surface changed mid-investigation**, so any later reference to "the repository's accounting standards" must specify which version;
- the concurrent `PPR_*` set appears to cover the same ground as reports E (transaction boundaries) and F (ownership). **It was not cross-verified here** — classification: `DOCUMENTED` (by another agent), overlapping, unaudited by this investigation. If those reports disagree with mine, the disagreement is unresolved and must be adjudicated rather than merged.

**Recommendation:** before M15.2 design begins, freeze the working tree and re-baseline, so that the design record cites one coherent document set.

### 17.7 Is M15.2 ready for design?

**No. Blocked pending evidence.** Nine specific blockers, each with an owner decision (§15):

| # | Blocker | Owner decision |
|---|---|---|
| 1 | The design target database is undefined (live is legacy and cannot run current code) | Q1 |
| 2 | Whether the 13 live events must remain verifiable is undecided | Q2, Q9 |
| 3 | SQLite's role is documented incorrectly (`db-bootstrap.sh`) and its scope (eliminate vs minimise) is undecided | Q3 |
| 4 | The approval record's destination is undecided, and it currently splits the human decision from the money | Q4 |
| 5 | `source_ref` semantics are undefined (five meanings in use) | Q6 + B §8 |
| 6 | The parent-order entity does not exist, so "receipt against a line" has no referent | B §8 |
| 7 | JS and Rust disagree on duplicate semantics, and the gate cannot detect identity regressions | Q6, C §4 |
| 8 | No tenant column exists in the books and no RLS is deployed | Q10 |
| 9 | No backup/restore/RPO exists, so no migration can be declared reversible | E §6 |

**What *is* ready:** the evidence base. Six of the ten questions in §15 can be answered from these reports alone without further investigation. The remaining four (Q1, Q2, Q3, Q4/Q7) are **owner decisions, not investigations**.

---

*This is a forensic investigation and a decision gate. It does not authorise, propose as approved, or implement M15.2. No code, schema, migration, database or test was modified. Nothing was committed or pushed.*
