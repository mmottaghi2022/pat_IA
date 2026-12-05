# M15 investigation D — SQLite footprint and PostgreSQL consolidation map

**Mode:** READ_ONLY. SQLite opened only in read-only mode (`file:pat.db?mode=ro`) for schema/count queries; PostgreSQL queried with `default_transaction_read_only=on`. No table was created, altered, dropped, migrated, seeded, backed up or restored. No data was copied between stores.

**Architectural direction under investigation** — stated by the project owner, *not yet implemented*: PostgreSQL becomes the authoritative persistent database; SQLite is minimised to roles with a clear technical justification. This report establishes **what exists today**, **what the gap is**, and **preliminary classifications only**. It does not migrate anything and does not propose approved destinations.

---

## 0. Executive summary

| Fact | Class | Confidence |
|---|---|---|
| There is exactly **one live SQLite database**: `pat.db` (3.4 MB + 2.4 MB WAL) at the repository root. `var/pat.db` is **0 bytes** and is not the store in use. | OBSERVED | High |
| It holds **68 tables** (74 including 6 FTS5 shadow tables), created by **two different mechanisms**: 19 tables by inline `CREATE TABLE IF NOT EXISTS` in `server.js` boot, 25 numbered files in `migrations/` under a `PRAGMA user_version` forward-only runner. | OBSERVED | High |
| It is **not** a cache: it holds **identity and authorisation** (`sessions`, `persons`, `security_roles`, `security_scopes`, `role_scopes`, `person_scopes`, `security_audit`, `auth_events`), the **approval state that gates PostgreSQL postings** (`ledger_proposals`, 175 rows), the **house-secretary legal register with its own hash chain** (`hs_register` 33, `hs_trace` 127), the **tenant-level jurisdiction configuration** (`platform_settings` + 53 history rows), the **document lifecycle and its audit chain** (`documents`, `document_audit` 318), the **document extraction payloads** (`document_extractions` 34), and **production/work-order state** (`work_orders` 26, `operation_bookings` 26). | OBSERVED | High |
| PostgreSQL is **not** a superset of it. The overlapping names are **different objects**: `documents`, `followups` and `warehouses` exist in both stores with different schemas, different keys and different content (live PG `core.warehouses` = `WH-North`/Pittsburgh vs SQLite `warehouses` = `D`/Rotterdam). | OBSERVED | High |
| No SQLite table has a tenant or organisation column except `document_failures` (an incidental `organisation_id TEXT`). | OBSERVED | High |
| There is **no cross-store transaction, outbox, or reconciliation** for the SQLite→PG direction (see report E). | OBSERVED | High |
| **Preliminary classification:** 34 tables should migrate, **1 domain (FTS index) should become ephemeral**, 1 file should be retired, 6 are unresolved, and **no table has a strong technical justification to remain SQLite** — except, arguably, the FTS5 index if it is treated as derived and rebuildable. | INFERRED | Medium |

**The single most important number:** `ledger_proposals` holds **175 rows** and is the *only* record that an approval happened. It lives in SQLite; the ledger effect it authorises lives in PostgreSQL. That is the consolidation's hardest edge, not the document tables.

---

## 1. Store inventory (files)

| Store | Path | Size | Role | Evidence |
|---|---|---|---|---|
| SQLite (live) | `/Users/mehdimottaghi/projects/pat_IA/pat.db` (+ `-wal`, `-shm`) | 3.4 MB / 2.4 MB WAL | all platform/workflow/document/identity state | `server.js:49-51` `path.join(__dirname,"pat.db")`, `new Database(patDbPath)`, `journal_mode=WAL`, `foreign_keys=ON` |
| SQLite (dead) | `var/pat.db` | **0 bytes** | none observed | `find` over the repo; `scripts/start.sh:82-113` honours `PAT_DB`, so this is a stray artefact |
| PostgreSQL (live) | `127.0.0.1:5432/core` | 9.1 MB | ledger + stock + documents-as-operations | `server.js:34` `process.env.DATABASE_URL \|\| postgres://localhost/core` |
| PostgreSQL (test/proposed) | `/tmp` throwaway clusters | ephemeral | conformance + Rust matrix | `scripts/conformance.js:99-110`, `initdb` |
| Filesystem | `var/documents/<yyyy>/<mm>/<dd>/<uuid>/` (+ `quarantine/`) | 47 files | document originals & artifacts | `documents/config.js:22-25`, `documents/store.js` |
| IndexedDB / localStorage | — | — | none found | searched `idb`, `localStorage`, `IndexedDB` — no persistence found |

