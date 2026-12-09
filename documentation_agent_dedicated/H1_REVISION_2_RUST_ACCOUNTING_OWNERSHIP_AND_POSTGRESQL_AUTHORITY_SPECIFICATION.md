# H1 Revision 2 — Rust accounting ownership and PostgreSQL authority: specification

**Author:** Documentation Engineer (`doc_agent`) · **Date:** 2026-12-09 · **Status:** `SPECIFICATION — NOT IMPLEMENTED`
**Worktree inspected:** `/Users/mehdimottaghi/projects/pat_ia-h1-ledger` · branch `h1-ledger-integrity` · HEAD
`1e1ef196022cbdafbe603912fdcfc56cebd9c9b5` (= base `1e1ef19`, **0 commits**) · 4 tracked `M`, 7 `??`.
**Companions:** `H1_REVISION_2_ACCEPTANCE_TEST_MATRIX.md`, `H1_REVISION_2_SQLITE_ELIMINATION_AND_DURABLE_STATE_MAP.md`,
`H1_REVISION_2_DOCUMENTATION_HANDOVER.md`.

## 0. Evidence classification (used throughout)

| Tag | Meaning |
|---|---|
| `[V]` | **Verified current implementation** — read from source at the stated path/line in the inspected worktree |
| `[A]` | **Verified architectural decision** — recorded by the owner in an artefact (decision register, accepted proposal) |
| `[T]` | **Intended target behaviour** — required by this assignment; not yet implemented |
| `[D]` | **Proposed technical design** — a design this document recommends; not approved |
| `[U]` | **Unresolved dependency** — blocks a requirement and is not decided |
| `[O]` | **Owner decision required** |

A statement is never upgraded by being repeated. Where the assignment's premises differ from the repository, the
repository and the audited evidence win and the difference is stated (see §13.3).

---

## 1. Purpose and scope

This document defines what must be true for PAT_IA to have **one authoritative, durable, auditable accounting
lifecycle** in Rust + PostgreSQL, and it separates that target from what exists today.

**In scope:** accounting posting ownership; approval-to-posting lifecycle; PostgreSQL durable authority; SQLite
elimination for business state; live-cache authority boundary; operation identity/idempotency; chain and seal trust;
tenant isolation dependencies; JavaScript retirement; the acceptance criteria by which all of this is judged.

**Out of scope:** inventory valuation redesign, API architecture, UI, retrieval/RAG, M15.4–M15.9 execution,
implementation. No code, schema, migration, test or Cargo change is made or proposed as a patch here.

---

## 2. Governing architecture

| # | Direction | Status | Evidence |
|---|---|---|---|
| G-1 | Rust owns authoritative business/accounting domain operations | `[A]` owner direction (this assignment §2.1); consistent with existing Rust ledger core | assignment; `crates/patia-accounting/src/{posting,stock,money,model}.rs` `[V]` |
| G-2 | PostgreSQL is the sole durable authority for business and accounting data | `[A]` | assignment §2.2; `schema.sql` ledger/core/platform schemas `[V]` |
| G-3 | SQLite is eliminated as a durable business-data store | `[A]` (M15.8 direction: "elimination, not minimisation") | `M15_MILESTONE_TRACKER.md` M15.8 row `[V]` |
| G-4 | A live cache may exist for coordination but never determines an authoritative outcome | `[T]` | assignment §2.4 |
| G-5 | Approval and posting form one indivisible business operation where the rules require it | `[T]` | assignment §7 |
| G-6 | Duplicated JavaScript accounting/posting implementations are retired | `[T]` | assignment §6 |
| G-7 | H1 protections (T1 chain immutability, T2 posted-event closure, T3 no silent re-chain) remain in force | `[A]` + `[V]` for T1/T2/T3 as shipped in the H1 change set | `schema.sql:554-600`, `migrations/pg/ledger_chain_hardening.sql` |

**A decision is not an implementation.** G-1…G-6 are direction. Only G-7's three protections exist as code, and even
those were audited **FAIL** at Revision 1 because of R1-1 (see §3.4).

