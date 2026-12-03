# M12 P0a — impact map before any RLS change

**Purpose:** the authorisation requires an impact map of **every** table, service, worker and
connection affected by (a) introducing a restricted `pat_app` role and (b) making RLS effective
(`FORCE` + scope-aware policies). This map is the input to the change; it is not a change itself.

**State of the repository at the time of writing:** branch `m12-p0a-isolation`, no live database or
role modified, the RAG migration still under `migrations/pg/proposed/` and applied by no script.

---

## 1. Which data can be isolated at all — a finding that constrains the whole plan

| Schema | Tenant column? | Consequence |
|---|---|---|
| `platform` (13 tables) | **yes** (`tenant_id`, some `organisation_id`) | RLS can isolate it — this is what P0a hardens |
| `rag` (proposed, 6 tables) | **yes** (`tenant_id`, `organisation_id`, `scope_key`) | designed tenant-scoped from the start |
| `ledger` (7 tables) | **no** | single-tenant by design today; RLS is **impossible** without a schema change and a data migration |
| `core` (23 tables) | **no** | same |

**Measured:** `grep tenant_id schema.sql` → 0 matches. So:

* the ledger and the operational core are **one tenant per deployment**, and stay that way in this
  phase. Adding `tenant_id` to 30 tables plus backfill plus every query is a separate programme, not
  a side effect of M12;
* therefore "tenant isolation" for M12 means: **the RAG index and the platform tables are isolated;
  the ledger is isolated by deployment**, and that limitation must be stated in any M12 claim rather
  than assumed away.

This is the first thing the map establishes, and it changes what "verified isolation" can mean today.

---

## 2. Tables affected by `FORCE` RLS

| Table | Today | After P0a | Who must scope itself |
|---|---|---|---|
| `platform.organisation` | ENABLE (inert for the owner) | FORCE + tenant policy | `PlatformRuntime`, any service reading organisations |
| `platform.organisation_settings` | ENABLE (inert) | FORCE + tenant policy | same |
| `platform.audit_event` | ENABLE (inert) | FORCE + tenant policy + append-only trigger | **`patia-runtime` audit writer** (5 statements) and `rag.promote/rollback` callers |
| `platform.membership` | no RLS | FORCE + tenant policy | nothing today reads it from Rust; the JS layer does not use it yet |
| `platform.platform_config_versions` | no RLS | FORCE + tenant policy | `PlatformRuntime::load` (already filters by tenant in SQL — must also set the scope) |
| `platform.person`, `feature_flag`, `policy_versions`, `module_registry`, `event_outbox` | no RLS | left alone in P0a (no tenant column or no reader yet) | documented, not silently ignored |
| `rag.node/edge/embedding/feedback/feedback_consumption` | FORCE + policies (proposed) | unchanged | the future M12 service |

**Coupling discovered by the map:** hardening `platform.audit_event` **forces** `patia-runtime` to use
a scoped transaction. The runtime currently writes the audit row through a plain client with the
tenant passed as a *parameter* — correct SQL, but with `FORCE` RLS and a non-superuser role the insert
would be refused because no `patia.tenant_id` is set. So P0a (policies) and P0b (scoped transaction)
cannot be delivered independently; P0b is a prerequisite for P0a being usable rather than decorative.

---

## 3. Services, workers and connection pools

| Component | File | Connects as | Touches platform.* | Needs scope? |
|---|---|---|---|---|
| JS backend | `server.js:34` (`new Pool`) | `DATABASE_URL` (today `pat`, superuser) | none directly (config/audit are Rust-side) | **yes**, once RLS is forced, for any platform read it gains later |
| JS document harness | `documents/config.js` (pool injected) | same pool | none | no (ledger/core only) |
| JS mail intake | `mail/*` (via config pool) | same pool | none | no |
| Rust posting service | `crates/patia-api/src/server.rs:56` | `PAT_PG_DSN` | none | no (ledger only) |
| Rust accounting CLI | `crates/patia-accounting/src/main.rs:30` | `--dsn` | none | no |
| Rust platform runtime | `crates/patia-runtime/src/runtime.rs:101` | `Database::connect` | **audit_event, platform_config_versions, tenant** | **yes — insert and read** |
| Throwaway test clusters | `scripts/ci-postgres.sh`, `scripts/pg-runtime-check.sh`, `scripts/conformance.js`, `scripts/ci-rag-schema.sh` | `initdb -U pat` | all | they are the *disposable* environments where this is proven |
| Background workers | mail intake loop (JS, in-process), document pipeline (JS, in-process), ledger outbox (table exists, **no worker**) | shared pool | none | no today |

