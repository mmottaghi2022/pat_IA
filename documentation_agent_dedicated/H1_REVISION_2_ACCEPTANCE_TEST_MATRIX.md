# H1 Revision 2 — acceptance test matrix

**Companion to:** `H1_REVISION_2_RUST_ACCOUNTING_OWNERSHIP_AND_POSTGRESQL_AUTHORITY_SPECIFICATION.md` (sections cited as §n)
**Date:** 2026-12-09 · **Status of every row:** see `Status` column — nothing is marked passed without evidence.

## 0. Status vocabulary and the rule for using it

| Status | Meaning |
|---|---|
| `NOT RUN` | no execution evidence exists for this requirement (the default) |
| `PASSED (DB-level, harness)` | the *database behaviour* was reproduced by an independent audit with a synthetic caller. **Not** proof that the application follows the path |
| `PASSED (verified)` | reproduced through the real application interface, with retained evidence |
| `FAILED` | attempted and contradicted (R1-1 is the current example) |
| `BLOCKED` | cannot be executed until a named dependency resolves |
| `N/A` | requirement does not apply (with reason) |

**Rule (assignment §14, §17):** a passing isolated or harness test is **not** evidence that the production application
follows the tested path. Rows that are green only in a harness are labelled `PASSED (DB-level, harness)` and are not
counted as acceptance.

## 1. Summary

| Group | Tests | PASSED (verified) | PASSED (DB-level, harness) | FAILED | BLOCKED | NOT RUN |
|---|---|---|---|---|---|---|
| A Application path | 6 | 0 | 0 | 0 | 1 | 5 |
| B Approval and posting | 8 | 0 | 0 | 0 | 4 | 4 |
| C Posting lifecycle | 7 | 0 | 3 | 0 | 0 | 4 |
| D Atomicity | 6 | 0 | 0 | 0 | 0 | 6 |
| E Idempotency and concurrency | 6 | 0 | 0 | 0 | 1 | 5 |
| F Durability and SQLite elimination | 7 | 0 | 0 | 0 | **1** | 6 |
| G Live cache | 5 | 0 | 0 | 0 | 0 | 5 |
| H Chain and seal | 6 | 0 | 2 | 0 | 1 | 3 |
| I Tenant isolation | 5 | 0 | 0 | 0 | 5 | 0 |
| J Compatibility and retirement | 7 | 0 | 0 | **1** | 0 | 6 |
| **Total** | **63** | **0** | **5** | **1** | **13** | **44** |

Evidence sources used: `H1_LEDGER_INTEGRITY_REVISION_1_INDEPENDENT_AUDIT.md` (`IR` = independently reproduced),
`H1_LEDGER_INTEGRITY_INDEPENDENT_VERIFICATION.md`, `INVENTORY_ACCOUNTING_INTEGRITY_MIGRATION_AUDIT.md`, and source at the
inspected worktree. No new test was executed for this matrix — it is a specification of what must be run.

---

## A. Actual application path

| ID | Requirement | Preconditions | Action | Expected | Failure condition | Evidence required | Status | Dep |
|---|---|---|---|---|---|---|---|---|
| A-1 | A real application posting request reaches Rust | Rust service running; `PAT_LEDGER_CORE` unset | POST an approvable journal entry through the **application** route (`server.js` → `ledgerCore.apply`) | request observed at Rust (`/api/ledger/apply`); Rust log/trace shows the operation | request served by `ledger/posting.js`; no Rust trace | request log + Rust trace + DB rows with `created_by` | NOT RUN | D-2 |
| A-2 | Rust performs the authoritative posting | A-1 | Inspect the committed rows after A-1 | event + entries + chain + seal + operation result written by the Rust path | any row written by JS SQL | SQL transcript (`ledger.events`, `ledger.entries`, `ledger.chain`, `ledger.posting_seal`, `platform.operation`) | NOT RUN | D-1, D-2 |
| A-3 | JavaScript cannot construct or commit the event | A-1 | Attempt to reach a JS posting function from the running app (module inspection + route sweep) | no reachable code path performs `INSERT INTO ledger.events` from JS | any reachable JS insert path | `grep` of the shipped tree + route map + runtime probe | NOT RUN | D-2 |
| A-4 | No hidden fallback remains | A-3 | Unset `PAT_LEDGER_CORE`; stop the Rust service; attempt to post | posting fails closed; nothing is posted by another core | a post succeeds with Rust down | negative test transcript | NOT RUN | D-2 |
| A-5 | All callers and proposal-execution paths are accounted for | — | Enumerate every `core.apply` / `posting.*` caller (`server.js:1008`, `server.js:2710`, `proposals.js:183`, tools, CLI) and classify each as migrated/retired | every caller either calls Rust or is removed; list complete | an unlisted caller | caller inventory with file:line | NOT RUN | — |
| A-6 | Reversal is Rust-owned or explicitly outside the slice | — | Post, then reverse | reversal executed by Rust; or explicitly recorded as out-of-slice with a blocking flag | reversal still in `ledger/core.js:155-158` without a recorded decision | code path + decision record | BLOCKED | D-8 |