---

## 3. Verified current architecture

### 3.1 Two posting implementations exist, and JavaScript is the default authority

| Fact | Evidence | Tag |
|---|---|---|
| JS posting implementation: `ledger/posting.js` (`postJournalEntry`, `handleStockMovement`, journal + stock) | `ledger/posting.js` (396 lines) | `[V]` |
| Rust posting implementation: `crates/patia-accounting/src/posting.rs` (`post_event`, `apply_scoped`, `dispatch`) | `posting.rs:99-140`, `:145-215` | `[V]` |
| Mode selector, **default `js`** | `ledger/core.js:16-18, 33, 121` | `[V]` |
| `shadow` mode posts in JS **and** calls Rust | `ledger/core.js:124-128` | `[V]` |
| `reverse()` always executes in the JS core, including in `rust` mode | `ledger/core.js:155-158` | `[V]` |
| The application HTTP layer uses `ledgerCore.apply` | `server.js:30, 1008, 2710` | `[V]` |
| Rust HTTP API exposes `POST /api/ledger/apply` → `apply_scoped` | `crates/patia-api/src/server.rs:225, 639` | `[V]` |
| No stock-specific Rust route; the app's stock posting is JS | inventory audit §3 (`INVENTORY_ACCOUNTING_INTEGRITY_MIGRATION_AUDIT.md`) | `[V]` |

**Consequence.** "Rust owns accounting" is **not** true today: the production default posts in JavaScript, and the Rust
path is an alternative executor used by the conformance harness and the API, not by the application.

### 3.2 The Rust path cannot run against the base schema

| Fact | Evidence | Tag |
|---|---|---|
| Rust idempotency claims identity in `platform.operation` | `posting.rs:8-9, 175-205`; comment at `:218` states the table is `FORCE RLS` | `[V]` |
| `platform.operation` is **not** in `schema.sql` nor in `migrations/pg/{002,003}` | `grep` over `schema.sql`, `migrations/pg/*.sql` → no match | `[V]` |
| It exists only as `migrations/pg/proposed/011_operation_identity.sql` ("proposed") | file header | `[V]` |
| `platform.*` tenancy tables exist (`tenant`, `organisation`, `membership`, `person`, `policy_versions`, …) | `schema.sql` | `[V]` |

**Consequence.** Rust authoritative posting is **not deployable** on a base-schema database; it requires the unapplied
`011` migration. Any acceptance test of "Rust is authoritative" must first decide the fate of `011`.

### 3.3 JavaScript owns the approval lifecycle, in SQLite

| Fact | Evidence | Tag |
|---|---|---|
| Proposals/approvals live in SQLite `ledger_proposals` | `migrations/019_ledger_proposals.sql:18-32`; `server.js:47-50` opens `pat.db` | `[V]` |
| `approve()` writes `status='approved'` in SQLite, **then** calls the posting core, **then** writes `'posted'` | `ledger/proposals.js:170-195` | `[V]` |
| The code states the intent: "Record the decision first: if the posting fails, the approval is still evidence" | `ledger/proposals.js:171-173` | `[V]` |
| Status set: `proposed/approved/rejected/posted/failed` (SQLite CHECK constraint) | `migrations/019:25-26` | `[V]` |
| Separation of duties exists in JS (self-approval refused except operator/admin, flagged) | `ledger/proposals.js:150-168` | `[V]` |

**Consequence.** Approval (SQLite) and posting (PostgreSQL) are **three separate durable operations across two
databases**. This is the M15.5 window, verified in code — not a hypothesis.

### 3.4 H1-T2 and the posting order: R1-1 is real and currently unresolved in Rust

