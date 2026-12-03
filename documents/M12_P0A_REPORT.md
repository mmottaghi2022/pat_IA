# M12 P0a–P0c — implementation and verification report

**Branch:** `m12-p0a-isolation` (not merged).
**Scope delivered:** the restricted application role, effective row-level security (as a *proposal*),
a scoped-transaction primitive in `patia-persistence`, and the policy module in `patia-runtime` — plus
the harness that proves them on disposable PostgreSQL.
**Not done, and deliberately:** nothing was applied to a live database; no production role, schema or
configuration was changed; no index was activated; `patia-api` was not rewired to a new credential.
Production activation requires a separate approval (§7).

---

## 1. What changed, file by file

| File | Change | Why |
|---|---|---|
| `scripts/provision-app-role.sh` (**new**) | creates `pat_app` (`NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`), grants schema usage, table DML, sequence usage, `EXECUTE` on functions, and *revokes* `CREATE` on schemas; refuses a non-loopback DSN unless explicitly forced; verifies `rolsuper=false, rolbypassrls=false` before exiting | the audit's finding: the app connects as a superuser, so RLS is decoration |
| `migrations/pg/proposed/005_rls_hardening.sql` (**new, not applied**) | `FORCE` RLS on `organisation`, `organisation_settings`, `audit_event`, `membership`, `platform_config_versions`; `platform.current_tenant()` / `current_organisation()` helpers using `NULLIF(current_setting(…,''), '')`; `WITH CHECK` on the audit table; `platform.may_act_for(org)` membership predicate | makes the policies effective and stops an empty scope raising instead of failing closed |
| `crates/patia-persistence/src/scoped.rs` (**new**) | `Scope`, `ScopedTransaction`, `Database::scoped()` — declares the tenant with `set_config(…, is_local => true)` **before** the closure can run a statement; refuses a mid-transaction scope change | transaction-local scope under pooling; "did this query set a tenant?" becomes a property of the type |
| `crates/patia-persistence/src/lib.rs` | `DbError::Unscoped` | a refused scope is neither a query bug nor a constraint |
| `crates/patia-runtime/src/runtime.rs` | every tenant-scoped DB access goes through `with_scope`; `with_db` removed | with `FORCE` RLS the runtime's own audit/config reads are refused unless scoped — the coupling the impact map predicted |
| `crates/patia-runtime/src/policy.rs` (**new**) | `Action` → `Permission` (exhaustive), `AccessRequest`, `authorise(context, request, memberships) -> AccessScope`, `AccessScope::persistence_scope()` | policy returns *which rows*, not a boolean; tenant membership does not grant every organisation |
| `crates/patia-runtime/src/permissions.rs` | `RagRead`, `TenantWideRead`, `RagIndexAdmin`, `RagPromote` added to the vocabulary | the capability names the policy and the future retrieval service use |
| `tests/tenant-isolation.test.js` (**new**) | 9 tests through a **pool as `pat_app`** | the authorisation's isolation list |
| `tests/rag-schema.test.js` | app role is configurable (`PAT_TEST_APP_ROLE`) | one harness can provision one app role for both suites |
| `crates/patia-runtime/tests/platform_runtime.rs` | fixtures connect as admin, the **runtime under test as the app role** (`PAT_TEST_PG_APP`) | proves the runtime works under `FORCE` RLS as a non-superuser, not just as the owner |
| `scripts/ci-isolation.sh` (**new**) | disposable cluster → existing schema + proposed hardening → provision role → run every suite as the restricted role → summary; reports all groups, exits non-zero if any failed | the reproducible acceptance harness |
| `documents/M12_RLS_IMPACT_MAP.md` (**new**) | tables/services/workers/pools affected, grants needed, workflows to re-verify, pooling failure modes | the impact map required before any RLS change |

**No existing Rust module was rewritten**: `patia-accounting`, `patia-api` and the posting paths are
untouched; `patia-runtime` gained a module and a scoped access path; `patia-persistence` gained a
primitive. No new crate was created (`patia-policy` is a **module** inside `patia-runtime`, per the
instruction to extend rather than add; revisit only if it grows a second consumer).

---

## 2. Test results (disposable PostgreSQL, `./scripts/ci-isolation.sh`)

```
5/6  the existing suites, as the RESTRICTED role (regression proof)
  ✓ posting contract (9)        tests 9   pass 9   fail 0
  ✓ posting core (17)           tests 17  pass 14  fail 0  todo 3   (the 3 todos are pre-existing)
  ✓ FX boundary (13)            tests 13  pass 13  fail 0
  ✓ ledger routing (12)         tests 12  pass 12  fail 0

6/6  isolation, RAG schema invariants, and the scoped runtime
  ✓ tenant isolation (9)        tests 9   pass 9   fail 0
  ✓ RAG schema invariants (13)  tests 13  pass 13  fail 0
  ✓ rust: runtime + persistence runtime as pat_app
        persistence 7 passed · runtime lib 23 passed · runtime integration 7 passed
summary: all groups passed on the disposable environment
```

Isolation tests, item by item:

| Test | Asserts |
|---|---|
| role attributes | `rolsuper=false`, `rolbypassrls=false` — otherwise the rest is theatre |
| missing scope | an unscoped connection reads **0** audit rows |
| empty scope | reads 0 and **does not raise** (the first version of the policy raised `''::uuid`) |
| invalid scope | a malformed tenant makes the query fail; it cannot degrade into "no policy" |
| per-tenant | each tenant sees exactly its own rows, compared against owner-side ground truth |
| cross-tenant by id | asking for the other tenant explicitly returns 0 |
| pooling | the same physical connection, borrowed for A then unscoped then B, never carries A's scope |
| write for another tenant | refused by the policy's `WITH CHECK` |
| organisation boundary | tenant-wide sees the tenant's organisations; another tenant sees none |

