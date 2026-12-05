# M15 investigation F — security boundaries and tenant isolation

**Mode:** READ_ONLY. No authentication bypass was attempted, no credential was used or printed, no route was exercised against a running service (starting `server.js` would run `runMigrations(pat)` and inline DDL against SQLite — a mutation — so it was **not** started). All findings below are from source, schema and catalog inspection.

**Three security layers must be kept apart throughout** (the brief's requirement, and the reason most of this report is negative):

| Layer | What it is | Where it is visible |
|---|---|---|
| **Deployed** | what the live databases enforce *now* | live `core` catalog; `pat.db` |
| **Code-defined** | what the running application enforces in `server.js`, `kernel/*`, `documents/*`, `ledger/*`, `crates/*` | source |
| **Migration-defined** | what `002_platform.sql` and `proposed/00x` *would* enforce once applied | migration files |

---

## 0. Verdict

| Claim | Verdict | Evidence |
|---|---|---|
| "Tenant isolation is enforced." | **False at every layer.** Live has no tenant column, no RLS, no policy. `schema.sql` has **zero** `tenant_id`/`organisation_id` columns. The JS path never sets a scope. | catalog + `grep tenant_id schema.sql` → no match |
| "RLS is active in the live database." | **False.** `pg_class.relrowsecurity = f` for all 16 tables; `SELECT count(*) FROM pg_policies` = **0**. | live catalog |
| "The ledger is single-tenant." | **True** — structurally. Not by policy: by absence of the concept. | `schema.sql:77-112`, live columns |
| "PostgreSQL at least restricts the application." | **False** for the JS core: it connects as a normal role with full DML on `ledger`/`core`, and no policy narrows it. | `server.js:34` single pool; no `SET ROLE`, no RLS |
| "The Rust service enforces a tenant." | **Partially, and only within its own writes.** It requires a signed context (tenant + organisation + person) and refuses without one; but it writes into tables that have no tenant column, so what it "enforces" is a check, not an isolation. | `crates/patia-api/src/identity.rs`, `server.rs:145-260` |
| "SQLite holds no security data." | **False.** Sessions, PIN hashes, roles, role scopes, person scopes, auth events and the security audit are all in SQLite. | `migrations/018`, `024`, `server.js` boot |
| "Document access is authorisation-checked per document." | **False.** `/api/ingest/:documentId/...` routes resolve a document by id with no owner/organisation check; only the global session gate applies. | `documents/routes.js` |

---

## 1. Deployed security: what PostgreSQL actually enforces

**OBSERVED, confidence High.** Catalog queries on live `core`:

```
core.batches, core.bom_lines, core.boms, core.documents, core.followups, core.items,
core.movement_account_mapping, core.movement_batch_consumption, core.org_nodes,
core.parties, core.stock_movements, core.warehouses,
ledger.accounts, ledger.entries, ledger.events, ledger.price_index_readings
  → relrowsecurity = f, relforcerowsecurity = f   (all 16)
SELECT count(*) FROM pg_policies  →  0
pg_namespace contains platform? rag?  →  0
```

Consequences that follow *directly* from the schema rather than from policy:

1. **No table in `ledger` or `core` has a tenant or organisation column** — verified in the live catalog *and* in `schema.sql` (`grep -n "tenant_id\|organisation_id" schema.sql` returns nothing). Tenant isolation is not "weak"; there is nothing to isolate **by**.
2. Any connection that can `SELECT` on `ledger` sees **every organisation's** books. Any connection that can `INSERT` may write an event attributed to any `source_ref` and any `created_by` string.
3. The roles that exist are ordinary database roles; there is **no** `patia_app` / `patia_readonly` separation in the live database (a provisioning script exists: `scripts/provision-app-role.sh`, but the live grants were not inspected beyond the fact that RLS/policies are absent).
4. `platform` and `rag` do not exist, so *nothing* of the intended tenancy model is deployed: no `platform.tenant`, `platform.organisation`, `platform.membership`, `platform.policy_versions`, `platform.audit_event`.

**Corroboration from the repository's own drift tool** (`scripts/pg-drift.sh`, read-only, run here):

```
-- declared here but MISSING in the database --
   ledger.chain, ledger.fx_rates, platform.* (9 tables), rag.* (8 tables)
-- present in the database but NOT declared here --
   (none)
```

So the live database is a strict *subset* of the declared design: it is **behind**, not divergent. The security layer it lacks is precisely the tenancy layer.

---

## 2. Migration-defined security: what would exist if applied

| Object | RLS | Policies | Applied live? |
|---|---|---|---|
| `platform.organisation`, `platform.organisation_settings`, `platform.audit_event` | ENABLE (not FORCE) — `002_platform.sql:193-195` | `tenant_isolation` × 3, keyed on `current_setting('patia.tenant_id')` / `patia.organisation_id` (`:198-212`) | **No** |
| All `platform.*` incl. `membership`, `platform_config_versions` | ENABLE + **FORCE** — `proposed/004_rls_hardening.sql:44-53` | inherited | No (proposed) |
| `platform.operation` | ENABLE + FORCE — `proposed/011_operation_identity.sql:44-58` | `operation_scope` | No (proposed) |
| `platform.event_outbox` | ENABLE + FORCE — `proposed/009_indexing_jobs.sql:49-52` | `outbox_scope` | No (proposed) |
| `rag.*` (node/edge/embedding/index_version/feedback) | ENABLE + FORCE — `proposed/005:239`, `006:99-153`, `007:140-142` | organisation/tenant isolation | No (proposed) |

Two properties worth naming because they are better than the live state and must not be lost in a migration:

- **FORCE ROW LEVEL SECURITY** (proposed 004/011/009) closes the "table owner bypasses policies" hole that plain ENABLE leaves open (`002` uses plain ENABLE — the hardening is a later, unapplied migration).
- **`set_config(..., true)` is transaction-local** in every place that sets scope: `crates/patia-accounting/src/posting.rs:220-227` (`fn set_scope`), `documents/index-reconcile.js:106`, `documents/rag-context.js:50`, `scripts/rag-bootstrap.js:194`. This is the correct pattern for a pooled connection, and it means **a pooled connection cannot retain a previous tenant's settings** — verified by reading every `set_config` call site in the repository (7 call sites, all `is_local = true`).

---

## 3. Code-defined security: the JavaScript surface

### 3.1 The gate that does exist (and is well built)

`kernel/auth.js:59-110` `createAuthMiddleware`:

- session token `pat1.<id>.<exp>.<hmac>` verified statelessly **plus** a database check for revocation (`kernel/session.js:1-25`);
- applied to **all** of `/api` (`server.js:582`);
- same-site Origin check on state-changing methods; `415` for non-JSON bodies except document uploads on `/api/ingest/*`;
- `requireToken: PAT_AUTH !== "0"`, `allowLoopbackAnonymous: PAT_ALLOW_ANON === "1"` — **both safe by default** (token required, anonymous loopback off). `.env` sets neither (`PAT_AUTH`/`PAT_ALLOW_ANON` absent), so the deployed default is *authentication required*.
- `req.actor` is **session-derived**, and the comment states the rule: *"The identity is the session. Anything the body claims is recorded and ignored"* (`kernel/auth.js:104-108`). This is the fix for Debug_1 K3.

Binding: `HOST = process.env.PAT_HOST || "127.0.0.1"`, `allowRemote: env.PAT_ALLOW_REMOTE === "1"` (`documents/config.js:44`) — network exposure is opt-in.

### 3.2 Authorisation granularity: authentication ≠ authorisation

**OBSERVED, confidence High.** `requireScope(...)` is applied to 11 routes (people, roles, settings, proposal approve/reject, observability). It is **not** applied to the read surfaces of the books:

| Route | Line | Scope check |
|---|---|---|
| `GET /api/ledger/accounts` | 1016 | **none** |
| `GET /api/ledger/verify-chain` | 1188 | **none** |
| `GET /api/ledger/trial-balance` | 1253 | **none** |
| `GET /api/ledger/events` | 1258 | **none** |
| `GET /api/ledger/events/:id/entries` | 1274 | **none** |
| `GET /api/warehouses`, `GET /api/warehouse/items` | ~1290 | **none** |
| `GET /api/session/sessions`, `GET /api/session/events` | 572-576 | **none** |

So **every authenticated person — the warehouse role, the mail role, any role — can read the full trial balance, every ledger event and every journal line, including other organisations'**, because the rows carry no organisation. The tool layer (`kernel/registry.js` tool `scope` arrays) is stricter than the HTTP layer for the same data; a route and a tool can therefore disagree about who may see the books, which is exactly what `requireScope`'s docstring says must not happen.

### 3.3 Attribution still comes from the body on the ingest surface

`documents/routes.js` writes the recorded actor from the **request body**, defaulting to `"api"`:

```
:390  actor: req.body?.actor || "api"
:476  actor: req.body?.actor || "api"
:487  hs.hold(req.params.hsId, { reason, actor: req.body?.actor || "api" })
:498, :510, :522  actor: req.body?.actor || "api"
:688  actor: req.body?.validated_by || "api"
```

The session has already resolved a real identity into `req.actor`; these paths ignore it. Consequence: the **house-secretary register, document reviews/validations and diagnostics can be written with a forged actor string**, and they are the records that a legal register is supposed to attest. This is the Debug_1 H2 attribution defect reappearing on a subset of routes. (Severity Medium-High; not exploitable for privilege, only for false attribution.)

### 3.4 The JS ledger path sets no scope at all

`ledger/posting.js` never calls `set_config('patia.tenant_id', …)`. It writes `ledger.events.created_by` as a free string and `source_ref` as free text. Properties:

- Today: harmless, because nothing checks scope (no RLS).
- After RLS is enabled on `ledger`/`core`: **the JS core fails closed** (policy denies) — safe but a hard outage, and it means the JS path must gain scope plumbing *in the same change* that enables RLS. Enabling RLS first would take the application down; enabling it "temporarily in permissive mode" would create the illusion of enforcement.

---

## 4. Code-defined security: the Rust surface (the only real context model)

**OBSERVED from source, confidence High; not executed.**

`crates/patia-api/src/identity.rs`:

- a context token carries `{sub: person, ten: tenant_id, org: organisation_id, exp, jti}`, signed with a shared secret, HMAC-SHA256 (`:142`, `:151-187`);
- stated rules (`:24-26`): *"a tenant or organisation id in the request body, query string or a plain header is never read; an assertion for a tenant the person does not belong to resolves to nothing → 401; an organisation the person is not an active member of → 403, not an empty result"*;
- `resolve()` validates against the database (`platform.person`, `platform.membership`) — **which do not exist in the live database**, so this model cannot run live.
- `server.rs:145-160` resolves the context per request and gates each route; `:259-261` returns 401 with no detail ("missing token" and "wrong token" are the same answer); `:174-177` constant-time token comparison.

`crates/patia-accounting/src/posting.rs:297-305` also supports a **deployment-wide** scope from `PAT_TENANT_ID`/`PAT_ORGANISATION_ID`, refusing when absent (`SCOPE_REQUIRED`). This is what breaks the conformance gate (report C). It is a *deployment* scope, not a *per-request* scope: any caller of the CLI path posts as that one tenant.

**Assessment:** the Rust service is the only component with a coherent identity→scope→action chain, and it is also the component whose checks are *not* backed by tenant columns in the data. The check is therefore advisory: it prevents a caller from *naming* another tenant, but the rows it writes are indistinguishable from any other tenant's.

---

## 5. Hardcoded tenant and organisation identifiers

**OBSERVED, confidence High.** A fixed tenant/organisation pair appears literally in code:

| File | Line | Context |
|---|---|---|
| `documents/rag-context.js` | 50 | **production path**: `set_config('patia.tenant_id', …, true)` with the literals `11111111-…-111111111111` and `aaaaaaaa-…-00000000000a`, inside the retrieval assembly used by the pipeline |
| `scripts/knowledge-coverage.js` | 57, 103 | scripts |
| `scripts/ci-index-signal.sh`, `ci-context.sh`, `ci-isolation.sh`, `ci-rag-scale.py`, `m13-evidence-use.js`, `rag-synthetic-vs-patia.js` | — | test/CI |
| `scripts/audit-documents.js` | 140 | script |

Consequence: retrieval context is always assembled **as one hardcoded organisation**, for every document, regardless of which organisation owns the document. Since `rag.*` is not deployed live this is currently inert — but it is the code that will run once RAG is deployed, and it defeats the per-tenant check the Rust side implements.

---

## 6. SQLite: the real authorisation store, with no tenant dimension

**OBSERVED, confidence High.**

| Table | Security role | Tenant column |
|---|---|---|
| `sessions` (136) | the only source of caller identity; `person_name` is a **string**, `origin` distinguishes `pin` vs `dev-seed` | none |
| `persons` (22) | identity + `credential_hash` (scrypt, `kernel/session.js`), `key_status` | none |
| `security_roles` (10), `security_scopes` (10), `role_scopes` (19), `person_scopes` (11) | the authorisation model consumed by `kernel/authority.js` | none |
| `auth_events` (997), `security_audit` (18) | authentication and permission evidence | none |
| `platform_settings` (1) | jurisdiction/functional currency — decides what the ledger posts | none |

Consequences:

1. **Attribution in PostgreSQL is a string**, taken from the SQLite session's `person_name` and copied into `ledger.events.created_by`. There is no FK, no id, and no check that the person existed at posting time. A person renamed or deleted in SQLite leaves ledger rows that cannot be resolved to an identity.
2. **Permissions are global**, not per-organisation: `person_scopes` grants `warehouse`/`accounting` etc. across the whole deployment.
3. **`sessions` live in a different database from the effects they authorise**, so restoring PostgreSQL alone restores books whose authors no longer exist (report E).
4. `documents` rows carry `owner_type`/`owner_id` (`migrations/001`, `documents` table) — the only ownership column anywhere — but no route or query was found that filters by them (see §3.2/§7).

---

## 7. Cross-tenant access paths (enumerated)

| Path | Requires | Blocked by | Verdict |
|---|---|---|---|
| Read another organisation's ledger | any valid session, `GET /api/ledger/events` | nothing — route has no scope check and rows have no tenant | **open by construction** |
| Read any document by id | any valid session, `GET /api/ingest/:documentId/xdoc-preview` and siblings | nothing — no ownership filter in `documents/routes.js` | **open by construction** |
| Post an event attributed to another organisation | any session with a write scope, or the Rust CLI with `PAT_TENANT_ID` | Rust: context resolution (but `platform.*` absent live). JS: nothing | **open on the JS path** |
| Enumerate `source_ref` / `event_id` | any session (`events` route returns the last 20 with `source_ref`) | nothing | **open** |
| Reach the filesystem directly (`/var/...`) | HTTP | static serving restricted to `public/` + explicit `/^(var|storage)/` 404 + percent-encoding fixed (`server.js:3965-3978`) | **closed** (Debug_1 K2 regression covered) |
| Remote network access | — | binds `127.0.0.1` unless `PAT_HOST`/`PAT_ALLOW_REMOTE=1` | **closed by default** |
| Cross-site request forgery | browser on another origin | Origin allow-list + JSON-only bodies (`kernel/auth.js:60-95`) | **closed** for state-changing API routes |
| Background job writing outside a tenant | scheduled indexing | `index-reconcile.js` requires `PAT_TENANT_ID`/`PAT_ORGANISATION_ID` and **refuses to start without them** (`server.js:4049`) | **fail-closed**; but the JS posting/tool paths have no equivalent guard |

---

## 8. Connection pooling and scope leakage

**OBSERVED, confidence High.** One `pg.Pool` (`server.js:34`) serves every request. Scope leakage through a pooled connection is **not** possible for the paths that set scope, because all 7 `set_config` call sites pass `is_local = true` (transaction-scoped) and the Rust `set_scope` runs inside the operation's transaction.

The gap is the opposite: **the JS ledger path never sets a scope**, so it neither leaks a previous tenant's settings nor declares its own. If RLS is enabled before that is fixed, every JS posting fails; if the JS path is given a *session-level* `set_config` (`is_local = false`) to make it work, then a pooled connection **will** carry one request's tenant into the next — the exact defect the brief asks about. Any future change here must keep `is_local = true`.

---

## 9. Findings register (this investigation)

| ID | Finding | Class | Severity | Confidence |
|---|---|---|---|---|
| F1 | No live RLS, no policy, no tenant column anywhere in `ledger`/`core`; `schema.sql` has no tenant columns either | OBSERVED | **Critical** | High |
| F2 | Ledger and warehouse read routes have **authentication but no authorisation** — any session can read all books | OBSERVED | **High** | High |
| F3 | Ingest/house-secretary routes record the **actor from the request body** (`|| "api"`), ignoring the resolved session | OBSERVED | **High** (attribution/evidence) | High |
| F4 | The JS posting path declares no tenant context; the Rust path's context model is the only one, and it depends on `platform.*`, which is undeployed | OBSERVED | **High** | High |
| F5 | Tenant/organisation UUIDs are **hardcoded** in `documents/rag-context.js:50` (production retrieval path) and in six scripts | OBSERVED | **High** | High |
| F6 | Permissions are global; no per-organisation membership or data scope exists in SQLite or the JS layer | OBSERVED | **High** | High |
| F7 | `ledger.events.created_by` is a free string with no relation to `persons`; identity is not resolvable after a rename/delete | OBSERVED | Medium | High |
| F8 | Document access is by id with no ownership check, although `owner_type`/`owner_id` exist | OBSERVED | **High** | Medium-High (no route filter found; not exercised) |
| F9 | `set_config(..., true)` is used consistently (7/7 sites) — no pooled-connection tenant leakage on the paths that set scope | OBSERVED | — (positive control) | High |
| F10 | Rust service fails closed without a context; deployment-wide `PAT_TENANT_ID` fallback is a single-tenant convenience, not isolation | OBSERVED | Medium | High |
| F11 | Static file serving restricted to `public/` with explicit `/var` deny; remote binding opt-in; CSRF origin+content-type checks present | OBSERVED | — (positive controls) | High |

---

## 10. Limits of this investigation

| Item | Status | Why |
|---|---|---|
| Runtime verification of any route | **NOT PERFORMED** | starting `server.js` runs SQLite migrations and inline DDL — a mutation, outside the read-only authorisation |
| Live database grants per role | NOT INSPECTED | `information_schema.role_table_grants` was not queried for the app role; the absence of RLS makes the point regardless |
| Whether `documents/routes.js` is mounted behind an additional scope guard elsewhere | NOT FOUND | `app.use("/api/ingest", documents.routes())` is the only mount (`server.js:3760`) |
| Whether any of the 22 persons share a name (identity ambiguity) | NOT CHECKED | would require enumerating personal data; the schema allows it |
| Exploitability of F3/F8 against a live deployment | **HYPOTHESIS, not demonstrated** | requires a running service and a valid session; neither used |

---

*Investigation only. No security control was modified, bypassed, weakened or tested offensively. No secret, credential, token or connection string is reproduced in this report. Nothing was modified, committed or pushed.*