| Fact | Evidence | Tag |
|---|---|---|
| Guard: `BEFORE INSERT ON ledger.entries`, refuses when the event's `status='posted'` | `schema.sql:567-582` | `[V]` |
| Both implementations insert the event with `status='posted'` **then** insert lines | JS `posting.js:30,47-50,234`; Rust `posting.rs:102-117` | `[V]` |
| Result: `P0001 Event … is closed`; application posting fails 100% | Revision 1 audit §15.2, reproduced on a disposable cluster | `[V]` |
| JS in the H1 worktree **already carries an uncommitted Revision 2 fix** (insert draft → lines → `UPDATE status='posted'`) | `git diff ledger/posting.js` in the H1 worktree: +21/−1 | `[V]` |
| Rust carried **no** fix at first inspection (T1) | `posting.rs:102-117` unchanged at T1 | `[V]` |
| **At second inspection (T2, later in the same pass) Rust had been edited concurrently** | `git diff crates/patia-accounting/src/posting.rs` → +14/−1: insert now uses a computed `initial_status` (`draft` when the target is `posted`) | `[V]` |
| **That in-flight Rust edit is incomplete: there is no `UPDATE ledger.events SET status='posted'`** | `grep -n "UPDATE ledger.events" crates/patia-accounting/src/posting.rs` → **no match**; the function returns after inserting the lines | `[V]` |
| The target order was independently exercised at DB level: draft+entries→post chains and seals, 3-way concurrency consistent, 0 duplicate seals | Revision 1 audit §9 (L5, `IR`) | `[V]` |

**Consequence.** The change set is **asymmetric and moving**: JavaScript was half-migrated first (uncommitted, unverified), and during this pass the Rust file was edited too — but the Rust edit **inserts `draft` and never transitions to `posted`**, so as it stands the Rust path would commit an event that is never posted, never chained and never sealed, while returning success. That is a *silent* variant of R1-1 and is more dangerous than the loud failure it replaces. Neither edit is audited. The worktree is no longer the state the Revision 1 audit examined (3 tracked `M` then, 4 at T1 of this pass, 5 at T2).

### 3.5 What the chain and seal actually enforce

| Fact | Evidence | Tag |
|---|---|---|
| `ledger.chain` append-only triggers + privilege layer; `chain_event` is `SECURITY DEFINER` with a fixed `search_path` and an advisory xact lock | `schema.sql:386-449`, `:585-600` | `[V]` |
| Drafts are never chained (`chain_event` returns NULL unless status = `posted`) | `schema.sql:425-429` | `[V]` |
| Posting chains at commit via deferred constraint trigger on `events` (`WHEN NEW.status='posted'`) and on `entries` | `schema.sql:465-491` | `[V]` |
| Sealed-but-unchained is an integrity fault, not a reason to re-chain (H1-T3) | `schema.sql:431-437` | `[V]` |
| `ledger.posting_seal` and `ledger.chain_recovery_log` have **0 triggers**; an owner can delete them with a plain DELETE | Revision 1 audit R1-4 | `[V]` |
| Chain does **not** make history tamper-proof against the owner; it makes owner rewrites deliberate and visible | H1 investigation + audit §18 | `[V]` |

---

## 4. Rust ↔ JavaScript ownership boundary

### 4.1 Capability matrix (current state, not target)

| Capability | Rust state | JS state | Verdict |
|---|---|---|---|
| Accounting posting (journal) | implemented (`post_event`) | implemented (`postJournalEntry`) | **duplicated** |
| Accounting-domain validation (balance, accounts) | `check_balance` + account lookup in SQL | JS equivalent | **duplicated** |
| Event/entry construction | Rust builds SQL from `EventDraft` | JS builds SQL from its own shape | **duplicated** |
| Posting lifecycle (`draft→posted`) | Rust does not transition; it inserts `posted` | Rev-2 fix transitions in-transaction (uncommitted) | **partial** |
| Durable operation identity / idempotency | `platform.operation` claim/complete (table absent from schema) | `uq_events_source_ref_type` + `source_ref = proposal_id` | **partial, split** |
| Transaction coordination | caller owns transaction (`apply_scoped`) | `client` passed in, one transaction | **duplicated** |
| Chain/seal coordination | none (DB triggers do it) | none (DB triggers do it) | **DB-owned** (correct) |
| Approval decisions | **none** | `proposals.js` in SQLite | **JS-owned** |
| Stock movement + valuation | `stock.rs` (CLI/harness) | `handleStockMovement` (production) | **duplicated, JS-authoritative** |
| Reversal | none | `reverse()` (always JS) | **JS-owned** |
| Error classification | string errors mapped in `apply_scoped` | `POSTING_FAILED`/`ALREADY_POSTED` mapping | **duplicated, inconsistent** |