Other database files: **none** in the repository or the user's home directories used by the app.

---

## 2. Complete SQLite table inventory

Legend — **Creation:** `boot` = inline DDL in `server.js`; `NNN` = `migrations/NNN_*.sql|js`. **Class:** preliminary A–E per the brief. **PG equivalent:** the *existing* object, not a proposal.

### 2.1 Identity, authorisation, audit (security-sensitive)

| Table | Rows | Creation | Primary consumers | Class | PG equivalent today |
|---|---|---|---|---|---|
| `persons` | 22 | boot (+013, 024) | `kernel/session.js`, `kernel/authority.js`, `security/people.js`, `mail/intake.js` | **A** | `platform.person` (002, **not applied live**) |
| `sessions` | 136 | 018 | `kernel/session.js`, `security/people.js` | **A** | none (no PG session store) |
| `auth_events` | 997 | 018 | `kernel/session.js` | **A** | none (`platform.audit_event` is the nearest, different shape) |
| `security_roles` | 10 | 024 | `security/people.js` | **A** | none |
| `security_scopes` | 10 | 024 | `security/people.js` | **A** | none |
| `role_scopes` | 19 | 024 | `kernel/authority.js`, `security/people.js` | **A** | none |
| `person_scopes` | 11 | 024 | `kernel/authority.js`, `security/people.js` | **A** | none |
| `security_audit` | 18 | 024 | `security/people.js` | **A** | `platform.audit_event` (different columns) |
| `delegations` | 0 | boot | `server.js` (decision engine) | **E** | none |
| `decision_points` | 1 | boot | `server.js:464`, `kernel/registry.js` | **E** | none |
| `decision_outcomes` | 0 | boot | `server.js` | **E** | none |
| `approvals` | 0 | boot | `server.js:699` (workflow approvals) | **E** | none |

### 2.2 House secretary (legal correspondence register, hash-chained)

| Table | Rows | Creation | Consumers | Class | PG equivalent |
|---|---|---|---|---|---|
| `hs_register` | 33 | 010, 011, 017 | `documents/house_secretary.js`, `mail/server.js` | **A** | none |
| `hs_trace` | 127 | 010 | `documents/house_secretary.js` (`verifyChain()` at `:186`) | **A** | none (`platform.audit_event` is a different chain) |
| `hs_places` | 4 | 010, 011 | `documents/house_secretary.js` | **A** | none |
| `hs_deliveries` | 1 | 010 | `documents/house_secretary.js` | **A** | none |
| `hs_sequences` | 1 | 010 | `documents/house_secretary.js` (per-corridor numbering) | **A** | none |
| `hs_workflow_kinds` | 1 | 010 | `documents/house_secretary.js` | **A** | none |

### 2.3 Document lifecycle, audit, search

