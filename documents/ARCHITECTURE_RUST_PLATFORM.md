# ARCHITECTURE — The Rust platform, phase by phase

**Status:** phase 1 of N, landed. Not a rewrite; a migration with a gate at every step.
**Date:** 2026-02
**Register:** Debug_1 `D-CORE-1c`/`D-CORE-1d` extended by this document.

---

## 1. What this is, and what it refuses to be

The brief asks for a unified Rust platform: one canonical domain model, one runtime, one
configuration system, Rust as the host of business logic, accounting, invoicing, inventory,
workflow, permissions, persistence, audit and API.

It also asks for something subtler, in the same breath: *not a big-bang rewrite*, preserving
existing working functionality, boundaries determined by inspection. Those two demands pull in
opposite directions, and this document is where they are reconciled:

> **The migration proceeds only as fast as the conformance gate can prove equivalence, and no
> crate exists before the code it would hold.**

That second clause produced a list of crates that are deliberately **absent** (§7). A workspace
of empty crates is a diagram pretending to be an architecture; a reviewer cannot tell the
difference between a module that does nothing and one that was abandoned, and both look
finished in a directory listing.

### 1.1 What actually exists today in Rust

| Crate | Lines | What it does | Tested how |
|---|---|---|---|
| `crates/patia-domain` | ~700 | Money, CurrencyCode, TaxRate, RoundingRule, AccountingPeriod, typed ids | 23 unit tests |
| `crates/patia-persistence` | ~120 | connection, transaction helper, `IdempotencyKey` | 3 unit tests |
| `crates/patia-audit` | ~150 | canonical JSON, hash-chained audit event | 4 unit tests |
| `crates/patia-runtime` | ~700 | typed config + snapshots, ExecutionContext, permissions, activation | 15 unit + 7 PostgreSQL integration tests |
| `crates/patia-accounting` | ~1500 | the posting core (was `ledger-rs`), CLI binary `pat-ledger`, stock movements | 6 unit tests + the conformance gate |
| `crates/patia-api` | ~700 | HTTP surface: health, apply, trial balance, chain verify | 16 unit + 3 socket integration tests + the gate over HTTP |

**84 Rust tests green, and the conformance gate passes both through the CLI and over HTTP.**
That is the load-bearing claim: not that Rust code exists, but that it is compared.

---

## 2. The crate map, and why it looks like this

```
crates/
  patia-domain          no I/O, no config, no database. Types and arithmetic only
                        (Money, CurrencyCode, Quantity, UnitCost, TaxRate, RoundingRule, ids).
  patia-persistence     connections, transactions, idempotency. Knows SQL, not business.
  patia-audit           canonical JSON + hash chain. Knows nothing but events.
  patia-runtime         config, context, permissions. The only place rules are swapped.
  patia-accounting      posting core; depends on domain + persistence.
  patia-api             HTTP surface; depends on accounting. No async runtime.
```

Dependency direction is one-way and enforced by `cargo`:

```
accounting ──→ domain
    │
    └──→ persistence ──→ (postgres)

runtime ──→ domain, persistence, audit
audit   ──→ domain
```

`patia-domain` depends on nothing in the workspace. That is the whole point: the money type
cannot accidentally acquire a database connection.

### 2.1 Where the existing JavaScript code maps

| Existing module | Target crate | State |
|---|---|---|
| `crates/patia-accounting` (was `ledger-rs`) | `patia-accounting` | ✅ ported, gated |
| `ledger/posting.js` stock movements (K6/H13) | `patia-accounting::stock` | ✅ ported, gated in phase 2 |
| `ledger/posting.js` | `patia-accounting` | provisional: JS is still the live core |
| `ledger/proposals.js` (propose → approve) | `patia-accounting` + `patia-workflow` | not started |
| `kernel/session.js`, `kernel/auth.js` | `patia-security` | not started |
| `kernel/authority.js`, `kernel/registry.js` (57 tools, scopes) | `patia-policy` | not started |
| `documents/*` (ingestion, assembly, registry, 95 Xdoc types) | `patia-documents`, `patia-inventory` | not started |
| `mail/*` (SMTP/IMAP intake, validator gate) | `patia-intake` | not started |
| `documents/workcost.js`, `production.js` (M7 cost of conversion) | `patia-inventory` | not started |
| `server.js` (3,310 lines: HTTP, routes, orchestration) | `patia-api` | not started; M15 decision stands |
| `schema.sql` (`ledger`, `core`) + `migrations/pg/` | `migrations/pg` | ✅ `002_platform.sql` landed |