### 4.2 Target boundary

**Rust (sole authority):** posting; domain validation; approval decision that authorises posting; event/entry
construction; lifecycle and state transitions; durable operation identity; transaction coordination; chain/seal
coordination calls; rollback; domain error classification; stock movement/valuation as it migrates.

**JavaScript (retained, non-authoritative):** HTTP adaptation and validation of *shape*; authentication/session
handling; presentation and formatting; document interpretation; agentic workflow that **calls** Rust; retries and
transport concerns.

**JavaScript must not:** approve an authoritative posting; construct or execute the posting SQL; hold a direct-DB
posting fallback; keep a second approval lifecycle; be the durable source of any business fact.

### 4.3 The hidden fallback that exists today

`PAT_LEDGER_CORE` defaults to `js` (`core.js:33`) and `shadow` deliberately executes both. The assignment forbids a
"hidden fallback that can independently post". Today the fallback is not hidden — it is the **default**. Retirement
therefore means changing the default *and* removing the code path, not documenting an existing switch.

---

## 5. PostgreSQL durable authority

**Already authoritative in PostgreSQL `[V]`:** `ledger.{accounts,events,entries,chain,posting_seal,chain_recovery_log,fx_rates,price_index_readings}`;
`core.{documents,items,batches,stock_movements,movement_batch_consumption,movement_account_mapping,warehouses,parties,boms,bom_lines,org_nodes,followups}`;
`platform.{tenant,organisation,person,membership,policy_versions,audit_event,event_outbox,module_registry,feature_flag,platform_config_versions,organisation_settings}`;
schema-migration bookkeeping.

**Authoritative only in SQLite `[V]`:** approval/proposal state (`ledger_proposals`) and every table listed in
`H1_REVISION_2_SQLITE_ELIMINATION_AND_DURABLE_STATE_MAP.md` §2 that carries business meaning (documents and their
extraction/validation/review history, registry documents, work centres and routings, warehouses-as-registered, tax
rates, retention policies, sessions and security roles/scopes, warehouse/house-secretary registers).

**Not a durable authority, but currently used as one `[V]`:** process-local caches inside the JS modules, and the
`pat.db` file itself as the place where a restart recovers approval state.

**Prohibited target states `[T]`:** a durable record whose existence depends on SQLite; a durable record whose
existence depends on a cache entry; a cache that answers "was this approved/posted/committed".

---

## 6. SQLite elimination requirements (summary)

Full inventory, classification and destinations: companion deliverable 3. The normative requirements are:

1. Every SQLite table holding business state must have a named PostgreSQL destination before it is retired. Where no
   destination exists, the table is `[U]` and blocks.
2. `ledger_proposals` (approval state) is the highest-risk item: it is the authority for whether a posting was
   authorised. It must move to PostgreSQL **inside** the same transaction boundary as the posting it authorises (§8).
3. Migration must be idempotent and restartable, with a reconciliation report proving source→destination consistency
   (§D3 §5).
4. Retirement of the SQLite write path must precede retirement of the read path, and a dual-read window must be
   read-only.
5. **No durable record may be replaced by volatile memory** — the assignment forbids it, and so does the evidence: the
   only current durability for approvals is the `pat.db` file.
6. SQLite may remain only for genuinely disposable state (test fixtures, `:memory:` test doubles, caches) — and every
   remaining use must be justified in the map.

---

## 7. Live-cache authority boundary

