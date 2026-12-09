# H1 Revision 2 — SQLite elimination and durable-state map

**Companion to** the H1 Revision 2 specification (§5, §6) and acceptance matrix (group F).
**Date:** 2026-12-09 · **Baseline:** H1 worktree, HEAD `1e1ef19` (0 commits) · **Status:** `SPECIFICATION — NOT IMPLEMENTED`

**Method.** Every SQLite table declared under `migrations/*.sql` was extracted mechanically (50 tables), and every
PostgreSQL table in `schema.sql` + `migrations/pg/*.sql` was extracted for destination matching. Consumer evidence comes
from the modules read for this assignment (`server.js`, `ledger/*`, `documents/*` headers). **No table is classified as
"safe to drop" on schema alone.**

**Confidence:** `V` = schema + at least one consumer read; `S` = schema only, consumer not traced (mark `[U]`, needs
investigation).

**Guiding rule (assignment §2.3, §6):** a durable record may not be replaced by volatile memory; a table with no verified
destination is a **blocker**, not an opportunity to delete data.

---

## 1. Runtime SQLite uses (as opposed to schema declarations)

| Use | Evidence | Class | Note |
|---|---|---|---|
| Production application opens `pat.db` read-write at boot | `server.js:47-50` (`better-sqlite3`, `new Database(patDbPath)`) | **durable** | this single handle makes every SQLite table below reachable by the app |
| Runtime database file | `var/pat.db` (gitignored, `.gitignore` "SQLite runtime database") | **durable** | the authoritative store for approval state today |
| Test doubles | `tests/{helpers,document-diagnostics,agent-reply,ingest-agent,xdocs}.js` — `new Database(":memory:")` | **disposable** | correct use; no migration needed |
| Index-reconcile test database | `tests/index-reconcile.test.js:43-44` (temp `pat.db`) | **disposable** | correct use |
| Migration runner | `migrations/index.js` (+ `upgrades/`) | **temporary compatibility** | must be retired with the tables it migrates |
| PostgreSQL bootstrap / provisioning | `scripts/db-bootstrap.sh`, `scripts/provision-app-role.sh` | **PostgreSQL** (not SQLite) | already the durable target |

## 2. Table-by-table map

`Class`: **B** durable business · **W** durable workflow state · **A** durable audit/evidence · **D** derived/rebuildable ·
**C** disposable cache/runtime · **M** temporary migration scaffolding · **?** unknown, needs investigation.
`PG destination`: **EXISTS** = a table of that purpose already exists in PostgreSQL; **PROPOSED** = no table exists, a
destination must be designed; **NONE** = no destination identified.
`State`: **NOT STARTED** / **PARTIAL** / **BLOCKED** (no destination) — matching the assignment's four-way vocabulary.