The document pipeline is the largest body of business logic in the repository (~8,000 lines
across `documents/`). It is also the least stable, because it is still being extended by
milestones. Porting it first would mean porting a moving target; porting it last means the
migration plan has a long tail, and that is the honest shape of it.

---

## 3. Domain model: the decisions that matter

### 3.1 Money is an integer and a currency, together

```rust
pub struct Money { minor: i64, currency: CurrencyCode }
```

Four rules, each of which is a bug that has already cost someone money somewhere:

1. **No float.** Not in a struct field, not in an intermediate, not "just for the rate". Rate
   application multiplies by integer micro-units (`mul_micros`) and rounds with an explicit rule.
2. **No currency-less amount.** `i64` alone was the old interface; it is what let a USD total
   meet an EUR total and produce a number. `checked_add` refuses a mismatch; `Add` panics on
   one, because a mismatch reaching `+` is a programming error, not a data condition.
3. **Precision is declared, not assumed.** `CurrencyCode::parse` consults a table of 18
   currencies. An unknown code is **refused**, not defaulted to 2 — a default of 2 is a silent
   wrong answer for JPY, KRW and every other zero-decimal currency.
4. **Allocation conserves the total.** `allocate(&[weights])` gives the remainder to the last
   part, so the parts always sum to the whole. Splitting 100.00 three ways is 33.34/33.33/33.33,
   never 33.33×3.

### 3.2 Ids are newtypes

`TenantId`, `OrganisationId`, `UserId`, `RequestId`, `DocumentId`, `InvoiceId`, `EntryId` are
`Uuid` newtypes. The compiler now refuses `fn post(tenant: TenantId, user: UserId)` called as
`post(user, tenant)`, which is the multi-tenant bug that RLS alone cannot catch because both
arguments are valid uuid strings.

### 3.3 Rounding and tax are versioned rules, not `Math.round`

`RoundingRule` is `HalfUp | HalfEven | Down`, applied through integer-only `round(numerator,
denominator, rule)` using `i128` intermediates. `TaxRate` carries basis points and can split a
gross amount into net + tax that **sums back exactly** — the property that a "compute VAT by
subtracting" implementation loses on one cent per invoice and never recovers.

The rule is named in configuration and recorded with the posting, so a re-computation two years
later can prove which rule produced the number.

---

## 4. Runtime: configuration that cannot change under a posting

### 4.1 Typed, validated, versioned, atomically swapped

```
platform.platform_config_versions
  (tenant_id, version, config jsonb, state, validation_error, activated_at)
```

* A change is a **new row**, never an `UPDATE` of a value in place.
* `ConfigSnapshot::new` validates before the snapshot exists: an unknown currency, a fiscal
  month outside 1–12, a journal limit below 2, or a converter URL that is not loopback while
  locality is required all refuse to build one.
* Activation order is **read → validate → audit → swap**. If the audit write fails, the new
  rules never take effect.
* Readers clone an `Arc`. An operation that started under version 4 finishes under version 4;
  `ExecutionContext::config()` returns `ConfigVersionMismatch` if the snapshot changed mid-flight.

This is what "read configuration once and cache it in memory" means concretely: a posting does
a pointer copy, not a query per variable.

### 4.2 ExecutionContext, not thread-locals

```rust
pub struct ExecutionContext {
    tenant_id, organisation_id, user_id, request_id,
    permissions, configuration_version,
}
```