| Layer | May hold | Must never determine |
|---|---|---|
| **Durable (PostgreSQL)** | events, entries, chain, seals, operation identity/result, proposals/approvals, tenant/identity, audit | — |
| **Derived/rebuildable** | indexes, projections, dashboards, retrieval embeddings, balances materialised for reads | whether something is posted, approved, committed, or durable |
| **Temporary in-process** | request context, transaction handles, retry counters, connection pools | the authoritative outcome of a business operation |

Rules `[T]`:

1. Cache loss, eviction, node failure or restart **must not** change a committed business fact or its visibility.
2. Any cache used for coordination must be reconstructible from PostgreSQL alone; reconstruction must not require the
   cache's prior state.
3. A stale cache entry must never authorise an operation: authorisation is read from durable state inside the
   transaction that acts on it.
4. `PAT_LEDGER_CORE=shadow` and any dual-write path are **not** caches — they are two authorities and must be retired,
   not reused.
5. **No cache technology is prescribed.** None is justified by current evidence; the assignment explicitly leaves this
   open (`[O]` if a cache is introduced).

---

## 8. Approval-to-posting lifecycle

### 8.1 Verified current flow

```
propose()   → SQLite INSERT ledger_proposals (status='proposed')          [durable, DB-A]
approve()   → SQLite UPDATE status='approved'                            [durable, DB-A, commit #1]
            → core.apply(operation) → JS posting → PostgreSQL tx          [durable, DB-B, commit #2]
            → SQLite UPDATE status='posted' | 'failed'                    [durable, DB-A, commit #3]
```

Failure modes that this shape permits `[V]`, by construction:

- approved-in-SQLite + posting-failed-in-PG → `status='failed'`, but the approval is durable (documented intent).
- crash between commit #2 and #3 → posted in PG, `approved` in SQLite: a reader sees "approved but not posted".
- crash between #1 and #2 → approved, never posted, with no automatic recovery.
- retry of `approve()` after an uncertain response → the SQLite guard is `status !== 'proposed'` (`proposals.js:131-137`),
  so a retry is refused as `NOT_PENDING` even when the first attempt's PG commit succeeded — resolution requires manual
  inspection.

### 8.2 Target lifecycle `[T]`

| Stage | Durability | Transaction |
|---|---|---|
| S1 Proposal created (verbatim operation) | PostgreSQL row | own transaction |
| S2 Human decision recorded (approver, note, timestamp, act) | PostgreSQL row | own transaction — **never** opened across human latency |
| S3 Authorised release: verify decision, claim operation identity, create event/entries, post, chain, seal, store result | PostgreSQL | **one transaction** |
| S4 Outcome published to readers | derived | after commit |

Requirements:

1. **No long-running human workflow inside an open transaction.** S1/S2 may be days apart; S3 is milliseconds.
2. S3 is atomic: a failure at any step leaves no event, no entries, no chain row, no seal, no "posted" proposal.
3. "Posted without approval" must be **impossible by construction**, not by convention: the posting transaction must
   read the approval row and refuse if absent/withdrawn, and the approval row must not be mutable after posting.
4. A crash between S2 and S3 leaves an approved-but-unposted proposal that a reconciliation job can find — a documented,
   recoverable state, not an ambiguous one.
5. Recovery after an uncertain S3 response resolves by **operation identity**, never by guessing: the client retries the
   same identity and receives the committed result (§10).
6. Withdrawal/expiry of an approval before S3 must be expressible (`[U]` — no requirement exists today).

### 8.3 What must be verified before this can be called implemented

`ledger_proposals` still in SQLite (`[V]` yes); any approval state in PostgreSQL (`[V]` none); Rust owning approval
(`[V]` no); posting accepting requests without durable approval (`[V]` yes — `/api/ledger/apply` requires only
authentication and `Action::LedgerPost`, not a proposal); M15.5 blocked (`[V]` tracker: `BLOCKED`, blocked by `OD-4`).

---

## 9. H1-T2 lifecycle and transaction design

### 9.1 Adopted sequence (application-order solution — do not weaken T2)

