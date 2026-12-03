# M12 Stage 0–4 — implementation report (disposable PostgreSQL only)

**Branch:** `m12-p0a-isolation` · **Base:** `main` @ `0f3d55e` · **Date:** 2026-12-03
**Environment:** disposable PostgreSQL clusters created and destroyed by the scripts below. No live
database, role, schema, migration, index or configuration was touched.

---

## A. Executive result

**Implemented and verified:**

* the restricted application role `pat_app` (`NOSUPERUSER`, `NOBYPASSRLS`, owns no protected table,
  cannot create roles, alter policies, disable RLS, create tables in protected schemas or truncate);
* effective row-level security as a **reviewed proposal** (`004_rls_hardening.sql`): `FORCE` on five
  platform tables, `NULLIF`-guarded tenant predicates that fail closed silently, `WITH CHECK` on the
  audit table, and an organisation membership predicate;
* a **scoped transaction** primitive in `patia-persistence` (`Scope`, `ScopedTransaction`,
  `Database::scoped`) using transaction-local `set_config`, refusing a mid-transaction scope change;
* **policy resolution** in `patia-runtime` (`policy::authorise`) returning an `AccessScope` — tenant,
  organisation, configuration version — rather than a boolean, with four new permission codes;
* an **audit writer** in `patia-audit` (`record`, `last_hash`, `SignatureStatus`), now the single path
  for audit events, with `signature_status = NOT_VERIFIED` recorded rather than implied, and the
  runtime's inline insert removed;
* the **RLS impact map generated from PostgreSQL's catalogue** (36 tables, every schema, including the
  ones with no RLS), so the table nobody thought of cannot be missing;
* the M12 schema renumbered against the **verified** migration history: `004_rls_hardening.sql`
  (P0b) and `005_rag_joint_index.sql` (M12) — the history holds `002_platform`, `003_fx_rates`, so 004
  and 005 are the next numbers, and RLS precedes the RAG schema because the RAG policies assume it.

**Incomplete, by instruction:** nothing is applied to production; `patia-api` still connects with
`PAT_PG_DSN` and does not construct an `ExecutionContext`; the JS backend still defaults to the owner
role; no RAG index exists or is activated; the organisation boundary is enforced in policy and tested,
but no table filters by organisation yet (that needs an organisation column on the tables a retrieval
reads — an M12 schema decision).

**Ready for the next integration stage?** Yes for M12 schema work (Stage 4 passed); **no** for
production activation, which requires the credential switch in §H.

---

## B. Impact map

Full catalogue-generated table: `documents/M12_RLS_IMPACT_MAP.md` §2 (36 tables: 6 ledger, 12 core,
11 platform, 7 rag).

| Area | Finding |
|---|---|
| **Tables** | `ledger` (6) and `core` (12) have **zero** `tenant_id` columns — single tenant per deployment, unchanged. Five `platform` tables become FORCE-RLS; seven `rag` tables are FORCE-RLS from birth. Remaining platform tables have no tenant column or no reader and are listed as deferred. |
| **Rust services** | `patia-runtime` (audit + config read/write) — **changed** to scoped transactions. `patia-api`, `patia-accounting` — unchanged; they touch only `ledger`/`core`. |
| **PPR components** | extended: persistence (scoped tx), policy (new module), audit (writer), runtime (scoped access). Nothing replaced. |
| **API layer** | **not changed.** `patia-api` has no `ExecutionContext`; the JS session gate resolves identity but does not pass a tenant to PostgreSQL. This is a Stage-5 prerequisite for M12, and a credential change, so it is deferred. |
| **Background workers** | the mail-intake and document-pipeline loops run in-process on the shared JS pool; they touch `ledger`/`core` + SQLite, not `platform`. The outbox (`platform.event_outbox`) has **no consumer** — when written it must be scope-aware; recorded as a risk, not assumed. |
| **Connection pools** | `server.js:34` (`DATABASE_URL`, default owner), `patia-api` `Pool` (`PAT_PG_DSN`), `patia-accounting` CLI, `patia-runtime` `Database`, plus four script-created clusters. Only the disposable harnesses use `pat_app` today. |
| **Accounting workflows re-tested under `pat_app`** | posting contract 9/9, posting core 17 (14 pass + 3 pre-existing todos), FX boundary 13/13, ledger routing 12/12. |
| **Operational modules** | workflow/approval tables are SQLite (unaffected by PG RLS); inventory and movements are `core` (no RLS, verified working under `pat_app`). |
| **Administrative paths** | migrations and `initdb` use the admin role `pat`; the app role cannot perform them (tested). |
| **Remaining risks** | (1) services still connect as the owner in production; (2) `platform.person`, `feature_flag`, `policy_versions`, `module_registry`, `event_outbox` are unprotected and unlisted in any policy; (3) the outbox consumer does not exist; (4) the ledger's single-tenancy is a design limit, not an oversight. |