## B. Approval and posting

| ID | Requirement | Preconditions | Action | Expected | Failure condition | Evidence required | Status | Dep |
|---|---|---|---|---|---|---|---|---|
| B-1 | Proposal durably persisted in PostgreSQL | target schema | Create a proposal | proposal row in PostgreSQL; nothing in SQLite | proposal only in `pat.db` | row + `SELECT` from PG; SQLite absent | BLOCKED | D-5 |
| B-2 | Approval decision durably persisted in PostgreSQL | B-1 | Approve | decision row in PG with approver, timestamp, note | decision in SQLite only | row + PG query | BLOCKED | D-5 |
| B-3 | Unauthorised approval is rejected | B-1 | Approve with no actor; with a wrong role; self-approval as non-operator | refused, no state change | any succeeds | 3 negative transcripts | NOT RUN | D-5 |
| B-4 | Posting without required approval is rejected | Rust authoritative path live | POST an operation that requires approval directly to `/api/ledger/apply` | refused; no event | event created | negative transcript + row count | NOT RUN | D-2, D-5 |
| B-5 | Approval→posting transition is atomic | B-1, B-2 | Inject failure after each step (approval write, identity claim, event, entries, transition, chain, seal, result) | no partial state in any case | any partial durable state | 8 failure-injection transcripts | BLOCKED | D-5 |
| B-6 | Retry does not duplicate approval or posting | B-5 | Approve, drop the response, retry | one approval, one posting, same result returned | duplicate rows | transcript + counts | NOT RUN | D-5 |
| B-7 | Interruption and recovery leave no ambiguous state | B-5 | Kill between stages | state is one of: not approved / approved-and-unposted / posted; never contradictory | two databases disagree | state table + reconciliation query | BLOCKED | D-5 |
| B-8 | Withdrawn or expired approval cannot post | target design | Withdraw after approval, then post | refused | posting succeeds | transcript | NOT RUN | U-7 |

## C. Posting lifecycle

| ID | Requirement | Preconditions | Action | Expected | Failure condition | Evidence required | Status | Dep |
|---|---|---|---|---|---|---|---|---|
| C-1 | Draft event creation succeeds | app role, target schema | Create draft | row with `status='draft'` | refused | transcript | NOT RUN | D-2 |
| C-2 | Entries may be inserted during the permitted draft lifecycle | C-1 | Insert balanced lines in the same transaction | accepted | refused | Revision 1 audit §9 (L5) | **PASSED (DB-level, harness)** | — |
| C-3 | Balanced event posts and chains+seals | C-2 | Transition to `posted`, commit | chain row + seal written at commit | no chain/seal | audit §9 (L5) | **PASSED (DB-level, harness)** | — |
| C-4 | Unbalanced event cannot post | draft with unequal lines | Commit | refused by deferred balance constraint | commits | audit §9 (L5) | **PASSED (DB-level, harness)** | — |
| C-5 | Posted event cannot receive entries (H1-T2) | committed posted event | `INSERT INTO ledger.entries` | refused (`Event … is closed`) | insert succeeds | audit §9, §16 (R1-1 reproduction) | NOT RUN (app path) | D-2 |
| C-6 | Posted entries cannot be altered | committed posted event | `UPDATE`/`DELETE` on entries | refused by trigger + privileges | mutation succeeds | negative transcript | NOT RUN | — |
| C-7 | Invalid transitions fail | committed posted event | `UPDATE status='draft'`; `posted→rejected` | refused | accepted | negative transcript | NOT RUN | — |