1. `INSERT ledger.events (status='draft')`
2. `INSERT ledger.entries` (all lines)
3. Validate: per-currency debit = credit, accounts exist, amounts positive, currency present
4. `UPDATE ledger.events SET status='posted'` (single controlled transition, same transaction)
5. Deferred constraint triggers at commit: entries-present, balance, `trg_chain_on_post` → `chain_event` → chain row +
   posting seal
6. `COMMIT`

`[V]` step 5's mechanism exists (`schema.sql:465-491`, `chain_event` at `:407-448`); `[V]` the sequence succeeds at DB
level (audit L5); `[T]` it must exist in **both** implementations and be proven through the application path.

### 9.2 Security properties to be proven (not assumed)

| Property | Must hold |
|---|---|
| P1 | Entry insertion is permitted **only** while the event is `draft`, and only inside the transaction that will post it or keep it draft |
| P2 | A posted event cannot receive entries (T2 unchanged) |
| P3 | A posted event's rows cannot be updated or deleted (existing `trg_block_events_mutation`) |
| P4 | `draft → posted` is the only permitted transition; `posted → draft`, `posted → anything` refused |
| P5 | An ordinary caller cannot use `draft` as a back door: creating a draft, committing, then adding lines and posting must not allow altering an event that was **already** posted, and must not allow posting an event whose lines changed after a seal |
| P6 | The transition itself cannot be forged by the application role (the app must not be able to `UPDATE status` on an event it did not create in the same transaction — `[D]` a `SECURITY DEFINER` transition function is one option, not a requirement of this document) |
| P7 | A caller cannot chain, seal or unseal directly (privileges + `REVOKE … FROM PUBLIC`) |

### 9.3 Design constraints for the guard

- The guard must not depend on `ledger.chain` (the H1-T2 fix's whole point: chain rows were deletable by the app role).
- Any solution must keep T2 effective for **older** events, not only for events created in the current transaction.
- The Revision 1 audit's option (a) — tolerate lines for an event row created in the current transaction (`xmin` vs
  current xid) — is **rejected by this assignment** because it preserves the `posted`-first order and therefore keeps
  the two implementations in the refused shape; option (b), application order, is adopted.
- Whatever guard is finally chosen must be tested with a caller that is **not** the owner and **not** superuser
  (`[V]` the current proof used `pat_app`; the production role is unverified — `OD-H1-1`).

---

## 10. Operation identity, idempotency and replay

| Requirement | Mechanism required | Current state |
|---|---|---|
| Same identity + same payload ⇒ one durable operation | unique key on identity + stored request fingerprint; replay returns the stored result | Rust: `platform.operation` (absent from schema) `[U]`; JS: unique `(source_ref, event_type)` only `[V]` |
| Same identity + different payload ⇒ conflict | compare fingerprint, refuse | Rust: `replay()` compares fingerprints `[V]`; JS: none — a second different event with the same `source_ref`/`event_type` is refused by the unique index, which is *not* a payload comparison `[V]` |
| Concurrent identical ⇒ no duplicates | DB unique constraint + claim inside the business transaction | Rust: `claim_operation` (needs `011`) `[V]`/`[U]` |
| Retry after uncertain response ⇒ resolve committed result | read identity in a **new** transaction after `23505` | Rust: `apply_scoped` step 3 `[V]` |
| Failed transaction ⇒ no partial operation | one transaction for identity + effect + result | Rust: yes, when `011` exists `[V]`; JS: identity is the event itself `[V]` |
| Restart/cache loss ⇒ identity and result recoverable | durable row, not memory | `[T]` |

**Tenant in the key `[T]`:** the identity must include tenant and organisation. Today the JS identity is
`(source_ref, event_type)` with **no tenant** (`schema.sql:92-95`), while the Rust identity includes tenant/organisation
(`011`: `(tenant_id, organisation_id, idempotency_key)`). Two tenants using the same source reference therefore collide in
JS (`[V]` schema; `[D]` consequence).

---