Also re-run unchanged: `npm test` **593 tests, 553 pass, 0 fail, 59 skipped** (the extra skips are the
PostgreSQL suites, which need a DSN); `cargo test` **16 suites, all green**.

---

## 3. Defects found by doing this (each now a test)

1. **The policy raised on an empty scope** (`''::uuid`). A forgotten scope became a 500 instead of an
   empty answer, which hides the bug rather than the rows. Fixed with `NULLIF(current_setting(…), '')`
   and asserted.
2. **`grep` broke the harness.** `set -e` + a pipeline whose `grep` found nothing aborted the run after
   a *successful* group, and the summary never printed. Output shape must not decide success.
3. **`${#FAILED[@]}` on an empty array is unbound under `set -u` on bash 3.2** — same effect. Replaced
   with a counter.
4. **The runtime could not work under its own hardening.** With `FORCE` RLS, `PlatformRuntime`'s audit
   insert and config read were refused because nothing declared the tenant. This is exactly the
   coupling the impact map predicted, and it is why P0a and P0b could not be delivered separately.
5. **Test fixtures insert platform rows without a scope.** After hardening, they are refused — correctly.
   The runtime suite now uses the admin DSN for fixtures and the **app** DSN for the runtime, which is a
   better test than before: it proves the scoped path, not the owner's privileges.

---

## 4. Migration implications (for the activation decision)

| Item | Effect | Reversible? |
|---|---|---|
| `pat_app` role + grants | a new role; no data or schema change | yes: `DROP ROLE pat_app` after revoking |
| `FORCE` RLS on 5 platform tables | statements must set `patia.tenant_id` in the transaction; an unscoped statement reads 0 rows | `ALTER TABLE … NO FORCE ROW LEVEL SECURITY` restores today's behaviour exactly |
| `platform.current_tenant()` / `current_organisation()` / `may_act_for()` | three `STABLE` SQL functions in the `platform` schema | `DROP FUNCTION` |
| Runtime change (`with_scope`) | behaviour identical when the connection is the owner; required when it is not | code revert |
| No table structure change, no data migration, no index activation | — | — |

**Ledger/core are single-tenant and stay so** (0 `tenant_id` columns in `schema.sql`, measured). Any
claim of M12 tenant isolation applies to `platform` + `rag`; the ledger is isolated by deployment. That
limitation is now written down rather than assumed away.

---

## 5. Regressions

None observed. The full JavaScript suite is unchanged (553 pass, 0 fail), the Rust workspace is green,
and every PostgreSQL suite passes **under the restricted role** — which is a stronger result than
passing as the owner.

Two behaviour changes to be aware of when the hardening is activated:

1. a connection that does not declare a tenant will read **nothing** from the five hardened tables
   (fail closed, silent). Any service that currently reads them without a scope will look "empty"
   rather than error — which is why activation must be accompanied by the `ScopedTransaction` adoption
   that is already in `patia-runtime`;
2. the audit table's `WITH CHECK` refuses an audit row for another tenant. That is the intended
   invariant; a batch job writing for multiple tenants must open one transaction per tenant.

---

## 6. What is **not** done (and why)

* **`patia-api` still connects with whatever `PAT_PG_DSN` says** and does not build an
  `ExecutionContext`. Rewiring it changes production credentials, which this authorisation forbids.
  It is the first item of the activation step.
* **`DATABASE_URL` for the JS backend still defaults to the owner** (`postgres://localhost/core`).
  Switching it to `pat_app` is a production configuration change.
* **`FORCE` RLS is not applied** to the live database; it exists only as `proposed/005`.
* **No RAG index exists**; the RAG schema stays `proposed/004` (13 invariants green on disposable PG).
* **The organisation boundary is enforced by policy, not yet by the database**: `may_act_for()` exists,
  but no table filters by organisation. Filtering is a service responsibility (asserted in Rust), and
  making it a database invariant needs an organisation column on the tables a retrieval reads — an M12
  schema decision, not a P0 task.

---

## 7. Required for production activation (separate approval)

1. Apply `migrations/pg/005_rls_hardening.sql` to the live database (additive; reversible).
2. Run `scripts/provision-app-role.sh --dsn <live> --i-know-this-is-not-a-throwaway`.
3. Switch the credentials: `DATABASE_URL` (JS backend, mail intake, worker loops) and `PAT_PG_DSN`
   (`patia-api`) to `pat_app`; keep the admin role for migrations only.
4. Satisfy the pre-condition that every platform-table access is scoped. Today that is true for
   `patia-runtime`; the JS backend does not read `platform.*` at all, so it needs no change — verify
   before activation with `ci-isolation.sh` against a copy of the production schema.
5. Watch the audit trail for the first 24 h: `platform.audit_event` should keep growing, and no
   service should report "empty" reads.
6. **Decisions still open from the audit** (unchanged by this work): embedding model and runtime,
   non-signature trust for feedback, promotion thresholds, retention of retired versions, per-tenant
   index scope (approved) vs organisation-level filtering inside a retrieval.

**Rollback of the whole change:** `ALTER TABLE … NO FORCE ROW LEVEL SECURITY` on the five tables,
`DROP FUNCTION platform.may_act_for(uuid)`, `DROP ROLE pat_app`, and revert the runtime's `with_scope`
commit. No data is touched by any of them.

---

## 8. Reproduce

```bash
git checkout m12-p0a-isolation
./scripts/ci-isolation.sh          # disposable cluster; creates pat_app; runs every suite as it
npm test                           # unchanged: 593 tests, 553 pass, 0 fail
cargo test                         # unchanged: 16 suites green
git diff main -- migrations/pg/proposed scripts/provision-app-role.sh   # the proposal is not applied by anything
```