## D. Atomicity

| ID | Requirement | Preconditions | Action | Expected | Failure condition | Evidence required | Status | Dep |
|---|---|---|---|---|---|---|---|---|
| D-1 | Failure at event creation leaves no partial posting | failure injection | Force insert failure | 0 events, 0 entries | any row | transcript | NOT RUN | — |
| D-2 | Entry-insert failure rolls back the operation | failure injection | Fail on line 3 of 4 | 0 events, 0 entries | event committed | transcript | NOT RUN | — |
| D-3 | Validation failure rolls back | unbalanced draft | Commit | 0 events, 0 entries | committed | transcript | NOT RUN | — |
| D-4 | Posting-transition failure rolls back | revoke UPDATE on events for the app role | Commit | 0 events, 0 entries | posted event without chain | transcript | NOT RUN | — |
| D-5 | Chain/seal failure rolls back the required transaction | inject seal conflict / integrity fault | Commit | whole transaction rolls back | chain without seal, or posted without chain | transcript | NOT RUN | — |
| D-6 | Success commits all required records | happy path | Commit | event + entries + chain + seal + operation row/result + proposal status, all or none | any subset | 6-table query in one snapshot | NOT RUN | D-1 |

## E. Idempotency and concurrency

| ID | Requirement | Preconditions | Action | Expected | Failure condition | Evidence required | Status | Dep |
|---|---|---|---|---|---|---|---|---|
| E-1 | Same identity + same payload replays | committed operation | Repeat request | same result returned; no new rows | second event | transcript + counts | NOT RUN | D-1 |
| E-2 | Same identity + different payload conflicts | committed operation | Change amount, same identity | refused as conflict | second posting | transcript | NOT RUN | D-1 |
| E-3 | Concurrent identical requests do not duplicate | — | 8 parallel identical requests | 1 committed operation, 8 identical results | >1 event/entry/chain/seal | concurrency transcript | NOT RUN | D-1 |
| E-4 | Retry after uncertain response resolves | drop response after commit | Retry same identity | committed result returned | conflict error for its own commit | transcript | NOT RUN | D-1 |
| E-5 | No duplicate chain, entries or seal | E-3 | Inspect tables | exactly 1 of each | duplicates | counts | NOT RUN | D-1 |
| E-6 | Identity is tenant-scoped | M15.3 schema | Same `source_ref`+`event_type` in two tenants | both succeed, distinct | unique violation across tenants | transcript | BLOCKED | D-4 |

## F. Durability and SQLite elimination

| ID | Requirement | Preconditions | Action | Expected | Failure condition | Evidence required | Status | Dep |
|---|---|---|---|---|---|---|---|---|
| F-1 | Durable proposal/approval records exist in PostgreSQL | target schema | Create + approve | rows in PG | any authority in SQLite | PG query | BLOCKED | D-5 |
| F-2 | Authoritative operations do not depend on SQLite | app running | Make `pat.db` unreadable, then post | posting succeeds | posting fails | ablation transcript | NOT RUN | D-5 |
| F-3 | Migration preserves every existing record | populated SQLite | Migrate | source count = destination count; content hashes match | any loss | reconciliation report | NOT RUN | D-5 |
| F-4 | Migration is restartable | F-3 | Kill mid-migration; re-run | converges to the same final state; no duplicates | duplicates/loss | second-run transcript | NOT RUN | D-5 |
| F-5 | Reconciliation proves source↔destination | F-3 | Run reconciliation | zero unexplained differences | unexplained rows | report | NOT RUN | D-5 |
| F-6 | Old SQLite write paths are retired | F-3 | Exercise every former writer; grep runtime tree | no writes to retired tables; code removed | any writer remains | grep + runtime trace | NOT RUN | D-5 |
| F-7 | Process restart does not lose committed state | F-1 | Restart the app | committed state intact; no reliance on in-process state | state lost/changed | restart transcript | NOT RUN | D-5 |