## 11. Chain and seal trust boundaries

| Level | Control | Status |
|---|---|---|
| L1 Rust application | Must not bypass DB controls; must call the controlled transition | `[T]` — today Rust writes `ledger.events` directly `[V]` |
| L2 Ordinary application role | No INSERT/UPDATE/DELETE on `ledger.chain`; no EXECUTE on `chain_event`/`append_chain`/`chain_on_post`; append-only triggers | `[V]` (audit N5, T1) |
| L3 Owner | Can rewrite history consistently (verifies `ok=true`); must be a deliberate act (`DISABLE TRIGGER`) | `[V]` inherent; `OD-H1-6/7` |
| L4 Superuser / administrative | Unrestricted; must be a documented, logged, out-of-band act | `[U]` — no logging of superuser acts is specified |
| L5 Recovery | `recover_missing_chain()` is the only re-chain path and leaves a permanent mark in `chain_recovery_log` | `[V]` exists; seals/log have **no triggers** (R1-4) `[V]` |

**Do not claim** "Rust ownership makes the chain tamper-proof". The chain is a tamper-**evident** mechanism with a
privileged-owner escape hatch; the seal is what distinguishes tampering from "never chained", and the seal itself is
currently unprotected `[V]` (R1-4).

---

## 12. Tenant-isolation dependencies

| Fact | Evidence | Tag |
|---|---|---|
| `ledger.{events,entries,chain,posting_seal}` carry **no** tenant/organisation columns | `schema.sql:77-125`, `:290-330` | `[V]` |
| Tenant/organisation exist in `platform.*` with RLS policies (`FORCE RLS` on `platform.operation`) | `schema.sql` platform section; `011` | `[V]` |
| Rust `apply_scoped` sets tenant scope per transaction (`SET LOCAL`) and requires a `Scope` | `posting.rs:218-228`; audit M15.3 matrix scenario 4 | `[V]` |
| The JS posting path sets no tenant scope | M15.3 acceptance matrix scenario 3 (`F4`) | `[V]` |
| Uniqueness is tenant-blind: `uq_events_source_ref_type (source_ref, event_type)` | `schema.sql:92-95` | `[V]` |
| M15.3 is `BLOCKED` (blocked by `OD-3`, `OD-10`) | `M15_MILESTONE_TRACKER.md` | `[V]` |

Target requirements `[T]`: tenant identity carried in the Rust request; tenant stored on every durable accounting row;
RLS enforced for the application role; cross-tenant source-document, approval, posting, inventory and ledger access
refused at the database; acceptance tests marked `BLOCKED` until the schema exists.

**Consequence for this specification:** "JavaScript cannot bypass Rust" and "posted rows are tenant-safe" cannot be
proven while ledger has no tenant dimension. Those acceptance tests are `BLOCKED` on M15.3, not `FAIL`.

---

## 13. JavaScript retirement and compatibility map

### 13.1 Function-level disposition

| Module | Retention | Action |
|---|---|---|
| `ledger/posting.js` — whole module | retire as authority | After Rust parity: delete or reduce to a thin adapter that calls the Rust service. **Not** a fallback. |
| `ledger/posting.js` — `postJournalEntry` | remove authoritative path | replaced by Rust `post_event` through the API |
| `ledger/posting.js` — `handleStockMovement` | migrate to Rust (`stock.rs` exists, CLI-only today) | must not remain the production stock authority |
| `ledger/core.js` — `apply()` selector | keep transport, remove modes | `js` and `shadow` retired; `rust` becomes the only mode, then the switch itself is removed |
| `ledger/core.js` — `reverse()` | migrate | currently always JS (`:155-158`) — an authoritative accounting operation outside Rust |
| `ledger/proposals.js` — approval | replace by Rust-owned approval | SQLite writes retired with `ledger_proposals` |
| `ledger/proposals.js` — `collectEventIds`, listing | keep as read adapter | non-authoritative |
| `server.js:1008/2710` — `ledgerCore.apply` | keep the call site | becomes a call into the Rust contract; no JS posting branch |
| `server.js:29-30` — requires | reduce | must not require a posting module that can post |