| # | SQLite table | Migration | Class | PG destination | State | Conf. | Notes |
|---|---|---|---|---|---|---|---|
| 1 | `ledger_proposals` | 019 | **W/B — approval authority** | PROPOSED (`platform.*` proposal/approval design, `OD-4`/M15.5) | **BLOCKED** | V | authority for whether a posting was authorised (`proposals.js:170-195`); highest-risk item in this map |
| 2 | `documents` | 001 | B | **EXISTS** (`core.documents`) — partially overlapping | PARTIAL | V | must reconcile column semantics before cutover |
| 3 | `document_artifacts` | 001 | B (provenance) | PROPOSED | BLOCKED | S | artifact/page provenance; referenced by document pipeline |
| 4 | `document_extractions` | 001 | B + A | PROPOSED | BLOCKED | S | extraction output is evidence for what was read |
| 5 | `document_validations` | 001 | A | PROPOSED | BLOCKED | S | validation history |
| 6 | `document_reviews` | 001 | W | PROPOSED | BLOCKED | S | human review state |
| 7 | `document_actions` | 001 | W + A | PROPOSED | BLOCKED | S | action log |
| 8 | `document_audit` | 001 | A | PROPOSED (generic `platform.audit_event` exists) | PARTIAL | S | audit trail; needs a mapping decision |
| 9 | `xdoc_types` | 003 | B (configuration of a domain object) | PROPOSED | BLOCKED | S | `OD-13` asks whether the Xdoc catalogue is code or editable configuration — unresolved |
| 10 | `xdoc_fields` | 003 | B (configuration) | PROPOSED | BLOCKED | S | same decision as #9 |
| 11 | `xdoc_legs` | 003 | B (domain data) | PROPOSED | BLOCKED | S | document legs; **not** used by posting (inventory audit §3) |
| 12 | `xdoc_types_new` | 004/006 | M | n/a | NOT STARTED | S | migration scaffolding; confirm before retiring |
| 13 | `documents_new` | 008/009 | M | n/a | NOT STARTED | S | scaffolding |
| 14 | `document_actions_new` | 016 | M | n/a | NOT STARTED | S | scaffolding |
| 15 | `period_locks` | 004 | **B — accounting control** | PROPOSED (`ledger.period_lock`?) | **BLOCKED** | S | period closure is an accounting invariant; no PG equivalent exists |
| 16 | `registry_documents` | 005 | B (registry) | PROPOSED | BLOCKED | S | regulatory document registry |
| 17 | `retention_policies` | 007 | B/A (policy) | PROPOSED | BLOCKED | S | retention is a compliance control |
| 18 | `warehouses` | 015 | B (master data) | **EXISTS** (`core.warehouses`) | PARTIAL | V | duplicate master data across two stores — reconciliation required |
| 19 | `work_centers` | 012 | B (master data, costing) | PROPOSED | BLOCKED | S | manufacturing cost accounting is a Rust target |
| 20 | `work_center_rates` | 012 | B | PROPOSED | BLOCKED | S | rates drive valuation |
| 21 | `routings` | 012 | B | PROPOSED | BLOCKED | S | |
| 22 | `work_orders` | 012 | W/B | PROPOSED | BLOCKED | S | |
| 23 | `operation_bookings` | 012 | W/B | PROPOSED | BLOCKED | S | |
| 24 | `cost_rollups` | 012 | **D** (derived) | rebuild from PG cost data | PARTIAL | S | candidate for recomputation rather than migration; **not** authoritative |
| 25 | `persons` | 013 | B (identity) | **EXISTS** (`platform.person`) | PARTIAL | V | duplicate identity store |
| 26 | `work_center_authority` | 013 | W/A | PROPOSED | BLOCKED | S | |
| 27 | `mail_messages` | 013 | B/W | PROPOSED | BLOCKED | S | mail loop is agent infrastructure; classification needs owner confirmation |
| 28 | `mail_attachments` | 013 | B | PROPOSED | BLOCKED | S | |
| 29 | `mail_reports` | 013 | D | PROPOSED | BLOCKED | S | possibly derived |
| 30 | `mail_intake_log` | 014 | A | PROPOSED | BLOCKED | S | |
| 31 | `sessions` | 018 | W (security state) | PROPOSED (`platform` session/authority?) | BLOCKED | S | restart durability matters for revocation, not for convenience |
| 32 | `auth_events` | 018 | A | PARTIAL (`platform.audit_event`) | PARTIAL | S | |
| 33 | `security_scopes` | 024 | B (authority model) | PARTIAL (`platform.policy_versions`) | PARTIAL | S | authorisation must not be split across stores |
| 34 | `security_roles` | 024 | B (authority model) | PARTIAL (`platform.membership`) | PARTIAL | S | |
| 35 | `role_scopes` | 024 | B | PARTIAL | PARTIAL | S | |
| 36 | `person_scopes` | 024 | B | PARTIAL | PARTIAL | S | |
| 37 | `security_audit` | 024 | A | PARTIAL (`platform.audit_event`) | PARTIAL | S | |
| 38 | `platform_settings` | 022 | B (config) | **EXISTS** (`platform.organisation_settings`) | PARTIAL | V | duplicate config authority |
| 39 | `platform_settings_history` | 022 | A | PARTIAL (`platform.platform_config_versions`) | PARTIAL | S | |
| 40 | `jurisdiction_bases` | 022 | B (domain config) | PROPOSED | BLOCKED | S | drives tax/jurisdiction decisions |
| 41 | `tax_rates` | 023 | B (domain) | PROPOSED | BLOCKED | S | tax computation data |
| 42 | `hs_places` | 010 | B (domain) | PROPOSED | BLOCKED | S | house-secretary registers |
| 43 | `hs_sequences` | 010 | B | PROPOSED | BLOCKED | S | sequence authority must be durable |
| 44 | `hs_register` | 010/011 | B/A | PROPOSED | BLOCKED | S | |
| 45 | `hs_deliveries` | 010 | B/W | PROPOSED | BLOCKED | S | |
| 46 | `hs_trace` | 010 | A | PROPOSED | BLOCKED | S | |
| 47 | `hs_workflow_kinds` | 010 | B (config) | PROPOSED | BLOCKED | S | |
| 48 | `document_failures` | 025 | A (diagnostics) | PROPOSED | BLOCKED | S | |
| 49 | `document_failure_history` | 025 | A | PROPOSED | BLOCKED | S | |
| 50 | `extraction_experiments` | 026 | **D/C** (experiment data) | none needed | NOT STARTED | S | candidate for archival outside the business store; owner confirmation |

**Counts (disjoint, they sum to 50):**