## G. Live cache

| ID | Requirement | Preconditions | Action | Expected | Failure condition | Evidence required | Status | Dep |
|---|---|---|---|---|---|---|---|---|
| G-1 | Cache loss does not lose committed business state | any cache present | Flush it | state intact | state lost | transcript | NOT RUN | U-5 |
| G-2 | Eviction does not reverse approval/posting | G-1 | Evict during/after posting | outcome unchanged | outcome changes | transcript | NOT RUN | U-5 |
| G-3 | Stale cache cannot authorise | prime stale "approved" | Attempt posting | durable read refuses | post succeeds | transcript | NOT RUN | U-5 |
| G-4 | Cache is reconstructible from PostgreSQL | empty cache | Start | cache rebuilds; reads correct | requires cache to serve | transcript | NOT RUN | U-5 |
| G-5 | Concurrency correct without process-local state | two nodes | Concurrent posting | one committed operation | duplicates | transcript | NOT RUN | U-5 |

*(If no cache is introduced, G-1…G-5 are `N/A` with that reason recorded — currently `U-5` is open.)*

## H. Chain and seal

| ID | Requirement | Preconditions | Action | Expected | Failure condition | Evidence required | Status | Dep |
|---|---|---|---|---|---|---|---|---|
| H-1 | Ordinary app role cannot write the chain | `pat_app` | INSERT/UPDATE/DELETE `ledger.chain` | `42501` | any success | audit §8 (N5), §5 (N1) | **PASSED (DB-level, harness)** | — |
| H-2 | Unauthorised mutation attempts are rejected | non-owner role with grants | UPDATE chain | trigger raises `42501` | success | audit §5 (T1 defence in depth) | **PASSED (DB-level, harness)** | — |
| H-3 | Unauthorised deletion is rejected | app role | DELETE chain row | refused | success | transcript | NOT RUN | — |
| H-4 | Privileged recovery is traceable | sealed event, missing chain | `recover_missing_chain()` | row in `chain_recovery_log` with actor+reason; `verify_chain` reports the fault before recovery | silent rebuild | audit §11 (N10) + transcript | NOT RUN | — |
| H-5 | Owner/superuser limits are explicit | — | Review docs; delete a seal as owner | documented limitation; deletion is a deliberate act **or** refused | deletion is a plain DELETE with no record | `OD-H1-6`, `OD-H1-7`; audit R1-4 | BLOCKED | D-6 |
| H-6 | Seal and recovery-log rows are tamper-evident | any | DELETE a seal / log row as app role and as owner | refused for app role; owner act recorded | table is trigger-free for everyone | trigger count + transcript | NOT RUN | D-6 |

## I. Tenant isolation — all `BLOCKED` on M15.3 (ledger tables have no tenant columns)

| ID | Requirement | Preconditions | Action | Expected | Failure condition | Evidence required | Status | Dep |
|---|---|---|---|---|---|---|---|---|
| I-1 | Cross-tenant posting is rejected | tenant columns + RLS | Post into another tenant | refused by RLS | succeeds | transcript | BLOCKED | D-4 |
| I-2 | Cross-tenant approval is rejected | B-1 | Approve another tenant's proposal | refused | succeeds | transcript | BLOCKED | D-4 |
| I-3 | Cross-tenant source-document reference is rejected | tenant-aware FK | Reference another tenant's document | refused | succeeds | transcript | BLOCKED | D-4 |
| I-4 | Cross-tenant reads/writes are rejected at the database | FORCE RLS | Query without tenant context; query with a forged tenant | 0 rows / `42501` | rows returned | transcript | BLOCKED | D-4 |
| I-5 | Identical `source_ref` in two tenants does not collide | tenant-scoped unique index | Post the same reference in A and B | both succeed | unique violation | transcript | BLOCKED | D-4 |