---

## C. Architecture changes

| Component | Responsibility added | Why it could not be smaller |
|---|---|---|
| `patia-persistence::scoped` (**new module**) | `Scope`, `ScopedTransaction`, `Database::scoped` — declares the tenant transaction-locally before any statement runs; refuses a mid-transaction change | the existing `transaction()` had no notion of scope, and adding it there would have made every caller's obligation invisible |
| `patia-runtime::policy` (**new module**) | `Action → Permission` (exhaustive), `AccessRequest`, `authorise() -> AccessScope` | a boolean cannot carry the tenant/organisation the database needs; a module was the smallest integration point (no `patia-policy` crate created — the instruction forbade an unnecessary crate, and there is exactly one consumer) |
| `patia-runtime::runtime` (modified) | every tenant-scoped access through `with_scope`; `with_db` removed | with `FORCE` RLS the runtime's own audit insert was refused — the coupling the impact map predicted |
| `patia-runtime::permissions` (modified) | `RagRead`, `TenantWideRead`, `RagIndexAdmin`, `RagPromote` | the policy needs names for the capabilities it grants |
| `patia-audit` (extended) | `AuditRecord`, `record()`, `last_hash()`, `SignatureStatus` | the crate had a hash function and no writer; the runtime was writing audit rows itself, i.e. two implementations of one boundary |

**Preserved:** `patia-domain`, `patia-accounting` (posting core, stock movements), `patia-api`, the JS
kernel, the ledger schema and every existing test. No `patia-security` crate (no architectural need
demonstrated: the missing pieces were a writer and a policy function, both now inside existing crates).
No second runtime.

---

## D. Database and migration changes

| Item | Detail |
|---|---|
| `pat_app` | `LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`; grants: `USAGE` on `ledger`,`core`,`platform`(+`rag` if present); `SELECT/INSERT/UPDATE/DELETE` on `ledger`,`core`; `SELECT/INSERT/UPDATE` on `platform`; `SELECT/INSERT` only on `platform.audit_event`; `EXECUTE` on all functions in those schemas; `USAGE,SELECT` on sequences; `REVOKE CREATE` on every schema. Verified `rolsuper=false, rolbypassrls=false`. |
| RLS policies | `platform.current_tenant()` / `current_organisation()` (STABLE, `NULLIF(…,'')`); policy `tenant_isolation` on `organisation`, `organisation_settings`, `audit_event` (+ `WITH CHECK`), `membership`, `platform_config_versions` (platform-wide rows readable, writes must name a tenant); `platform.may_act_for(org)` for the organisation boundary. |
| Tables protected | the five above; `FORCE` (not just `ENABLE`) so ownership is not a bypass. |
| Additive columns | `platform.audit_event.authority TEXT`, `signature_status SMALLINT NOT NULL DEFAULT 0 CHECK (0,1,2)`. |
| Migration files | `migrations/pg/proposed/004_rls_hardening.sql` (P0b) and `migrations/pg/proposed/005_rag_joint_index.sql` (M12). Numbering verified against the actual history (`002_platform.sql`, `003_fx_rates.sql`; no `001`). Applied by **no** script: each harness names its files explicitly; no wildcard. |
| Live migration applied? | **No.** |

---

## E. Changed files