### 13.2 Compatibility surface that must not break silently

| Item | Evidence |
|---|---|
| Response/error text matched by tests (`/closed/i`, `ALREADY_POSTED`) | Revision 1 audit §15.1; `proposals.js:196-199` |
| `verify_chain()` result shape `(seq, event_id, ok, reason)` | `schema.sql:505-520` |
| API contract `POST /api/ledger/apply` body `{op}` + bearer token | `crates/patia-api/src/server.rs:225`; `ledger/core.js:74-84` |
| `GET /api/ledger/{accounts,events,verify-chain,trial-balance}` | `server.js:1016-1274` |

### 13.3 Test files that reference the JS posting implementation — verified count is **five**, not three

| File | How it references `ledger/posting.js` |
|---|---|
| `tests/pg-posting-core.test.js:38` | `require("../ledger/posting")` — exercises the module |
| `tests/fx-boundary.test.js:34` | `require("../ledger/posting")` |
| `tests/ledger-core.test.js:178, 201, 229` | `require.resolve("../ledger/posting")` — asserts the dispatch target |
| `tests/fx-structure.test.js:35` | reads the file **as text** (`read("ledger/posting.js")`) — structural assertions |
| `tests/wave5-structure.test.js:170` | `readFileSync(... "ledger", "posting.js")` — structural assertion |

Retiring or emptying `ledger/posting.js` therefore breaks **three behavioural tests and two structural tests**. The
assignment's "three tests" understates it; the matrix includes all five (`J-1…J-5`).

---

## 14. Implementation dependencies

| # | Dependency | Blocks | Evidence |
|---|---|---|---|
| D-1 | `platform.operation` migration (`011`) applied or re-decided | Rust idempotency, replay, any Rust-authoritative test | `[V]` §3.2 |
| D-2 | R1-1 fixed in **Rust** (JS fix is uncommitted and unverified) | every posting test | `[V]` §3.4 |
| D-3 | R1-2 fixed (`\set ON_ERROR_STOP on` in `001` + runbook) | re-application safety | `[V]` audit R1-2 |
| D-4 | Tenant schema on ledger + RLS (M15.3) | tenant acceptance tests | `[V]` §12 |
| D-5 | Approval state in PostgreSQL (M15.5, `OD-4`) | §8 target, `B`-group tests | `[V]` §3.3 |
| D-6 | Seal/log trigger protection (R1-4) | `H`-group tests | `[V]` §11 |
| D-7 | Production DB role decided (`OD-H1-1`) | all privilege-based tests | `[V]` audit §17 |
| D-8 | `reverse()` ownership decision | completeness of "sole authority" | `[V]` §13.1 |

## 15. Unresolved decisions

| ID | Question | Owner/agent |
|---|---|---|
| U-1 | Where approval state lives and its schema (new PG tables vs extension of `platform.*`) | `[O]` + M15.5 |
| U-2 | Whether the Rust posting API is reached in-process, over HTTP, or both | `[O]`/architecture |
| U-3 | Whether `reverse()` and stock move to Rust in this slice or a later one | `[O]` |
| U-4 | Guard design for P6 (application role may set `status` directly today) | `[D]` + implementer |
| U-5 | Whether a cache is introduced at all; if so, which | `[O]` |
| U-6 | Tenant column strategy for `ledger.*` (per-row tenant vs RLS on source tables) | `[O]` + M15.3 (`OD-3`) |
| U-7 | Recovery semantics for approved-but-unposted proposals | `[O]` |
| U-8 | Fate of `011` and of the "proposed" migrations directory | `[O]` |

## 16. Non-goals

Not in scope: rewriting the application; inventory valuation redesign; UI/agent changes; retrieval; changing H1-T1/T2/T3
semantics; deleting historical evidence; deciding any owner decision; declaring any milestone accepted. This document
also does not choose a cache technology, a queue, or a new communication framework.