## J. Compatibility and retirement

| ID | Requirement | Preconditions | Action | Expected | Failure condition | Evidence required | Status | Dep |
|---|---|---|---|---|---|---|---|---|
| J-1 | `tests/pg-posting-core.test.js` passes against the retired module or its adapter | — | Run suite | passes, or test updated to the adapter with the same assertions | failure or deletion of assertions | test output | NOT RUN | D-2 |
| J-2 | `tests/fx-boundary.test.js` passes | — | Run | passes | failure | output | NOT RUN | D-2 |
| J-3 | `tests/ledger-core.test.js` dispatch assertions updated to the single core | — | Run | passes with the new dispatch | failure | output | NOT RUN | D-2 |
| J-4 | `tests/fx-structure.test.js` structural assertion updated | — | Run | passes against the replacement structure | broken | output | NOT RUN | D-2 |
| J-5 | `tests/wave5-structure.test.js` structural assertion updated | — | Run | passes | broken | output | NOT RUN | D-2 |
| J-6 | Existing API contracts preserved | — | POST/GET the documented endpoints | same status/shape/error text (`/closed/i`, `ALREADY_POSTED`) | changed contract | transcript + diff | NOT RUN | D-2 |
| J-7 | No unrelated functionality silently retired | — | Review the retirement diff | only posting/approval/reversal paths touched | unrelated removal | review record | **FAILED** | — |

**J-7 is `FAILED` today, on evidence, not on speculation:** retiring `ledger/posting.js` (or emptying it) breaks **five**
test files — three behavioural (`pg-posting-core`, `fx-boundary`, `ledger-core` ×3 references) and two structural
(`fx-structure:35`, `wave5-structure:170`). The assignment's premise of "three tests" understates the blast radius by two.

---

## 2. Traceability to requirements and H1 findings

| Test group | Specification section | Milestone home (verified current status) |
|---|---|---|
| A | §4, §13 | M15.4 `BLOCKED` (one owner per operation; JS/Rust conformance) |
| B | §8, §10 | M15.5 `BLOCKED` (recoverable approval→posting; `OD-4`) |
| C | §9 | M15.7 `NOT STARTED` (ledger integrity); H1-T2 `[V]` |
| D | §9, §10 | M15.7 + M15.2 `IN PROGRESS` |
| E | §10 | M15.1 `VERIFIED` (identity) + M15.2 (`011` unapplied) |
| F | §5, §6 | M15.8 `IN PROGRESS` (SQLite elimination) |
| G | §7 | no milestone — **candidate for owner review — no milestone created** |
| H | §11 | M15.7 `NOT STARTED`; R1-4 open |
| I | §12 | M15.3 `BLOCKED` (`OD-3`, `OD-10`) |
| J | §13 | M15.4 `BLOCKED` |

**H1 findings traced:** R1-1 → A-1…A-4, C-1, C-3, C-5, D-2; R1-2 → dependency D-3 (guard invocation, not a test row here);
R1-3 → the "application order" precondition of C-2/C-3; R1-4 → H-5, H-6; R1-5 → N/A (harness self-report, not a product
requirement); H1-T1 → H-1…H-3; H1-T2 → C-5…C-7; H1-T3 → H-4.

## 3. What would have to be true to change the summary

| Current blocker | Test rows that unblock | Unblocked by |
|---|---|---|
| R1-1 not fixed in Rust | A-1, A-2, C-1, C-5, J-1…J-6 | D-2 |
| `platform.operation` absent from schema | A-2, B-4, E-1…E-5 | D-1 |
| Approval in SQLite | B-1, B-2, B-5, B-7, F-1, F-7 | D-5 |
| No tenant columns on ledger | E-6, I-1…I-5 | D-4 |
| Seal/log trigger-free | H-5, H-6 | D-6 |
| Owner decision on production role | privilege-based tests H-1…H-3 re-run as the production role | D-7 |

No row may be marked `PASSED (verified)` on the basis of a harness run, an isolated SQL transcript, or a code reading.