| Path | Purpose | Nature |
|---|---|---|
| `scripts/provision-app-role.sh` | create/verify `pat_app` + grants | new |
| `scripts/impact-map.sh` | generate the RLS impact map from the catalogue | new |
| `scripts/ci-isolation.sh` | disposable harness: schema → proposals → role → every suite as `pat_app` → summary | new |
| `migrations/pg/proposed/004_rls_hardening.sql` | FORCE RLS, predicates, audit columns | new, proposed |
| `migrations/pg/proposed/005_rag_joint_index.sql` | M12 schema (renumbered from 004) | renamed, proposed |
| `crates/patia-persistence/src/scoped.rs` | `Scope`, `ScopedTransaction`, `Database::scoped` | new |
| `crates/patia-persistence/src/lib.rs` | `DbError::Unscoped`, module wiring | modify |
| `crates/patia-runtime/src/policy.rs` | policy resolution returning a scope | new |
| `crates/patia-runtime/src/runtime.rs` | scoped access; uses the shared audit writer | modify |
| `crates/patia-runtime/src/permissions.rs` | four permission codes | modify |
| `crates/patia-runtime/src/lib.rs` | module + re-exports | modify |
| `crates/patia-audit/src/lib.rs` | audit writer + signature status | extend |
| `crates/patia-runtime/tests/platform_runtime.rs` | fixtures as admin, runtime as `pat_app` | modify |
| `tests/tenant-isolation.test.js` | 15 isolation tests (role, RLS, pooling, concurrency, identity guard) | new |
| `tests/rag-schema.test.js` | app role configurable | modify |
| `tests/rag-schema-isolation` (in the RAG file) | unchanged invariants | — |
| `documents/M12_RLS_IMPACT_MAP.md` | catalogue-generated map + reasoning | rewritten |
| `documents/M12_P0A_REPORT.md` | this report | rewritten |
| `documents/M12_AUDIT.md`, `MILESTONE_M12_AUDIT.md`, `MILESTONE_M12_JOINT_RAG.md`, `README.md` | migration renumbering references | modify |

---

## F. Test results

**Baseline** (branch `main` @ `0f3d55e`, worktree, before any change):

| Suite | tests | pass | fail | skipped | todo |
|---|---|---|---|---|---|
| JavaScript (`node --test tests/*.test.js`) | 606 | 553 | 0 | 50 | 3 |
| Rust (`cargo test`, 16 targets) | 98 | 98 | 0 | 0 | 0 |

**This branch:**

| Suite | tests | pass | fail | skipped | todo |
|---|---|---|---|---|---|
| JavaScript (full) | 621 | 554 | 0 | 64 | 3 |
| Rust (workspace) | 112 | 112 | 0 | 0 | 0 |
| **Disposable harness** (`./scripts/ci-isolation.sh`) | — | **all groups** | 0 | 0 | 0 |

Harness detail (each group runs against the throwaway cluster, application suites **as `pat_app`**):

| Group | tests | pass | fail |
|---|---|---|---|
| posting contract | 9 | 9 | 0 |
| posting core | 17 | 14 | 0 (3 pre-existing todos) |
| FX boundary | 13 | 13 | 0 |
| ledger routing | 12 | 12 | 0 |
| **tenant isolation** | **15** | **15** | **0** |
| RAG schema invariants | 13 | 13 | 0 |
| Rust as `pat_app` (persistence 7, runtime lib 23, runtime integration 7) | 37 | 37 | 0 |

**Skips are explicit:** 64 JS skips = PostgreSQL-gated suites with no DSN (they run inside the
harness), plus the pre-existing corpus/docling gates. **Not run:** nothing, on the suites above.

**Pre-existing failures:** none. **Regressions introduced:** none; the counts only grew, and the
`patia-runtime` integration suite is *stricter* than before (runtime now under the app role).

**Failures found and fixed during this stage** (each is now a test): the RLS predicate raised on an
empty scope; the harness aborted after a passing group because `grep` matched nothing under `set -e`;
`${#FAILED[@]}` is unbound on bash 3.2; the runtime could not work under its own hardening; platform
fixtures inserted without a scope (now refused — fixtures use admin, the runtime uses the app role).

---

## G. Security verification

