# H1 Revision 2 — documentation handover

**Author:** Documentation Engineer (`doc_agent`) · **Date:** 2026-12-09
**Assignment:** specification and acceptance definition for H1 Ledger Integrity Revision 2 and its integration with the
PAT_IA Rust migration. **Documentation only — no code, schema, migration, test, Cargo or register change was made.**

---

## 1. Documents created

| # | File (in `documentation_agent_dedicated/`) | Contents |
|---|---|---|
| D1 | `H1_REVISION_2_RUST_ACCOUNTING_OWNERSHIP_AND_POSTGRESQL_AUTHORITY_SPECIFICATION.md` | 16 sections: governing architecture, verified current state, Rust↔JS boundary, PG authority, SQLite requirements, cache boundary, approval→posting lifecycle, H1-T2 design, identity/idempotency, chain/seal trust, tenant dependencies, JS retirement map, dependencies, unresolved decisions, non-goals |
| D2 | `H1_REVISION_2_ACCEPTANCE_TEST_MATRIX.md` | 63 tests in groups A–J with preconditions, action, expected, failure condition, evidence required, status and dependency; traceability to spec sections, milestones and H1 findings |
| D3 | `H1_REVISION_2_SQLITE_ELIMINATION_AND_DURABLE_STATE_MAP.md` | runtime SQLite uses, all 50 tables classified, PostgreSQL destinations, migration/reconciliation requirements, cache classification, retirement criteria, verification mapping |
| D4 | this handover | what was inspected, verified vs unverified, requirements for Cline, blockers, owner questions |

Every claim in D1–D3 carries an evidence tag `[V] [A] [T] [D] [U] [O]` (defined in D1 §0).

## 2. Worktree and branch inspected

| Item | Actual value | Note |
|---|---|---|
| Path | `/Users/mehdimottaghi/projects/pat_ia-h1-ledger` | existed; not created by this pass |
| Branch | `h1-ledger-integrity` | as stated in the assignment |
| HEAD | `1e1ef196022cbdafbe603912fdcfc56cebd9c9b5` | **= base `1e1ef19`, 0 commits** — the branch carries no commit |
| HEAD tree | `3ef8a788d583ccdaab66f0f183057b65ea4af04d` | identical to `1e1ef19^{tree}` |
| Tracked modifications | **4** `M` | `ledger/posting.js`, `migrations/upgrades/001_wave3_invariants.sql`, `schema.sql`, `scripts/provision-app-role.sh` |
| Untracked | **7** `??` | `H1_LEDGER_INTEGRITY_{IMPLEMENTATION_REPORT,N4_TIMEZONE_DESIGN,REMEDIATION_DESIGN,REMEDIATION_REVISION_1_REPORT}.md`, `migrations/pg/ledger_chain_hardening.sql`, `scripts/ci-h1-{ledger-integrity,t2-mutation}.sh` |
| Commits on branch | **0** | everything is uncommitted working-tree state |

**Concurrent-work risk (material, observed twice).** The Revision 1 audit (2026-12-09) recorded **3** tracked `M`. This
pass observed **two different states**:

| Observation | Tracked `M` | Rust `posting.rs` | JS `posting.js` |
|---|---|---|---|
| Revision 1 audit | 3 | unchanged | unchanged |
| This pass, first inspection (T1) | 4 | **unchanged** (posted-first order) | +21/−1 draft→post fix |
| This pass, final verification (T2) | **5** | **+14/−1, incomplete** — inserts `draft`, has **no** `UPDATE … SET status='posted'` | +21/−1 |

So the Rust side was edited **by another agent during this documentation pass**. The edit is half-applied: with it, Rust
would insert a `draft` event, write its lines, commit, and never post it — no chain, no seal, `status='draft'` — while
returning an event id. That is a **silent** failure mode, not a fix, and it must be completed (or reverted) before any test
in group A or J can pass. Neither edit is committed or audited; the worktree is one edit away from the state the audit
examined at every moment.

I made no modification to this worktree; all inspection was read-only (`rev-parse`, `status`, `diff`, `grep`, `sed`).

## 3. Source files inspected and what each established