| Table | Rows | Creation | Consumers | Class | PG equivalent |
|---|---|---|---|---|---|
| `documents` | 15 | 001 (+003, 007, 017, 021) | `documents/pipeline.js` (~20 statements), `documents/retention.js`, `documents/auditfile.js`, `memory/retriever.js` | **A** | **name collision:** `core.documents` is a *ledger operation* table (operation_id/operation_type/payload), **not** a document file table |
| `document_extractions` | 34 | 001, 008, 009 | `documents/pipeline.js`, `documents/assemble.js`, `documents/validate.js` | **A** | none |
| `document_artifacts` | 45 | 001, 008, 009 | `documents/pipeline.js`, `search.js`, `auditfile.js`, `index-reconcile.js`, `tools.js` | **A** | none |
| `document_audit` | 318 | 001, 007 | `documents/audit.js` (own `verifyChain()` at `:51`), `pipeline.js`, `ingest-agent.js` | **A** | `platform.audit_event`/`platform.audit_chain` **only if** the JS chain is replaced — the two chains are different implementations |
| `document_reviews` | 17 | 001, 008, 009 | `documents/pipeline.js`, `server.js` | **A** | none |
| `document_validations` | 34 | 001, 008, 009 | `documents/pipeline.js` | **A** | none |
| `document_actions` | 0 | 016 | `documents/pipeline.js:790` (`proposeFromAction`) | **A** | none |
| `document_failures` | 17 | 025 | `documents/diagnostics.js`, `agent-reply.js`, `ingest-agent.js` | **A** | none |
| `document_failure_history` | 5 | 025 | `documents/diagnostics.js` | **A** | none |
| `extraction_experiments` | 2 | 026 | `scripts/audit-documents.js` | **C** | none |
| `document_chunks` (+ `_data`, `_idx`, `_content`, `_docsize`, `_config`) | 28 | 002 | `documents/search.js`, `documents/assemble.js` | **C** | `rag.node` / `rag.embedding` (proposed 005/006), not live |
| `retention_policies` | 3 | 007 | `documents/retention.js` | **A** | none |
| `registry_documents` | 96 | 005 | `documents/registry.js`, `auditfile.js` | **B/C** | none (static reference data) |
| `xdoc_types` / `xdoc_fields` / `xdoc_legs` | 95 / 2242 / 129 | 003, 004, 006 | `documents/xdoc-catalog.js`, `xdocs.js`, `registry.js`, `tools.js`, `routes.js` | **B** | none — see §5.4 (the catalogue may be code, not data) |

### 2.4 Money-adjacent SQLite state

| Table | Rows | Creation | Consumers | Class | PG equivalent |
|---|---|---|---|---|---|
| `ledger_proposals` | **175** | 019, 020 | `ledger/proposals.js` (`propose`/`approve`/`reject`) | **A — highest priority** | `platform.operation` (011, proposed, **different purpose**: identity/retry, not approval) |
| `period_locks` | 0 | 004 | `documents/xdocs.js` (validation rule) | **E** | none |
| `tax_rates` | 0 | 023 | `tax/rates.js`, `ratia-retrieval/src/conflict.rs` | **E** | `ledger.fx_rates` exists (different: FX, not tax) |
| `vendor_terms` | 3 | boot | `pat-ai.js`, `server.js` | **A** | none |
| `vendor_supplies` | 0 | 012 | `server.js` | **E** | none |

### 2.5 Production / cost / warehouse (business state)

| Table | Rows | Creation | Consumers | Class | PG equivalent |
|---|---|---|---|---|---|
| `work_orders` | 26 | 012, 017 | `documents/production.js`, `workcost.js`, `assemble.js`, `routes.js` | **A** | none (`core.items`/`core.stock_movements` do not model orders) |
| `work_centers` | 3 | 012, 013 | `production.js`, `workcost.js`, `mail/intake.js` | **A** | none |
| `work_center_rates` | 3 | 012 | `workcost.js` | **A** | none |
| `work_center_authority` | 6 | 013 | `mail/intake.js` | **A** | none |
| `operation_bookings` | 26 | 012, 017 | `workcost.js` | **A** | none |
| `cost_rollups` | 0 | 012 | `workcost.js` | **C** (derived) | none |
| `routings` | 3 | 012 | `workcost.js` | **A** | none |
| `warehouses` | 1 | 015 | `documents/warehouses.js`, `routes.js`, `assemble.js` | **A** | **name collision:** `core.warehouses` (different rows, different id space) |
| `objects` | 3 | boot (012, 024) | `documents/resolve.js`, `intake.js`, `production.js`, `kernel/registry.js`, `memory/*` | **A** | `core.items` (via `objects.postgres_id`, currently NULL for all 3 rows) |
| `object_specs` | 6 | boot | `memory/retriever.js`, `scripts/presumption-cycles.js` | **A** | none |
| `object_relations` | 1 | boot | `scripts/presumption-cycles.js` | **A** | none |
| `pending_parties` | 2 | boot | `server.js:2974`, `kernel/registry.js` | **A** | `core.parties` (via `postgres_id`, NULL for both rows) |