**No separate worker process exists** (the outbox is empty and unwritten; `platform.event_outbox` has no
consumer). That matters: introducing RLS does not break a background loop that does not exist, but it
means the future outbox worker must be written scope-aware from the start.

---

## 4. What the restricted role must be granted (and why each is needed)

`pat_app` (`NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`) requires:

| Grant | Reason | Risk if omitted |
|---|---|---|
| `USAGE ON SCHEMA ledger, core, platform` | any access at all | every query fails |
| `SELECT, INSERT, UPDATE, DELETE ON ALL TABLES` in `ledger`, `core` | the posting core, stock movements, followups, documents | accounting stops working |
| `SELECT, INSERT ON platform.audit_event` (no UPDATE/DELETE — the table refuses them anyway) | the runtime's audit writer | config activation fails |
| `SELECT, INSERT, UPDATE ON platform.platform_config_versions, organisation, organisation_settings` | runtime config load; settings screen | configuration cannot be read |
| `USAGE, SELECT ON ALL SEQUENCES` | inserts with identity/serial | silent insert failures |
| `EXECUTE ON ALL FUNCTIONS IN SCHEMA ledger, core, platform` | `append_chain`, `compute_event_hash`, `verify_chain`, trigger functions run as the invoker | postings fail on the chain trigger |
| **not** `BYPASSRLS`, **not** table ownership | the point of the role | RLS becomes inert again |

Deliberately **not** granted: `CREATE` on any schema (a stray `CREATE TABLE` is how a derived store
becomes an accidental source of truth), `TRUNCATE`, and anything on `platform.tenant` for writes.

---

## 5. Workflows that must be re-verified under the restricted role

The authorisation requires proof that existing accounting and operational flows still work. The
verification runs the **existing** tests against a `pat_app` connection, unchanged:

| Suite | What it proves under `pat_app` |
|---|---|
| `tests/pg-posting-contract.test.js` (9) | per-currency balance, hash chain, closed events, idempotency triggers fire for a non-owner |
| `tests/pg-posting-core.test.js` (17) | journal/invoice/payment/reversal, FIFO consumption, stock triggers |
| `tests/fx-boundary.test.js` (13) | the rate store's append-only trigger, boundary posting |
| `tests/ledger-core.test.js` (12) | routing to the JS core; no reliance on superuser |
| `crates/patia-runtime` integration (7) | config load/activate, audit chain — but **only after** the runtime is scope-aware (P0b) |
| `npm test` (593) | the JS suite has no PostgreSQL dependency for most tests; unchanged |

Any test that fails under `pat_app` but passed as `pat` is a **real finding** (a missing grant or an
unscoped write), not a reason to relax the role.

---

## 6. Transaction-local scope under pooling — the failure mode being tested

`SET LOCAL` is transaction-scoped, which is what makes pooling safe; a session-scoped `SET` would leak
one tenant into the next borrower of the connection. The tests therefore assert:

1. two connections from the same pool, alternating tenants, never see each other's rows;
2. after `COMMIT`, the setting is gone (a fresh transaction with no scope reads zero rows);
3. an invalid or empty scope is refused **before** a query runs (the helper validates);
4. a tenant switch inside one transaction is refused (one transaction, one tenant);
5. the same pooled connection reused for tenant B after tenant A shows B's rows and none of A's.

---

## 7. Migration implications (for the report, not applied)

* `migrations/pg/proposed/005_rls_hardening.sql` — `FORCE` RLS + `NULLIF(current_setting(...))`
  policies + organisation-level policy. Idempotent; does not alter data.
* `scripts/provision-app-role.sh` — creates `pat_app` and the grants of §4. Refuses to run against a
  non-disposable target unless `--i-know-this-is-not-a-throwaway` is passed, and never changes the
  admin role.
* No table structure changes in P0a; no data migration; rollback is `ALTER TABLE … NO FORCE ROW LEVEL
  SECURITY` (which returns to today's behaviour).
* The RAG schema stays `proposed/` and is not activated.

---

## 8. Regressions to watch

| Risk | Detection |
|---|---|
| A JS query that assumed the owner's privileges | contract + posting tests under `pat_app` |
| A trigger function not executable by the app role | same tests (they all write entries) |
| The runtime's audit write without a scope | `patia-runtime` integration tests as `pat_app` |
| Someone "fixing" a failure by granting `BYPASSRLS` | a test that asserts `pat_app` has neither `SUPERUSER` nor `BYPASSRLS` |
| Pool leak (session-scoped instead of transaction-scoped) | the pooling tests of §6 |