Every operation takes one by value. It cannot be ambient because a thread-local "current
tenant" is a security boundary that any `spawn` silently resets, and a background job would
need to remember to copy it. Passing it makes the dependency visible where a reviewer looks.

`ExecutionContext::new` refuses to build a context for an organisation the user is not a member
of. Membership is a row in `platform.membership`; nothing may infer it from a tenant id in the
request.

### 4.3 Permissions are a set

`Permission` is a closed vocabulary of 16 actions (`ledger:post`, `posting:approve`,
`inventory:move`, `platform:configure`, …); `PermissionSet` is a `BTreeSet`. Deliberately not a
role tree: a role is a *mapping* to a set, and putting the tree in the checker would make "why
can this user post?" a graph traversal instead of a lookup.

`PostingPropose` and `PostingApprove` are different permissions, which is the Debug_1 H1
separation expressed in the type system: the assistant may propose, only a person may approve.

### 4.4 Locks, and the deadlock that taught us the rule

The first version of `PlatformRuntime::load` took the database write lock and then called
`activate`, which took it again. Rust's `RwLock` is not reentrant per-thread on the write side,
so the tests **hung** rather than failing — the worst failure mode.

The rule that came out of it: **no lock is held across another lock acquisition, and none across
a network round trip.** Every database access goes through a `with_db` closure whose scope is a
single statement. This is the same rule the brief states for transactions (`§7`), applied to
in-process locks.

---

## 5. Persistence: what the platform schema adds

`migrations/pg/002_platform.sql`:

| Table | Purpose | Key constraint |
|---|---|---|
| `tenant`, `organisation`, `membership`, `person` | tenancy and authorisation facts | membership is the only source of "may act for" |
| `platform_config_versions` | versioned platform config | **at most one `active` per tenant** (partial unique index) |
| `organisation_settings` | per-client fiscal year, chart, inventory method | separate table, so one client cannot change another's behaviour |
| `feature_flag` | per tenant/organisation toggles | absent = disabled, never "maybe" |
| `module_registry`, `policy_versions` | which modules are live, which policy version governs | |
| `audit_event` | append-only, hash-chained | `BEFORE UPDATE OR DELETE` trigger **raises** |
| `event_outbox` | durable intent for external calls (AEAT, Peppol) | `UNIQUE (topic, idempotency_key)` |

Row-level security is enabled on `organisation`, `organisation_settings` and `audit_event`,
keyed on `current_setting('patia.tenant_id')`. It is the floor, not the ceiling: the application
filters, and RLS catches the query that forgot to.

The outbox exists for one reason stated in the brief: **no transaction may be held open across a
network call.** An AEAT submission is committed as intent, delivered by a worker, retried with
an idempotency key, and never decides whether the local books committed.

---

## 6. Concurrency and idempotency

| Concern | Mechanism | Where |
|---|---|---|
| atomic multi-line posting | `Database::transaction`, commit on `Ok`, explicit rollback on `Err` | `patia-persistence` |
| duplicate submission | `IdempotencyKey` + `UNIQUE (topic, idempotency_key)` on outbox; `uq_events_source_ref_type` on ledger | both |
| per-currency balance | `assert_event_has_entries` + per-currency trigger | `schema.sql` (Wave 3a) |
| append-only ledger | chain `append_chain()` under `pg_advisory_xact_lock` | Wave 3a |
| config change during an operation | `configuration_version` checked in `ExecutionContext` | `patia-runtime` |
| tenant crossing | typed ids + membership check + RLS | three layers |

Optimistic locking is not yet used because no Rust path updates a mutable aggregate: the ledger
is append-only and configuration is versioned. It becomes necessary when `patia-workflow` lands.

---

## 7. Absent crates, and why that is a decision

The brief lists `patia-sif`, `patia-exchange`, `patia-invoicing`, `patia-smartrep`,
`patia-workflow`, `patia-ai-gateway`, `patia-api`, `patia-security`, `patia-policy`.