### 2.6 Workflow, skills, agent, chat

| Table | Rows | Creation | Consumers | Class | PG equivalent |
|---|---|---|---|---|---|
| `workflow_instances` | 49 | boot | `server.js`, `agent-reply.js`, `house_secretary.js`, `memory/*` | **A** | none |
| `workflow_amendments` | 0 | boot | `server.js` | **E** | none |
| `skills` | 4 | boot | `pat-ai.js`, `pat-cli.js`, `xdocs.js`, `house_secretary.js`, `memory/*` | **A** | none |
| `skill_versions` | 4 | boot | `server.js:805` (own hash chain) | **A** | none |
| `pat_traces` | 1169 | boot | `kernel/execute.js`, `server.js:3003` (own hash chain) | **C** (or A if treated as audit) | none |
| `conversations` | 1 | boot | `pat-cli.js`, `server.js` | **C** | none |
| `messages` | 51 | boot | `server.js`, `documents/tools.js`, `routes.js`, `mail/server.js` | **C** | none |

### 2.7 Mail

| Table | Rows | Creation | Consumers | Class | PG equivalent |
|---|---|---|---|---|---|
| `mail_messages` | 19 | 013 | `mail/intake.js`, `mail/server.js`, `server.js` | **A** | none |
| `mail_attachments` | 0 | 013, 017 | `mail/intake.js`, `mail/server.js` | **A** | none |
| `mail_intake_log` | 17 | 014 | `mail/intake.js`, `scripts/agent-mail-reply.js` | **A** | none |
| `mail_reports` | 2 | 013 | `documents/routes.js`, `mail/intake.js` | **A** | none |

### 2.8 Configuration / jurisdiction

| Table | Rows | Creation | Consumers | Class | PG equivalent |
|---|---|---|---|---|---|
| `platform_settings` | 1 | 022 | `settings/jurisdiction.js` | **A** | `platform.platform_config_versions` / `platform.organisation_settings` (002, **not live**) |
| `platform_settings_history` | 53 | 022 | `settings/jurisdiction.js` | **A** | same |
| `jurisdiction_bases` | 3 | 022 | `settings/jurisdiction.js` (via migration seed), `regulators/*` | **B** | none |

---

## 3. Preliminary classification summary

| Class | Count | Tables |
|---|---|---|
| **A — should migrate to PostgreSQL** | 34 | `persons, sessions, auth_events, security_roles, security_scopes, role_scopes, person_scopes, security_audit`; `hs_register, hs_trace, hs_places, hs_deliveries, hs_sequences, hs_workflow_kinds`; `documents, document_extractions, document_artifacts, document_audit, document_reviews, document_validations, document_actions, document_failures, document_failure_history, retention_policies`; `ledger_proposals`; `work_orders, work_centers, work_center_rates, work_center_authority, operation_bookings, routings`; `warehouses, objects, object_specs, object_relations, pending_parties`; `workflow_instances, skills, skill_versions`; `mail_messages, mail_attachments, mail_intake_log, mail_reports`; `platform_settings, platform_settings_history`; `vendor_terms` |
| **B — may remain SQLite** | 4 | `xdoc_types, xdoc_fields, xdoc_legs` (catalogue read at boot, effectively static reference data — and see §5.4: it may belong in code); `jurisdiction_bases`; `registry_documents`; *arguably* `document_chunks` if FTS5 is retained as a rebuildable local index |
| **C — should become ephemeral** | 5 (9 with FTS shadow tables) | `document_chunks*` (derived FTS index), `extraction_experiments`, `cost_rollups`, `pat_traces`, `conversations`, `messages` |
| **D — should be retired** | 1 | `var/pat.db` (0 bytes) |
| **E — unresolved** | 6 | `approvals, decision_points, decision_outcomes, delegations, workflow_amendments, period_locks, tax_rates, vendor_supplies` (7 — all currently 0–1 rows with live code paths but no demonstrated use) |