| Requirement | Result | Evidence |
|---|---|---|
| restricted application role | **PASS** | `rolsuper=false, rolbypassrls=false`; provision script refuses otherwise |
| role owns no protected table | **PASS** | catalogue query for `relowner = current_user` in the four schemas returns 0 |
| cannot create roles / alter policies / disable or un-force RLS / create tables / truncate | **PASS** | six attempts, all refused |
| RLS effective for the app role | **PASS** | per-tenant visible id sets equal owner-side ground truth |
| FORCE (owner not exempt) | **PASS** | `relrowsecurity=true`, `relforcerowsecurity=true` on the protected tables |
| missing scope | **PASS** | 0 rows, no error |
| invalid scope | **PASS** | query fails; cannot degrade into "no policy" |
| empty scope | **PASS** | 0 rows, no error |
| tenant switching | **PASS** | refused inside one transaction; `SET LOCAL` gone after `COMMIT`/`ROLLBACK` |
| cross-tenant read (by id) | **PASS** | 0 rows |
| cross-tenant write | **PASS** | refused by `WITH CHECK` |
| organisation boundary | **PASS** | policy denies an organisation the context does not name, even when the user is a member; `TenantWideRead` is required to omit it |
| authenticated server-side identity | **PASS (Rust) / structural (JS)** | `authorise` reads only the `ExecutionContext`; no route reads `req.body.tenant_id` (asserted) |
| client-supplied tenant cannot override | **PASS** | `AccessRequest` has no tenant field; the scope's tenant is always `context.tenant_id` (asserted) |
| revoked / invalid permission | **PASS** | `MissingPermission` for every action when the set is empty |
| connection-pool isolation | **PASS** | same physical connection reused across tenants; 25 rounds of concurrent A/B requests each saw only their own rows; failed transaction leaves no scope |
| background workers receive validated scope | **NOT APPLICABLE YET** | no worker consumes `platform.event_outbox`; when written it must open a `ScopedTransaction` |
| administrative path only | **PASS** | `pat_app` cannot migrate or alter; the admin role can |

---

## H. Production boundary confirmation

**No.** No production database role, schema, migration, index, credential or configuration was
changed. Specifically:

* `pat_app` exists **only** in throwaway clusters created by `scripts/ci-isolation.sh` /
  `scripts/ci-rag-schema.sh`;
* `004_rls_hardening.sql` and `005_rag_joint_index.sql` live under `migrations/pg/proposed/` and are
  applied by no script — verified: no wildcard fan-out, each harness names its files;
* no index was built, promoted or activated;
* no `DATABASE_URL`, `PAT_PG_DSN`, `.env` or production setting was modified.

---

## I. Remaining blockers and the approval being requested

**Blockers to M12 integration (Stage 5):**

1. **`patia-api` has no `ExecutionContext`** and no tenant resolution. It cannot enforce organisation
   scope until it gains one; M12 retrieval endpoints must not ship before that.
2. **Services still connect as the owner role** in production (`DATABASE_URL` default,
   `PAT_PG_DSN`). Until they use `pat_app`, RLS does not protect anything.
3. **The organisation boundary is policy-only**: no table filters by organisation. Making it a
   database invariant needs an `organisation_id` on the tables a retrieval reads — an M12 schema
   decision (Stage 4/5), not a P0 one.
4. **`platform.event_outbox` has no consumer**; the future worker must be written scope-aware.
5. **Five platform tables remain outside RLS** (`person`, `feature_flag`, `policy_versions`,
   `module_registry`, `event_outbox`) — deferred deliberately, listed in the map.
6. **Signature status is `NOT_VERIFIED` everywhere**: `core.approvals.signature` is a stub and nothing
   verifies it. M12 feedback trust must rest on session actor + authority + gate state until Ed25519
   verification exists (already recorded in `M12_AUDIT.md`).

**Approval requested (separate, not taken here):** production activation of Stage 1–2 — i.e. applying
`004_rls_hardening.sql` to the live database, provisioning `pat_app` there, and switching
`DATABASE_URL`/`PAT_PG_DSN` to it — together with rewiring `patia-api` to construct an
`ExecutionContext`. Rollback at any point: `ALTER TABLE … NO FORCE ROW LEVEL SECURITY`, drop the three
helper functions, `DROP ROLE pat_app`, revert the runtime commit. No data is touched by any of them.

**Not requested:** M12 index activation (Stage 5) — it depends on blockers 1–3.