| File | What was verified |
|---|---|
| `ledger/posting.js` | JS posting exists; inserts event with status defaulting to `posted`, then lines (`:30,47-50,234`); the worktree diff adds the draft→post sequence |
| `ledger/core.js` | three modes `js` (default) / `rust` / `shadow` (`:16-18,33,121-142`); `reverse()` always JS (`:155-158`); Rust client at `:63-84` |
| `server.js` | opens `pat.db` (`:47-50`); requires `./ledger/core` (`:30`); application posting at `:1008` and `:2710`; read routes `:1016-1274` |
| `ledger/proposals.js` | approval in SQLite: `approved` → post → `posted`/`failed` (`:170-195`); separation of duties with an operator exception (`:150-168`) |
| `crates/patia-accounting/src/posting.rs` | `post_event` inserts `status` then entries (`:102-117`); `apply_scoped` claim/replay/complete against `platform.operation` (`:158-215`); scope comment at `:218` |
| `crates/patia-api/src/server.rs` | `POST /api/ledger/apply` → `apply_scoped` (`:225, 639`) |
| `schema.sql` | `ledger.events` (no tenant column, `:77-98`), `entries` (`:99`), `chain` (`:290`), `posting_seal` (`:313`), `chain_recovery_log` (`:326`), `chain_event` (`:407-448`), deferred triggers (`:465-491`), H1-T2 guard (`:567-582`), chain append-only trigger (`:585-600`) |
| `migrations/pg/ledger_chain_hardening.sql` | T1/T2/T3 hardening objects; `\set ON_ERROR_STOP on` present in this file (`:21`) |
| `migrations/019_ledger_proposals.sql` | SQLite approval schema and its status CHECK |
| `migrations/pg/proposed/011_operation_identity.sql` | `platform.operation` exists **only** as a proposed migration |
| `tests/{pg-posting-core,fx-boundary,ledger-core,fx-structure,wave5-structure}.js` | five test files reference `ledger/posting.js` (three behaviourally, two structurally) |
| `code_review_agent_docs/H1_LEDGER_INTEGRITY_REVISION_1_INDEPENDENT_AUDIT.md` | R1-1…R1-5, the L5/T1/T2/N5 verification, owner decisions OD-H1-1…9 |
| `code_review_agent_docs/INVENTORY_ACCOUNTING_INTEGRITY_MIGRATION_AUDIT.md` | JS core is the production authority; Rust stock path is CLI/harness only; three account-selection mechanisms |
| `M15_MILESTONE_TRACKER.md`, `M15_OWNER_DECISION_REGISTER.md` | milestone states (M15.2 `IN PROGRESS`, M15.3 `BLOCKED`, M15.4 `BLOCKED`, M15.5 `BLOCKED`, M15.7 `NOT STARTED`, M15.8 `IN PROGRESS`, M15.9 `BLOCKED`); `OD-1…OD-14` |