> Counts overlap because a domain may split (e.g. `pat_traces` is audit-like *or* diagnostic). The list above is **evidence-bounded**, not tidy. `vendor_terms` is listed under A but shares the `core.parties` identity problem of `pending_parties`.

---

## 4. Why "SQLite is the platform side" is not a usable boundary

The existing documentation framing — *"PostgreSQL for accounting/warehouse, SQLite for chat/messages/skills/workflows"* (`server.js:44-46`) — is **not** what the code does. SQLite also holds:

- the **authorisation model** (`role_scopes`, `person_scopes`) and the **session store** that mints every identity;
- the **approval gate for ledger postings** (`ledger_proposals`) — the "human releases the posting" control (Debug_1 H1) is enforced *in SQLite*, while the posting itself is *in PostgreSQL*;
- the **legal register** (`hs_register`/`hs_trace`) with a hash chain, i.e. an audit-trail claim stored outside the authoritative database;
- the **document bytes' index** (`documents.sha256`) — the filesystem→SQLite integrity link, verified 15/15 in report E;
- the **tenant configuration** (`platform_settings` → jurisdiction), which PG's RLS policies do not read.

Any consolidation plan that treats SQLite as "chat and skills" will silently leave identity, approval and legal evidence behind.

---

## 5. Migration candidate analysis (A-class groups)

For each group: source, destination (**"no destination exists"** where true), consumers, transformation, identity compatibility, tenant implication, dependency ordering, transactional requirement, audit/hash implication, backfill, dual-write risk, rollback, tests.

### 5.1 `ledger_proposals` (highest risk, highest value)

| Aspect | Assessment |
|---|---|
| Source | SQLite `ledger_proposals`: `proposal_id TEXT PK, operation TEXT (JSON), operation_type, summary, proposed_by, proposed_role, status CHECK(proposed/approved/rejected/posted/failed), approved_by, decision_note, decided_at, posted_at, ledger_event_ids TEXT(JSON), error, self_approved, created_at` |
| Destination | **No destination exists.** `platform.operation` (011) is identity/retry, not approval; `platform.audit_event` (002) is an event log. Adding an approval table is a **new table**, therefore a decision, not a migration. |
| Consumers | `ledger/proposals.js` (all five functions), `server.js` routes, `scripts/presumption-cycles.js` |
| Transformation | `proposal_id` is a JS-generated UUID *string* → PG `uuid`; `operation` JSON → `jsonb`; `ledger_event_ids` JSON array → `uuid[]` or `jsonb` (existing values must be validated — they are collected from three different result keys, `proposals.js:collectEventIds`) |
| Identity compatibility | `proposal_id` is already used as `ledger.events.source_ref` for the posting it authorises. Any change to its value breaks the `(source_ref, event_type)` guarantee for every posted proposal — **175 rows are at stake**. |
| Tenant implication | No tenant/org column today. A migrated table needs `(tenant_id, organisation_id)`, which must be **backfilled** — and there is no historical record of which organisation each of the 175 proposals belonged to. Any backfill is an assumption. |
| Transactional requirement | **Critical.** `approve()` writes SQLite (`status='approved'`), then PG (the posting), then SQLite (`status='posted'`). Today a crash leaves `approved` with no ledger effect (report E §2). After migration the three writes become one PG transaction — which *improves* correctness and simultaneously **changes the failure semantics** every operator currently relies on. |
| Audit/hash | The approval is evidence of who authorised what. If it moves, `created_by`/`approved_by` string identity must reconcile with `platform.person`/`ledger.events.created_by`. |
| Ordering | Must precede any change to the posting path, and must precede tenant enforcement on the ledger. |
| Rollback | Rows written after cutover exist only in PG; rollback to SQLite requires a reverse migration of the same shape. Plan for it explicitly or accept one-way. |
| Tests before cutover | 175-row parity check (status, decided_at, event ids), replay of an approved-but-unposted row, concurrent approve/approve, approve-with-PG-down. |

### 5.2 Identity and sessions (`persons`, `sessions`, `security_*`, `auth_events`)