Grepping the repository for SIF, VERI\*FACTU, SmartRep, AEAT, Facturae and EDIFACT returns **no
implementation** — substring hits in registries and one mention of VERI\*FACTU in
`documents/ACCOUNTING_DOCUMENTS_REGISTRY.md`. There is no code, no schema, no test.

So:

* **`patia-sif`, `patia-exchange`, `patia-smartrep`** — not created. When the first SIF record
  is written, the crate appears with the code that writes it. Creating them now would put four
  empty directories in a reviewer's `cargo tree` and imply work that has not started.
* **`patia-api`** — deferred. `server.js` is 3,310 lines of Express and 57 tools; it is the
  live system. It moves after the domains it serves have moved, otherwise the API layer is
  rewritten twice. M15 (decomposition) waits for these seams.
* **`patia-security`, `patia-policy`** — folded into `patia-runtime` for now, because
  `Permission`/`PermissionSet`/`ExecutionContext` are ~200 lines. Splitting them out is a
  five-minute change the day they grow past a lookup table.
* **`patia-invoicing`** — the invoice model belongs with the canonical document model, which is
  the `documents/` port. Until the invoice adapters (UBL/CII/EDIFACT/Facturae) exist in Rust,
  a crate name alone decides nothing.

This is a smaller architecture than the brief's diagram, and it is the one the code supports.

---

## 8. Migration phases

Each phase ends in a gate; a phase that cannot pass its gate does not merge.

| Phase | Content | Gate | State |
|---|---|---|---|
| 0 | `ledger-rs` posting core | conformance: JS vs Rust identical | ✅ |
| 1 | workspace, domain, persistence, audit, runtime, platform schema | 49 Rust tests + conformance still green | ✅ **this phase** |
| 2 | stock movements in Rust (receipt/issue/transfer/adjustment, batch consumption, FIFO + weighted average) | extended conformance corpus: 20 cases, 8 movements, 4 batches, identical ledger | ✅ **this phase** |
| 3 | `patia-api` serving postings behind a flag, health check, rollback | both cores serve; a kill switch returns traffic to JS | ✅ **this phase** |
| 4 | proposals/workflow in Rust (`propose`/`approve`/`reject`, separation of duties) | H1/H2/H3 re-verified in Rust | |
| 5 | `patia-security` (sessions, scrypt, HMAC, lockout) | auth parity tests | |
| 6 | documents + inventory (the 8,000-line `documents/` body) | registry coverage unchanged at 92.9% | |
| 7 | `server.js` decommissioned | 57 tools served by `patia-api` | |

### Phase 3: the switch

`ledger/core.js` is the only place that chooses a core, and it has three modes:

| `PAT_LEDGER_CORE` | Behaviour |
|---|---|
| `js` (default) | the service is not consulted at all |
| `shadow` | JS posts; the operation is **also** sent to the service; divergence is logged, never acted on |
| `rust` | every operation goes to the service; a failure is a failure |

**There is no "try rust, fall back to js" mode, and that is the design.** A posting is not a
GET: if the service committed the operation and the answer was lost on the wire, a fallback
would post it twice. `applyRust` makes exactly one attempt, and a transport failure is reported
with the words *"nothing was retried"* in the error — so a support engineer reading a log knows
whether the books were touched.

The service itself (`crates/patia-api`):

* **health** is unauthenticated (a health check that needs a credential is one nobody runs) and
  reports: database reachable, hash chain verifies, uptime, connections served. It reports no
  balances, no ids, no DSN — a health route is usually the least protected thing on a box.
* **writes require a bearer token**, compared in constant time. The token authorises the
  *service*, not a person: who posted is still carried by the operation and, in production, the
  proposal id from the JS side. A second permission system here would be a second answer to
  "who may post".
* **refusals are 422, not 500** — the request was well formed and the ledger said no. A caller
  that cannot tell those apart retries the wrong one.