| Dimension | Count |
|---|---|
| Durable business/workflow/audit tables (B/W/A) | **44** — including the single critical authority #1 `ledger_proposals` |
| Derived (D) | **3** — #24 `cost_rollups`, #29 `mail_reports`, #50 `extraction_experiments` |
| Temporary migration scaffolding (M) | **3** — #12, #13, #14 |
| State `BLOCKED` (no approved destination) | **33** |
| State `PARTIAL` (destination exists or overlaps, but the stores disagree) | **13** |
| State `NOT STARTED` | **4** — the scaffolding rows plus #50 |

Four of the `PARTIAL` rows have a destination that already exists in PostgreSQL (#2 `documents`, #18 `warehouses`,
#25 `persons`, #38 `platform_settings`); those are **duplicate authorities**, not progress.

> Counting caveat: "EXISTS" does not mean the SQLite table is redundant. `documents`, `warehouses`, `persons`,
> `platform_settings` and the authority tables exist in **both** stores, so they are **duplicate authorities** — the worst
> state of the three, because either store can answer the question differently.

---

## 3. Migration requirements (per durable table)

For each of the 42 durable tables, before retirement:

1. **Destination fixed and reviewed** — schema, ownership, keys, constraints. A destination named "TBD" blocks the cutover.
2. **Row-count and content-hash reconciliation** — every source row has a destination row with the same business key and
   the same content digest; a report lists unexplained differences and must be empty.
3. **Referential integrity after migration** — no orphan child rows (documents→artifacts/extractions/validations, proposals→
   events, work centres→rates→routings).
4. **Idempotent, restartable runner** — re-running after an interruption converges, never duplicates (the runner must key on
   business keys, not on insertion order).
5. **Dual-write window, if used, is explicit and read-only on one side** — never two writable authorities.
6. **Write-path retirement before read-path retirement** — canaries show zero writes to the retired table.
7. **Rollback plan that preserves the source** — the SQLite file is archived, not deleted, until the owner signs the
   reconciliation (and the archive itself is not used by the runtime).

## 4. Live-cache classification

| Candidate | Evidence | Verdict |
|---|---|---|
| `cost_rollups` | derived costing aggregates | **D** — may be recomputed from durable cost data; must not be the only record of a cost |
| `mail_reports`, `extraction_experiments` | outputs of a process | **C** — disposable after retention decision |
| `PAT_LEDGER_CORE=shadow` | `ledger/core.js:124-128` | **not a cache** — a dual authority; must be retired, never repurposed |
| In-process module state (e.g. caches inside `documents/*`) | not enumerable from schema | **C** by definition; must never determine approval/posting |

**No cache technology is justified by current evidence, and none is prescribed.** If one is introduced it must satisfy
acceptance group G. Today the closest thing to a "cache" that answers business questions is `pat.db` — which is durable
but is not PostgreSQL, i.e. the worst of both.

## 5. Remaining dependencies

| Dependency | Blocks |
|---|---|
| Approval destination design (`OD-4`, M15.5) | #1 and all of group B/F |
| Tenant model on ledger (`OD-3`, M15.3) | any destination design that must carry tenant |
| Identity/authority consolidation (`OD-10`, `platform.*`) | #33–#37, #25, #31 |
| Xdoc catalogue decision (`OD-13`) | #9, #10 |
| Period-closure semantics (`OD-7`) | #15 |
| Retention/legal-hold policy | #17, #50 |
| Duplicate master-data reconciliation | #2, #18, #25, #38, #39 |

## 6. Retirement criteria

A SQLite table may be retired only when **all** hold:

1. its destination is `EXISTS`/`PROPOSED` **and approved**;
2. reconciliation is empty of unexplained differences;
3. no runtime write path remains (`grep` + runtime trace);
4. no runtime read path remains except a documented read-only adapter with a removal condition;
5. tests prove the PostgreSQL-only behaviour (group F);
6. the source file is archived per the rollback plan, not deleted.

Until then the table is a **live authority** and must be labelled as such wherever it is documented.

## 7. Verification tests (mapped to the acceptance matrix)

| Requirement | Matrix rows |
|---|---|
| Durable proposal/approval in PostgreSQL | `F-1`, `B-1`, `B-2` |
| Authoritative ops independent of SQLite | `F-2` |
| Lossless, restartable migration with reconciliation | `F-3`, `F-4`, `F-5` |
| Old write paths retired | `F-6` |
| Restart durability | `F-7` |
| Cache non-authority | `G-1`…`G-5` |
| No duplicate authority across stores | `F-5` + a duplicate-authority probe per table pair (#2, #18, #25, #38) |

## 8. What this map is not

It is not a migration plan, not an authorisation to delete, and not a claim that any table has already moved. Fourteen
rows are `PARTIAL` because a destination exists but the two stores disagree — those are **duplicate authorities**, and
the map says so rather than counting them as progress.