| Aspect | Assessment |
|---|---|
| Destination | `platform.person`, `platform.membership` exist in `migrations/pg/002_platform.sql:54,42` — **not applied live**, and **not shaped for sessions** (no session, credential, or role-scope tables). `security_roles/scopes/role_scopes/person_scopes` have **no PG equivalent at all**. |
| Identity compatibility | `persons.person_id` is `TEXT`; `kernel/session.js` and `platform.membership` both key on `person`. `sessions.person_name` is a **name string**, not an id — a migration must resolve names to ids, and duplicate names exist as a possibility (22 persons). |
| Tenant | Roles/scopes are currently global; per-tenant membership does not exist. Migrating without inventing tenant semantics preserves today's behaviour but blocks the intended architecture. |
| Security | Moving the session store changes the authentication path itself. Any cutover window with split stores = one store accepting sessions the other does not know. |
| Hash/audit | `security_audit` and `auth_events` (997 rows) are audit evidence; if they move into `platform.audit_event`, the *shape* changes and the existing rows must be re-signed or explicitly marked as imported with a different schema version. |
| Tests | Login/logout/expiry/revocation, scope resolution (`kernel/authority.js`), and the isolation of a revoked key, all against the new store, plus a parallel-run period. |

### 5.3 Document lifecycle (`documents`, `document_*`, `retention_policies`)

| Aspect | Assessment |
|---|---|
| Destination | **No destination exists.** `core.documents` is a *ledger operation* table (40 `proforma_invoice` rows), not a document-file table. Using it would conflate two different objects under one name. |
| Identity | `documents.document_id` (TEXT uuid) is referenced by `document_audit`, `document_artifacts`, `document_extractions`, `hs_register.document_id`, `work_orders.source_document_id`, `document_actions`, `document_failures`, and by `product tags` on journal lines (`pipeline.js` `tags.document_id`). Moving it moves every one of those references, including rows *already in PostgreSQL* inside `jsonb` tags. |
| Filesystem | `stored_name` + `sha256` are the link to `var/documents`; 15/15 verified (report E). The destination must preserve both columns, or the filesystem link is lost. |
| Hash/audit | `document_audit` has its own `prev_hash`/`hash` chain implemented in JS (`documents/audit.js:28-64`) using **`JSON.stringify` insertion order**, unlike the canonicalised JSON elsewhere. Migrating into `platform.audit_event` (which uses `patia_audit::canonical_json`) **would invalidate historical verification** unless a version marker and dual verifier are provided. |
| Transactional | Document state transitions (`uploaded→queued→converting→…`) are single-store today. Moving them is not transactional with the filesystem: the `stored_name` write and the row insert are already a two-phase-ish sequence (file then row, `pipeline.js:183`). |
| Ordering | After §5.2 (identity) and before any ledger-side `document_id` reference is made authoritative. |

### 5.4 The Xdoc catalogue (`xdoc_types`, `xdoc_fields`, `xdoc_legs`)

2242 field rows across 95 document types — the largest data in the file. It is **seeded from `documents/xdoc-catalog.js`**, which is code. Two possibilities, and they are a decision, not a migration:

- if the catalogue is **code**, drop the tables and read the module (SQLite gains nothing);
- if operators may **edit** types, they are configuration and belong in PG next to `platform.module_registry`.

Nothing in the repository indicates which is intended: the tables are populated by a migration from the JS catalogue, and `documents/xdocs.js` reads both.

### 5.5 Master-data collisions (`warehouses`, `objects`, `pending_parties`)

| Collision | Evidence | Consequence |
|---|---|---|
| `warehouses` | SQLite: 1 row `D` / "Warehouse D — Rotterdam" / `active=1`. PG live: 1 row `WH-North` / "Pittsburgh, PA" / `is_active=t`. Different columns, different ids. | Two warehouses exist in two databases. A stock movement resolves a warehouse **in PG** (`posting.js:126-131`), a document resolves one **in SQLite** (`documents/warehouses.js`). The same movement cannot name the same warehouse through both paths. |
| `objects` → `core.items` | `objects.postgres_id` is the cross-store pointer (`server.js:2960`); all **3 rows are `postgres_id = NULL`** and `promotion_status='pending'`. PG has 30 items. | Document lines resolve to SQLite objects that do not exist in PG; a GRN posting cannot find the item. |
| `pending_parties` → `core.parties` | same pattern, **both rows NULL** | A vendor on a receipt is not the vendor on the ledger. |
| `followups` | SQLite 0 rows; PG `core.followups` 3 rows; two different schemas (`source_operation_id` semantics differ: PG is UUID operation, SQLite is generic) | The kernel's followup tools (`kernel/registry.js`) read the **SQLite** table; the posting path writes the **PG** table (`posting.js:86-99`). A followup created by a posting is invisible to the tool that lists followups — unless the SQLite spelling is empty *because* that path never ran. |