* the HTTP/1.1 reader is written by hand: no async runtime, one thread per connection, because
  a posting waits on a database. It enforces header/body limits *before* reading, refuses
  chunked encoding rather than half-implementing it, and binds loopback unless
  `PAT_ALLOW_REMOTE=1`.

Rollback is one line in `.env` (`PAT_LEDGER_CORE=js`) plus a restart of the backend — no
migration, no data change, because both cores write the same tables under the same
DB-enforced invariants. That is what made this phase safe to attempt: the invariants were never
moved into either implementation.

**Residual gap, stated rather than implied:** reversals still execute in the JS core in `rust`
mode, because `posting.reverse({operationId, reason})` is a different shape from the service's
operation payload. `ledger/core.js` logs a warning every time it happens instead of pretending
otherwise.

Phase 2 was predicted to be where the cores diverge, and it was. The gate found three real
defects — all in the JavaScript core, none in the port — which is the argument for building the
gate before the service:

* **Stock costing ran on binary floats.** `Number(b.unit_cost)`, `op.quantity * avgCost` and
  `totalCost += take * Number(b.unit_cost)` converted PostgreSQL `NUMERIC` values to doubles. A
  receipt of 10 units at 12.3456 posted **123.456** — a sub-cent debit that the ledger accepted,
  because `debit_amount` is `NUMERIC` and nothing downstream required minor units. Invisible in
  review: the number is plausible and balances. Fixed by `ledger/amount.js` (BigInt scaled
  integers, one rounding rule), which the Rust core already had.
* **A transfer to the same warehouse was accepted.** It posts Dr 1200 / Cr 1200 — balanced, and
  a claim that inventory moved when nothing did. The Rust core refused it; the JS core now does.
* **No `transfer` account mapping existed in the seed.** The movement family (M11) declares a
  transfer recipe and the mappings never included one, so a transfer could not be posted by any
  core. Found by writing the corpus, which is what a corpus is for.

---

## 9. What phase 1 does not prove

Being explicit, because "tests pass" is not the same as "this is done":

* **No traffic goes to the Rust core.** `ledger/posting.js` is still the live implementation.
  `D-CORE-1d` (the switch) is unstarted: there is no health check, no flag, no rollback story.
* **Proposals, documents and inventory masters are not ported.** The harness prints that gap on
  success, deliberately, so it cannot be mistaken for completeness.
* **Reversals do not go through the service** in `rust` mode (see phase 3). They are logged.
* **No supervisor yet.** `scripts/ledger-service.sh` starts a `nohup` process; a real deployment
  wants systemd/launchd, restart-on-failure and log rotation. That is a deployment task, not a
  conformance one, and it is not done.
* **The runtime is not wired to any module.** `PlatformRuntime` is exercised by its own tests;
  nothing in `server.js` reads a `ConfigSnapshot` yet.
* **`organisation_settings` is defined but unused.** Per-organisation overrides exist in schema
  and not in behaviour.
* **RLS is untested.** The policies are created; no test yet opens a session with
  `patia.tenant_id` set and proves another tenant's rows are invisible. That is a phase-2 item
  and it belongs in the same test file as the isolation it claims.
* **The audit chain is not a signature.** Whoever can write `platform.audit_event` can
  recompute the chain. It detects silent edits; it does not defeat an attacker with write
  access. Key infrastructure is a separate decision, not an oversight.

---

## 10. How to run it

```bash
cargo test                                  # 84 Rust tests, no database needed
cargo build -p patia-accounting -p patia-api
node scripts/conformance.js                 # JS vs Rust CLI, incl. stock — must say PASSED
node scripts/conformance.js --via-service   # the same, over HTTP through patia-api
./scripts/pg-runtime-check.sh               # platform schema + runtime + service, throwaway PG
./scripts/ledger-service.sh start|status|stop
npm test                                    # the JavaScript suite (512 tests)
```

The last line is the point of the phase: the JavaScript system still runs exactly as before —
with one exception it needed anyway, because the gate proved its stock costing was wrong.