**Not inspected (and therefore not claimed):** the live PostgreSQL database; Rust/PG behaviour by execution (no build in
this pass); `node_modules`-dependent suites; the remaining `documents/*` consumers for the 32 `S`-confidence SQLite rows;
`migrations/upgrades/001` in full (read only through the audit's findings).

## 4. Verified facts (the ones that change decisions)

1. JavaScript is the **default** posting authority (`PAT_LEDGER_CORE=js`); Rust is an alternative used by the API/CLI.
2. The Rust path depends on `platform.operation`, which **does not exist** in `schema.sql` — only in a **proposed** `011`.
3. Approval lives in SQLite and is committed **before** posting, in a different database — three separate durable steps.
4. H1-T2 made the application's posted-first order fail; **JS was half-fixed first (T1) and Rust was then edited
   concurrently but incompletely (T2 — see item 9)**. Neither edit is committed or audited.
5. `ledger.*` has **no tenant columns**, while `platform.*` has full tenancy; the event uniqueness index is tenant-blind.
6. `posting_seal` and `chain_recovery_log` have **no triggers** (R1-4); the chain itself is protected.
7. Retiring `ledger/posting.js` breaks **five** test files, not three (D2 J-1…J-5, J-7 `FAILED` on evidence).
8. SQLite holds **44 durable tables**, of which **13** have a destination that already exists in PostgreSQL — i.e. duplicate
   authorities — and **33** have no approved destination at all.
9. **The Rust half of the R1-1 fix was written by another agent during this pass and is incomplete**: it inserts `draft`
   and never transitions to `posted` (`grep -n "UPDATE ledger.events" crates/patia-accounting/src/posting.rs` → no match),
   so it would commit unposted, unchained, unsealed events while reporting success. Observed at T2; T1 had Rust unchanged.

## 5. Unverified assumptions (explicitly not relied on)

| Assumption | Why unverified | Effect on the documents |
|---|---|---|
| The production database role is `pat_app` (not owner/superuser) | live DB never contacted; audit could not verify (`OD-H1-1`) | all privilege-based tests are conditional; H-1…H-3 re-run required as the production role |
| Rust posting works end-to-end after `011` is applied | no build/execution in this pass; `011` unapplied | D1 §3.2 states the dependency, not a result |
| The JS Revision-2 edit in the worktree is correct | uncommitted, untested, no audit | treated as unverified partial work, never as the fix |
| `pat.db` is the only SQLite authority | no runtime trace performed | D3 marks the file as durable **by code evidence**, with a runtime confirmation required |
| No other JS module posts to the ledger | grep of `ledger/*`, `server.js`, tests; `documents/*` not fully traced | A-5 requires a complete caller inventory before acceptance |
| Postgres 18.6 is the target | audit restricted to 18.6 | stated as an environment condition, not a general claim |

## 6. Requirements for Cline (implementation agent)

1. **Do not implement from D1/D2/D3 as if approved.** They are a specification awaiting owner review; the consolidated
   implementation assignment comes after it.
2. **Fix R1-1 in Rust first** (`post_event`: draft → entries → transition), matching the uncommitted JS edit's semantics —
   then decide whether to keep, replace or delete that JS edit. Do not leave the two implementations in different orders.
   **The in-flight Rust edit present at T2 is incomplete**: it inserts `draft` and never issues
   `UPDATE ledger.events SET status='posted'`, so it would silently commit unposted events. Complete it (add the
   transition) or revert it — do not build on it as if it were the fix.
3. **Do not weaken H1-T2** to accommodate posted-first insertion. The surgical `xmin` option is rejected by the
   assignment; the application-order solution is adopted.
4. **Resolve `platform.operation` (011) before any Rust-authoritative test**: applied, re-designed or replaced. State which,
   and record the decision.
5. **Remove the `js` and `shadow` modes** rather than documenting a switch; `shadow` is a second authority, not a cache.
6. **Migrate or retire `reverse()`** and the stock path explicitly; "Rust owns accounting" is false while either remains JS.
7. **Keep the five test files green** (D2 J-1…J-5). Update them to the replacement path; do not delete assertions.
8. **Apply R1-2**: `\set ON_ERROR_STOP on` in `migrations/upgrades/001_wave3_invariants.sql` and wire the runbook.
9. **Add the missing seal/recovery-log protections** or record the exception (R1-4).
10. **Deliver evidence per test row** — command, environment, role, date, output. A green harness run does not satisfy
    group A.

## 7. Dependencies and blocked acceptance criteria

| Dependency | Blocks (matrix rows) | Owner/agent |
|---|---|---|
| R1-1 fixed in Rust | A-1, A-2, C-1, C-5, J-1…J-6 | Cline |
| `platform.operation` decision/application | A-2, B-4, E-1…E-5 | owner (`OD-2`-class decision; `011` fate) |
| Approval state in PostgreSQL (M15.5, `OD-4`) | B-1, B-2, B-5, B-7, F-1, F-7 | owner + M15.5 |
| Tenant schema on `ledger.*` (M15.3, `OD-3`/`OD-10`) | E-6, I-1…I-5 | owner + M15.3 |
| Seal/log protection | H-5, H-6 | owner decision |
| Production DB role (`OD-H1-1`) | H-1…H-3 as the production role | owner |
| `reverse()`/stock scope | A-6 | owner |

## 8. Questions requiring owner approval

| # | Question |
|---|---|
| Q-1 | Is the **uncommitted JS Revision-2 edit** in the H1 worktree owned by the implementation agent (keep and finish), or should it be reverted and implemented as part of the consolidated assignment? |
| Q-2 | What is the fate of `migrations/pg/proposed/011_operation_identity.sql` — apply, redesign, or replace? Rust idempotency depends on the answer. |
| Q-3 | Does approval move to PostgreSQL **in this slice**, or does this slice cover posting only with approval deferred to M15.5? The specification describes the target; the slice boundary is the owner's. |
| Q-4 | Is `reverse()` in scope for Revision 2? Today it is JS-only and would remain an authoritative accounting operation outside Rust. |
| Q-5 | Does the stock posting path (`handleStockMovement`) move in this slice, or stay JS with a recorded exception? |
| Q-6 | Which existing milestone absorbs this work — M15.4 (one owner per operation) with M15.5/M15.7 as dependencies, or a different mapping? **No milestone was created or changed by this pass.** |
| Q-7 | Is the production deployment role `pat_app`, and is `OD-H1-1` decided? Every privilege-based acceptance test depends on it. |

## 9. Register policy compliance

No milestone was created, renamed, renumbered or re-statused. Requirements were **mapped** to existing milestones after
verifying their current tracker values (§3), and one group (G, live cache) has no suitable milestone and is recorded as
**"Candidate for owner review — no milestone created."**

## 10. Status of this handover

**Not implemented, not accepted.** The documents define what must be true and how it will be judged. Nothing in them
asserts that Rust is authoritative, that PostgreSQL is the sole authority, that approval is atomic, that SQLite is
eliminated, that the chain is immutable against the owner, or that tenant isolation exists.