### 5.6 House secretary (`hs_*`)

Durable legal-register state with an append-only trace chain (`hs_trace.prev_hash/hash`, `documents/house_secretary.js:171,186-192`). No PG destination. Migration must preserve: per-corridor sequences (`hs_sequences`, generated numbers like the receipt numbers on documents), the trace chain bytes (its chain uses `JSON.stringify`, so ordering matters), and the `hs_register.document_id` FK into `documents`. **Do not migrate this before §5.3**: every `hs_register` row that names a document becomes a dangling reference if `document_id` changes.

---

## 6. Cross-store references that a consolidation must resolve first

| From (SQLite) | To (PostgreSQL) | Mechanism | Currently valid? |
|---|---|---|---|
| `objects.postgres_id` | `core.items.item_id` | plain TEXT column, no FK, no unique | **No rows populated** (3/3 NULL) |
| `pending_parties.postgres_id` | `core.parties.party_id` | same | **No rows populated** (2/2 NULL) |
| `ledger_proposals.proposal_id` | `ledger.events.source_ref` | string equality, no FK | Valid by construction, unverifiable by constraint |
| `ledger_proposals.ledger_event_ids` | `ledger.events.event_id` | JSON array of text | Valid for posted rows only |
| journal-line `tags.document_id` | `documents.document_id` (SQLite) | JSONB tag | **Cross-store pointer inside PG** — a PG row references a SQLite identity |
| `hs_register.document_id` | `documents.document_id` | FK **within** SQLite | Valid |
| `documents.sha256` / `stored_name` | filesystem | string + directory convention | **Verified 15/15** (report E) |

The `tags.document_id` row is the sharpest: **PostgreSQL already stores references to SQLite identities.** Consolidating SQLite without rewriting those tags leaves the ledger pointing at a retired store.

---

## 7. Proposed migration sequence (ordering only — no implementation authorised)

Constraints that force the order: (i) identity must exist in PG before anything can be tenant-scoped; (ii) `documents.document_id` is referenced by PG `jsonb` tags and by `hs_register`; (iii) `ledger_proposals` gates postings and must move with, not before, the posting path's failure model; (iv) master-data collisions must be resolved before any receipt can post.

| Step | Move | Why here | Blocking dependency |
|---|---|---|---|
| 0 | Decide the three open questions in §9 | Nothing below is safe without them | owner decision |
| 1 | `platform` schema applied in the target environment (002) + `platform.operation` (011) + a **new** approval table decision | Rust core already requires them; the JS core requires none | decision on approval table |
| 2 | Identity: `persons`, `sessions`, `security_*`, `auth_events` → `platform.person` + new session/role tables | Every other table's actor columns become FKs to it | session cutover plan |
| 3 | Configuration: `platform_settings(+history)`, `jurisdiction_bases` → `platform.platform_config_versions` / `organisation_settings` | RLS/scope decisions depend on configuration being scoped | tenant/org backfill |
| 4 | Master data: `warehouses`, `objects`, `pending_parties`, `vendor_terms` → `core.warehouses` / `core.items` / `core.parties` | Removes the double master; unblocks receipt posting | collision resolution (two `WH-North`s / `D`) |
| 5 | Approval: `ledger_proposals` → PG (new table) | Must land with the posting-path change, not before | §5.1 transactional redesign |
| 6 | Documents: `documents`, `document_extractions/artifacts/reviews/validations/actions/failures`, `retention_policies` → new PG tables | Needed before `tags.document_id` can be authoritative | filesystem link preservation |
| 7 | Audit: `document_audit`, `security_audit`, `skill_versions`, `pat_traces` → decided per-chain (`platform.audit_event` or retained) | Each is a hash chain; merging invalidates verification | per-chain versioning decision |
| 8 | Register: `hs_*` | Depends on 6 (document ids) | — |
| 9 | Production: `work_orders`, `work_centers`, `work_center_rates`, `work_center_authority`, `operation_bookings`, `routings`, `cost_rollups` | Depends on 4 (items/warehouses) | — |
| 10 | Workflow/chat traces: `workflow_instances`, `skills`, `skill_versions`, `messages`, `conversations`, `pat_traces` | Lowest integrity risk; do last or make ephemeral | — |
| 11 | Retire the FTS index (`document_chunks`) or replace with `rag.*` | Only after 6 | retrieval parity tests |

**Nothing in this sequence may be executed while the JS and Rust cores disagree about what a duplicate is** (report C §2): the migration's own retry semantics would be defined by whichever core the caller happens to reach.

---

## 8. Rollback and recovery requirements (per step)

| Requirement | Why |
|---|---|
| A **frozen snapshot** of `pat.db` before each step, with its `PRAGMA user_version`, so a step can be reversed at the store level | The migration runner is forward-only (`migrations/index.js:2`); there is no down-migration |
| A **parity report** per step (row counts, key sets, checksums over business columns) | No step has a validator today; the only verification the project performs is `sha256` of documents (report E) |
| A **reverse export** for every table that gains rows after cutover | Rows written post-cutover exist only in PG |
| A **decision record** for every table whose hash chain is re-implemented | `document_audit` and `hs_trace` cannot be re-verified after a format change (report A §6, report C §4) |
| Explicit statement that a PG backup is **not** a Pat_IA backup while these tables remain in SQLite | See report E |

---

## 9. Decisions this report cannot make for the project

1. Is the **Xdoc catalogue** code or editable configuration (§5.4)?
2. Does the approval record (`ledger_proposals`) become a PG table, a `platform.operation` state, or `platform.audit_event` rows (§5.1)?
3. Which `warehouses`/`objects` identity wins when SQLite and PG both hold master data (§5.5)?
4. Are the four SQLite hash chains (`document_audit`, `hs_trace`, `skill_versions`, `pat_traces`) to be preserved byte-for-byte, re-based, or retired (§7 step 7)?
5. Is `pat_traces` (1169 rows of agent trace, hash-chained) audit evidence or disposable telemetry?
6. Must sessions move **before** the ledger gains tenant columns, or can sessions stay local longer? The authentication path is the one migration that can lock operators out.

---

## 10. Findings register (this investigation)

| ID | Finding | Class | Severity | Confidence |
|---|---|---|---|---|
| D1 | SQLite holds identity, authorisation, approval-gate and legal-register state, not just "chat and skills" | OBSERVED | **Critical for the intended architecture** | High |
| D2 | `documents`, `followups`, `warehouses` exist in both stores as **different objects** | OBSERVED | **High** | High |
| D3 | 175 approval records live in SQLite and gate PostgreSQL postings | OBSERVED | **High** | High |
| D4 | PG already stores SQLite identities inside `ledger.entries.tags->>'document_id'` | OBSERVED | **High** | High |
| D5 | Master data is split with `postgres_id = NULL` on every row (3 objects, 2 parties) | OBSERVED | **High** | High |
| D6 | No SQLite table is tenant-scoped (one incidental column) | OBSERVED | **High** | High |
| D7 | Two schema-creation mechanisms (19 boot tables + 25 migrations); no down-migrations | OBSERVED | Medium | High |
| D8 | No parity/validation tooling exists for any table | OBSERVED | **High** | High |
| D9 | `var/pat.db` is a 0-byte artefact | OBSERVED | Low | High |
| D10 | No table has a compelling technical reason to remain SQLite except a rebuildable FTS index; that is a conclusion to be argued, not assumed | INFERRED | Medium | Medium |

---

*Investigation only. No table is authorised to move, and no destination is proposed as approved. Nothing was migrated, seeded, backed up, restored, modified, committed or pushed.*
