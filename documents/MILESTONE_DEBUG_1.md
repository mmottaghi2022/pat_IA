# Debug_1 — external code-review remediation register

> **Status: OPEN — waves 1–5 and 3c landed.** All 42 findings were reproduced against the code
> on 2026-12-01. **Wave 1 (access control)** is implemented and verified against the running
> server (§1.1). **Wave 2 (installability + a PostgreSQL harness)** is implemented and
> verified on an empty database (§1.2). Waves 3–5 remain open, and wave 3 now has an
> executable backlog (§1.2).

| | |
|---|---|
| **Milestone** | Debug_1 (first remediation milestone after M11) |
| **Opened** | 2026-12-01 |
| **Reviewed commit** | `2cbf22c409422af186110dda171e085efdcf3700` (39 commits) — verified as HEAD |
| **Source** | External consultancy code review, Maxwel Consulting, written in German (`2026 12 01 - Code-Review Pat_IA.md`) |
| **Review method** | Static reading plus two independent cross-checks (GPT‑6 Astra, Gemini 4 Neon), then re-checking of adopted findings. No repository code was executed by the reviewers |
| **Our verification** | **All 42 findings reproduced** on 2026-12-01 — method and evidence in §3 |
| **Verified by** | Read-only inspection **plus** live probes against the running backend (`:4000`), which the reviewers did not run |

---

## 1. Verification result

| Verdict | Count |
|---|---|
| **Confirmed** — reproduced as described | 39 |
| **Confirmed, worse than described** — reproduced and materially aggravated | 2 (K3, M4) |
| **Confirmed with correction** — reproduced, detail refined | 1 (M12) |
| **Rejected** | 0 |
| **New findings raised during verification** | 3 (N7, N8, D1) |

The review is **factually reliable**, including line references that proved exact to the line
(`scripts/start.sh:55`). Two of its own retractions are consistent with our checks
(`better-sqlite3` is in `package.json`; no credentials in git history).

Separately: the review's *final verdict* — no real data, no network exposure, in the current
state — is **adopted without qualification**. K2 is not a theoretical exposure. It was
demonstrated: the 2.5 MB SQLite database was downloaded over HTTP without credentials, and the
`/var` deny-rule was bypassed with percent-encoding to retrieve a converted document.

### 1.1 Wave 1 result — verified against the running server

The probes that demonstrated the exposures now fail. Same machine, same database:

| Probe | Before (2026-12-01) | After wave 1 |
|---|---|---|
| `GET /pat.db` | **200**, 2,572,288 bytes of SQLite | **404** |
| `GET /%76ar/documents/…/document.json` | **200**, 84,888 bytes | **404** |
| `GET /README.md` (served by `express.static('.')`) | 200 | **404** (only `public/` is served) |
| `GET /.env` | 404 (dotfile) | 404 |
| `POST /api/operations` (no session) | 400 → route ran | **401 UNAUTHENTICATED** |
| `POST /api/reset` (no session) | 200, wiped eight tables | **401** |
| `POST /api/reset` (session, accounting role) | n/a | **403 FORBIDDEN_ROLE** |
| `POST /api/pat/chat` (no session) | ran, caller chose the model | **401** |
| MCP `confirm_object` with `persona:{name:"Zed2",title:"HIL"}` | **passed the `hil` scope** | **401** (no session) → and a title no longer mints a role |
| Session body claiming another person | was honoured | **403 IDENTITY_MISMATCH** |
| `POST /api/session` with an unknown name | n/a | 401, identical answer to a wrong PIN |

Three defects were found **in the fix itself** while verifying it, which is why this
section exists rather than a claim of success:

1. The gate was first mounted *after* the route definitions, so `POST /api/operations`
   still answered 400 (route ran) instead of 401. Express matches in registration
   order; the gate now sits before the first route.
2. `PAT_ALLOW_REMOTE` was mapped to "any non-loopback client may use the ingest API"
   (M8) — separated.
3. The demo reset route raised `FOREIGN KEY constraint failed` the first time it was
   actually exercised: it deleted parents before children, and `vendor_supplies`
   referenced `objects`. Fixed with deferred FK checks; the route now also requires
   HIL/CEO and records a `demo_reset` auth event.

### 1.2 Wave 2 result — the install, proven on an empty database

PostgreSQL 18.6 is available on this machine (Postgres.app), so K5 was reproduced for
real rather than by reading: a throwaway cluster, an empty `core` database, `schema.sql`:

```
psql:schema.sql:191: ERROR:  relation "core.parties" does not exist
tables created: 0
```

Exactly as reported. The fixes, all verified by re-running the same install:

| # | Defect (K5) | Fix | Verified |
|---|---|---|---|
| 1 | `core.items` referenced `core.parties` (l.191) before it was created (l.293) | the FK is added after `core.parties` exists | 16 tables created, no error |
| 2 | `compute_event_hash()` calls `digest()`, `pgcrypto` never installed | `CREATE EXTENSION IF NOT EXISTS pgcrypto` | extension present; a balanced event posts and is hashed |
| 3 | `seed.sql` missing a comma after the `5150` row | comma added | seed applies |
| 4 | account `7200` used type `other`, not in the enum | it is `revenue` / credit (a gain is credited; a loss is a debit on the same account) | 48 accounts |
| 5 | `1130`/`1590`/`1690` are assets with a **credit** normal balance and the trigger rejected them | `ledger.accounts.is_contra`; the trigger now requires the *opposite* side and refuses a contra account that is not opposite | 3 contra accounts, and a mis-flagged one is refused |
| 6 | `setup.sh` printed "✓ done" regardless: `psql` without `ON_ERROR_STOP`, output piped through `grep -v` under `pipefail` (an empty error list = exit 1 = abort; a full one = exit 0 = success) | `-v ON_ERROR_STOP=1`, errors fatal, no swallowing, plus a post-install assertion on account count | `npm run ci:postgres` green |

Point 6 is worth keeping: the failure mode was inverted — the *clean* run aborted and the
*broken* run reported success. That is why the gate now asserts what the database
actually contains instead of trusting an exit code.

**The harness (H15).** `scripts/ci-postgres.sh` creates its own cluster in a temp
directory on `:55432` (never a developer's database — the machine here has an unrelated
cluster on `:5433`), applies schema + seed, and then checks the invariants the DDL
claims: pgcrypto present, a balanced event posts and is hashed, an unbalanced event is
refused, posted entries are immutable, a mis-flagged contra account is refused.

`tests/pg-posting-contract.test.js` is the wave-3 backlog as executable assertions —
**7 failing, 2 passing** on a fresh install:

| Contract | Failed? | Finding |
|---|---|---|
| a cross-currency event must not be accepted | **fails** | H7 |
| the event hash must be computed over the entry content | **fails** | H8 |
| a chain verifier must exist in the database | **fails** | H8 |
| no line may be inserted into a posted event | **fails** | H9 |
| the same source reference must not post twice | **fails** | H10 |
| recording consumption must decrement the batch | **fails** | K6 |
| batches must carry the warehouse they are in | **fails** | H13 |
| over-issue is refused by the database | passes (CHECK exists) | K6 |
| ledger amounts are exact numeric, scale 2 | passes (guard) | H14 |

The first draft of that file "passed" 7 of 11 tests because it executed the correct SQL
itself — a test that proves the test. It was rewritten to assert only what must hold
whatever code writes the rows: a constraint, a trigger or a verifier.

### 1.3 Wave 3a result — the invariants are in the database

D-CORE-1a was "make PostgreSQL enforce what must never break, before any rewrite". The
seven failing contracts from §1.2 are now green, and the fixes are DDL:

| Contract | Was | Now |
|---|---|---|
| H7 cross-currency balance | `SUM(debit) <> SUM(credit)` across currencies | per-currency comparison (a note in EUR and a note in USD never net) |
| H8 hash covers content | id/type/timestamp only | `ledger.compute_event_hash(event_id)` hashes the identity **and every line** (account, debit, credit, currency) |
| H8 verifier | none existed | `ledger.verify_chain()` recomputes every hash, checks linkage, and reports posted events that never reached the chain |
| H9 lines added to a posted event | triggers covered UPDATE/DELETE only | the chain row closes the event: `block_closed_event_entries` refuses any later line |
| H10 retry double-post | `source_ref` not unique | unique `(source_ref, event_type)` — a retry collides, an invoice and its price variance do not |
| K6 consumption moved no stock | nothing tied consumption to `quantity_remaining` | `apply_batch_consumption` decrements the batch (a receipt's provenance row is skipped, by movement type) |
| H13 batches had no location | — | `core.batches.warehouse_id` |

Two findings came out of building this, both recorded rather than smoothed over:

1. **A posted event with zero entries could be committed.** The balance check only runs
   when a line is inserted, so an event inserted alone was invisible to it *and* to the
   chain. Found because the CI fixture inserted the event and the lines in two separate
   `psql` calls; `assert_event_has_entries` (deferred) now refuses it, and the CI asserts
   the refusal.
2. **The FIFO branch decremented stock itself.** With the trigger in place that would have
   decremented twice, so the explicit `UPDATE core.batches` was removed: the database is
   now the single place stock moves, and the weighted-average branch inherits the
   behaviour it never had.

The upgrade path for an existing database is `migrations/upgrades/001_wave3_invariants.sql`
(create-or-replace + a backfill that chains the postings already there). Verified on a
simulated pre-wave-3 database: the legacy event was chained, `verify_chain()` returned
true, a re-run was a no-op, and a new posting afterwards chained correctly.

Still open in §6 (D-CORE-1b/1c): the posting core is **not** extracted yet, and there is no
Rust service. H13 is a column, not yet a rule the posting code enforces; the handler still
does not require a warehouse on a movement.

### 1.4 Wave 3b result — the posting core is a module, and it is testable

D-CORE-1b existed for one reason: the posting logic could not be exercised without booting
the whole backend, which is how K6 (stock never decreasing) survived. It now lives in
`ledger/posting.js` behind five entry points:

```
apply(op)                      one operation, one transaction
postEvent(event, {client})     the primitive every path uses
reverse({operationId, …})      a new offsetting event; the original untouched
balance({accountCode, currency, asOf})
trialBalance({asOf})           every account, per currency, never summed
```

`server.js` keeps the HTTP and tool layers and calls `posting.apply(op)` from both — the
route and the three ledger tools now share one path, which is the structural version of
wave 4's "one posting path" for these operations. `server.js` shrank by 504 lines and the
accounting code moved byte-for-byte: the extraction was verified by the suite, not by
reading the diff.

**Handler-level tests against PostgreSQL** (`tests/pg-posting-core.test.js`, 11 passing +
4 todo) — the thing H15 said was missing:

| Test | Asserts |
|---|---|
| postEvent | a balanced event posts and `verify_chain()` returns true |
| postEvent | an unbalanced event and a cross-currency event are refused |
| **K6** | a receipt creates stock and an issue reduces it — through the real handler |
| **K6** | the weighted-average path moves stock too (the branch that posted cost and left stock alone) |
| **K6** | an over-issue is refused and moves nothing (no partial consumption) |
| invoice | the payable moves by exactly the invoice total |
| payment | the payment reduces the payable |
| reversal | a new offsetting event; the original stays posted and unchanged |
| **H10** | applying the same invoice twice is refused by the database |
| trialBalance | one row per account **and** currency |

Four `todo` entries record what the handlers still get wrong, so they show up in the runner
instead of being either hidden or turning CI red: **H11** (invoice posts the gross, no tax
split), **H12** (variance without a receipt), **H13** (a movement need not name a
warehouse), **H7** (the handler omits currency, so a EUR invoice posts in USD).

Two fixture bugs of my own were caught by the new tests and fixed: `postEvent` returned a
bare string where the API documents `{eventId}`, and the test fixture assumed
`core.warehouses(code, name)` when the table is `(name, location)`.

### 1.5 Wave 4a result — one posting path: propose, then approve

**H1 was the claim the product rests on** ("the assistant cannot post"), and it was false:
`record_invoice` wrote `status = 'posted'` with only a role check. A role check says a
*category* of person may act; it does not say a person looked at these numbers.

The posting is now two halves, and `ledger/proposals.js` owns the second:

| Step | What happens |
|---|---|
| `record_invoice` / `record_payment` | records a **proposal** (`ledger_proposals`); no ledger connection is opened, and an unreachable party master becomes a warning on the proposal rather than a failure to record it |
| `POST /api/pat/proposals/:id/approve` | requires the accounting scope **and a person different from the proposer** (`SELF_APPROVAL`) |
| execution | `posting.apply()` on the **stored** operation — approval takes an id, never a payload — with `source_ref = proposal_id` |
| failure | the approval is kept, the proposal becomes `failed` with the reason (`ledger database unreachable (ECONNREFUSED)`) |

Idempotency is structural: `(source_ref, event_type)` is unique in the ledger (wave 3a), so
a second execution is refused by the database even if the module is called twice.

Verified live, three steps: Priya (accounting) proposes → Priya is refused with
`SELF_APPROVAL` → Jane (finance) approves, the posting fails (no local PostgreSQL) and the
proposal records `failed` with `approved_by: Jane Lee`. That last line is the point: the
decision is evidence even when the posting is not.

Also in this wave:

| Finding | Fix |
|---|---|
| **H2** | `/api/pat/decisions/record` takes the decider from the session, not the body, and refuses a caller who is not the resolved decider (`NOT_THE_DECIDER`). A delegate records themselves, not the person they stood in for. |
| **H3** | `confirm_object` is reachable by both roles, and each **transition** is role- and state-checked: `hil_approved` only from `pending` by `hil`; `accounting_approved` only from `hil_approved` by `accounting` (`WRONG_ROLE` / `WRONG_STAGE`). The HIL role can no longer perform the accounting step. |
| **H5** | A document can no longer be approved before it is processed: it must be `converted`, have an extraction and a passed validation verdict. Blocking reviews are reported first, so the reviewer is told what to fix. |
| **H6** | An empty `work_center_authority` list now **denies** instead of allowing anyone (`allowed.length &&` was the bug), and nobody validates their own production report (`SELF_VALIDATION`). |

Three of my own fixtures had to change with the behaviour, which is the useful signal that
the controls are real: a mail test asserted `NOT_A_VALIDATOR` where the reporter now gets
`SELF_VALIDATION`; a kernel test asserted `FORBIDDEN_SCOPE` for `confirm_object` by
accounting, which is now allowed at the gate and refused at the transition; and the
pipeline test's expected error code moved to `BLOCKING_REVIEWS` only because the verdict
check is deliberately ordered *after* it.

### 1.6 Wave 4b result — provenance, routing and the smaller controls

| Finding | Was | Now |
|---|---|---|
| **H4** | a caller-supplied `payload` was folded into the overrides and labelled "supplied by the reviewer" | overrides carry their source: `override(model)` with "supplied by the assistant during assembly — NOT read from the document and not yet reviewed by a person". The tool also returns a `MODEL_SUPPLIED_VALUES` warning naming the fields |
| **M1** | the router returned six intent names that `INTENT_TOOLS` did not have, so they fell through to `general` and the approval tools were never offered | the router returns the filter's keys (`approval`, `workflow`, `ledger`, `general`); a test asserts every value it can return is a key |
| **M2** | the envelope carried no `raw`, so `searchDocuments()` searched an empty string whenever no object or party was named | the envelope includes `raw` |
| **M3** | approving a document action only changed a status | an approved action's Xdoc legs become a **ledger proposal** (`journal_entry`, `source_ref = action_id`) and an accountant releases it — so approval means "in the pipeline", never "posted". An action with no legs is approved and says it posts nothing |
| **M4** | a legal hold was `retention_until = NULL`, and `assign()` overwrote it, silently releasing the hold on re-processing | `documents.legal_hold` (migration 021, with a backfill); `assign()` leaves the date alone while held and says so |
| **M5** | `processed = 1` was set before any work, so a message whose attachment failed was never retried | set at the end of every path; a failed attachment leaves the message pending with its classification recorded |

The document decision route also stopped taking `actor` from the request body (H2's rule
applied to the one place it had been missed).

### 1.7 Wave 5 result — the remaining findings, and two decisions left on the record

| Finding | Was | Now |
|---|---|---|
| **H13** | the column existed; the *rule* did not | a movement must name an existing, active warehouse (a transfer must name both ends), and a receipt stamps the batch it creates with its location |
| **N1** | `JSON.stringify(x, Object.keys(x).sort())` — a replacer **array**, which filters keys at every level, so nested objects serialised as `{}` and two invoices with different lines hashed identically | a canonical serializer (deep key sort, array order preserved); verified: different lines ⇒ different hash, key order irrelevant |
| **N2** | `checkFilingGate` was called only from tests | `propose_document_action` consults it for the tax family and refuses with `FILING_GATE_BLOCKED` |
| **N3** | intake used `statSync`, which follows a symlink — write access to the watched folder was enough to have the harness read an arbitrary file | `lstat` + `INTAKE_SYMLINK_REFUSED` |
| **N4** | the prompt instructs Pat to record delivery terms in `vendor_terms`, and no tool could write that table | `set_vendor_terms` (write, procurement/accounting/operations/ceo), offered in the sourcing intent, with an EXW freight hint |
| **N6** | a pasted review as RTF and an extension-less PNG were tracked | untracked, added to `.gitignore`, kept on disk |
| **M6** | IMAP login was the fixed `pat`/`pat` | generated per boot (or `PAT_IMAP_USER`/`PAT_IMAP_PASSWORD`), reported once by the server |
| **M7** | SMTP advertised a 25 MB limit and enforced nothing | the advertised limit is the enforced one; an oversized message is refused with `552 5.3.4` mid-stream |
| **M10** | `.env` was never loaded, so `.env.example` was decoration, and a missing `~/.pi/agent/models.json` stopped the server from starting | a 30-line loader (`kernel/env.js`, real environment wins); the provider resolves from models.json **or** `PAT_MODEL_BASE_URL`/`PAT_MODEL_API_KEY` (or `OPENAI_*`/`OPENROUTER_API_KEY`), and the failure names what to set |
| **M12** | the warehouse view silently showed sample data | labelled, like the ledger view already was |

**Two findings are decisions rather than patches**, and they are recorded as such:

- **M15 (`server.js`, 3,311 lines).** The posting core has been extracted (wave 3b) and the
  kernel was already its own module, which is where the safety-critical logic lived. What
  remains is the HTTP surface and the tool dispatch — large, but boring and hard to move
  without inventing a framework. Decomposing it further is refactoring, not remediation, and
  belongs with wave 3c: the Rust service will absorb the posting paths, and the routes can be
  split along the seams that leaves. Doing it twice would be waste.
- **M14 (master data in two stores).** There is no single-owner rule to enforce yet: SQLite
  holds the document-side warehouse master because ingest must work without PostgreSQL, and
  PostgreSQL holds `core.warehouses` because movements need a foreign key. Deciding the owner
  is a data-architecture decision with migration consequences, not a defect fix. The current
  position is recorded here: **the document side owns the code, PostgreSQL owns the id**, and
  the two are reconciled when a movement names a warehouse.

### 1.8 Wave 3c result — a second core, proven identical

The Rust core is in `ledger-rs/` (rustc 1.100.1, `postgres` + `serde`, no async runtime) and
implements the same contract as `ledger/posting.js`: `journal_entry`, `invoice`, `payment`,
`reversal`, plus `balance` / `trialBalance` / chain verification.

**The gate is not "it compiles".** `scripts/conformance.js` boots a throwaway cluster, creates
two databases, applies `schema.sql` + `seed.sql` to both, runs the **same corpus** through the
JS core against one and the Rust binary against the other, and compares:

| Compared | Result |
|---|---|
| per case: accepted or refused | 8/8 agreed (5 accepted, 3 refused) |
| per case: result shape | agreed |
| final trial balance, per account **and** currency | identical across 8 rows |
| `ledger.verify_chain()` | both true, same event count |

```
✅ CONFORMANCE PASSED — the two posting cores produce identical ledgers for this corpus.
```

**The gate paid for itself immediately.** The first run diverged by exactly 1,250.00 on two
accounts, and the cause was not the port: the JS core posted a phantom price variance when an
invoice had no linked receipt (H12). With nothing received there is nothing to compare, so
there is no variance — the JS was wrong and Rust was right. Rather than copy the bug into the
new core, the JS was fixed (B2's `linkedMovementIds.length &&` guard), which also retired the
H12 `todo` in `tests/pg-posting-core.test.js` as a real test.

Also verified: the Rust money parser is exact (i64 minor units, no floats), its balance check
is per currency, and it refuses a line with both sides as well as a second decimal separator
(`12.3.4` must not become 12.34). `cargo test`: 6 passing.

**Not ported, and stated as such by the harness itself:** stock movements (receipt, issue,
transfer, adjustment). Those are the biggest handler in the JS core (`handleStockMovement`)
and the conformance run prints the gap on success rather than implying completeness.

## 2. What could and could not be tested

| | |
|---|---|
| **Executed** | HTTP probes against the running backend (anonymous GETs, MCP `call_tool` with chosen personas, static-file access, encoded-path bypass), Node one-liners against the real payload hash function, SQLite/schema introspection |
| **Not executed** | Anything requiring PostgreSQL — it was **not running** during verification, so every PG-dependent claim (K5, K6, H7–H12, H14) was verified **by reading the code and schema only**. They are confirmed by inspection, not by a failed/observed transaction |
| **Not attempted** | Exploiting K4 (SQL injection): it needs PostgreSQL and would write data. Confirmed by code path; the reviewers' assessment (single statement, subqueries only) is consistent with `pg`'s extended protocol |
| **Not run** | The test suite, for this milestone. No code changed; the last recorded run was 415 tests / 414 pass / 1 skipped |

## 3. Evidence log (the audit trail this milestone is built on)

Each item is reproducible in one command against a running backend.

| # | Probe | Result |
|---|---|---|
| 1 | `GET /pat.db` | `HTTP 200`, **2,572,288 bytes**, `file` → *SQLite 3.x database, user version 17* — no credentials |
| 2 | `GET /var/documents/…/document.json` | `HTTP 404` — the deny rule works on the literal path |
| 3 | `GET /%76ar/documents/…/document.json` | **`HTTP 200`, 84,888 bytes** — deny rule bypassed by percent-encoding |
| 4 | `GET /.env` | `HTTP 404` — Express does not serve dotfiles (confirms the review's nuance) |
| 5 | `POST /api/mcp` `confirm_object`, no persona | `FORBIDDEN_SCOPE` — scope enforcement *does* work when no identity is claimed |
| 6 | …same, `persona: {"name":"Ink"}` | **passes the `hil` scope** (fails only on missing arguments) |
| 7 | …same, `persona: {"name":"Zed2","title":"HIL"}` | **passes the `hil` scope** — an invented name plus a title yields the HIL role (K3, sharpened) |
| 8 | …same, `persona: {"name":"Zed1"}` | `FORBIDDEN_SCOPE` — unknown name without title is correctly refused |
| 9 | …same name once with `title:"HIL"`, then without any title | **both pass** — role cache is keyed on name only (new finding N7) |
| 10 | `computeDocumentHash({net_amount, line_items})` vs the same with entirely different lines | **identical hashes** — nested keys are dropped by the array replacer (N1) |
| 11 | `app.listen(PORT)` with no host | binds all interfaces (K1) |
| 12 | `schema.sql` inspection | `core.items` (l.180) → `core.parties` (l.293); no `CREATE EXTENSION pgcrypto`; balance trigger sums without currency; hash omits amounts (K5, H7, H8) |
| 13 | `seed.sql:56` | `('5150', … 'debit')` without a trailing comma; account `7200` type `other` not in the enum; `1130/1590/1690` are `asset` + `credit`, which the trigger rejects (K5) |

## 4. Decisions

Four decision classes. The class determines who owns the work and when it can land.

| Class | Meaning |
|---|---|
| **FIX** | Local correction, no design change. Do it now; it cannot regress anything |
| **REDESIGN** | The current structure cannot hold the invariant. Needs a design decision first |
| **REBUILD** | The component is being replaced (see §6, core accounting) |
| **ACCEPT** | Real, judged acceptable **with a recorded rationale** — never silently |

## 5. Finding register with verdicts

### 5.1 Critical

| ID | Verdict | Decision | Wave |
|---|---|---|---|
| **K1** No auth on 59 app routes; binds all interfaces; reset + model choice caller-controlled | **Confirmed** → **FIXED (wave 1)** | Session gate on `/api` mounted before the first route; loopback bind by default (a network bind with `PAT_AUTH=0` refuses to start); model pinned by `PAT_MODEL`; reset requires HIL/CEO and is audited | 1 ✅ |
| **K2** `pat.db` and evidence downloadable over HTTP; `/var` deny bypassable | **Confirmed — demonstrated** → **FIXED (wave 1)** | Only `public/` is served; runtime data is outside it, so the encoded-path trick has nothing to reach | 1 ✅ |
| **K3** Identity/role from the request; title fallback mints roles | **Confirmed — worse** (evidence 5–9) → **FIXED (wave 1)** | Identity only from a session (PIN → scrypt → HMAC token); title fallback deleted; unknown caller fails closed; a body persona that differs from the session is refused | 1 ✅ |
| **K4** SQL injection via `create_followup` | **Confirmed** → **FIXED (wave 1)** | Value bound as `$7::int`; `validateArgs` now enforces declared types, enums and ranges on every argument; the sibling `createFollowup` was parameterised too | 1 ✅ |
| **K5** Fresh install fails on four independent defects | **Confirmed** (evidence 12–13) | **FIX** — but the contra-asset rule is a **REDESIGN**: `asset`+`credit` is correct accounting, so the "one hard rule" trigger is wrong, not the seed | 2 |
| **K6** `weighted_average` never decrements stock and never checks sufficiency | **Confirmed** (FIFO branch updates `quantity_remaining`; weighted-average branch does not) | **REBUILD** — part of the posting core (§6) | 3 |

### 5.2 High — approvals and the assistant

| ID | Verdict | Decision | Wave |
|---|---|---|---|
| **H1** Invoice/payment tools post `status='posted'` with no approval | **Confirmed** | **REDESIGN** — one posting path; tools propose only | 4 |
| **H2** Approvals register does not evidence the decider; chain never verified | **Confirmed** (decider = `r.decider`; `decided_by` from request body; no verify function exists) | **REDESIGN** — decider = authenticated session; verify the chain on read and on write | 4 |
| **H3** Two-stage master-data approval skippable by the HIL role | **Confirmed** (`confirm_object` scope `hil`, accepts `accounting_approved`) | **FIX** — split into two scoped tools with a status precondition | 4 |
| **H4** Model-supplied payload recorded as reviewer correction | **Confirmed** (`payload` merged into `overrides`; provenance says "supplied by the reviewer") | **FIX** — drop `payload` for Xdoc proposals; add a distinct `model_supplied` provenance source | 4 |
| **H5** Documents approvable before processing | **Confirmed** (only `failed` and blocking reviews are refused; approver from body) | **FIX** — require `converted` + extraction + validation verdict before approval | 4 |
| **H6** Production/period controls bypassable | **Confirmed** (`allowed.length &&` guard; no self-validation check; `record_production_report` and `close_period` both scope `*`) | **REDESIGN** — empty authority = deny, not allow; self-validation refused; posting authority required | 4 |

### 5.3 High — accounting and inventory

| ID | Verdict | Decision | Wave |
|---|---|---|---|
| **H7** Balance not checked per currency | **Confirmed** (`SUM(debit) <> SUM(credit)` with no currency grouping) | **REBUILD** (§6) | 3 |
| **H8** Hash omits amounts/accounts; predecessor chosen by `created_at` without a lock or tiebreaker; never verified | **Confirmed** | **REBUILD** (§6) — content-addressed chain over the full entry set + monotonic sequence | 3 |
| **H9** Lines can be inserted into a posted event | **Confirmed** (triggers cover UPDATE/DELETE only) | **FIX** — refuse INSERT into a posted event's entries | 3 |
| **H10** No idempotency; `source_ref` not unique; no double-reversal guard | **Confirmed** | **REBUILD** (§6) — idempotency key on the posting API, unique constraint, reversal-once invariant | 3 |
| **H11** No tax split on sales or purchase invoices | **Confirmed** (Dr 1100 / Cr 4000 for the gross; no 2300/2200 legs) | **REBUILD** (§6) — post from the Xdoc tax template, not from a gross total | 3 |
| **H12** Price variance vs an expected 0, posted to inventory; reversal leaves the variance | **Confirmed** (`receiptCostInfo` returns `estimated: 0` with no movements; account defaults to 1200) | **REBUILD** (§6) — no GRN = no variance leg | 3 |
| **H13** Batches carry no location; transfers reduce stock without adding it | **Confirmed** (`core.batches` has no location column; warehouses exist only on movements) | **REBUILD** (§6) — stock is per item **and** location | 3 |
| **H14** Posting core uses floats with a 0.005 tolerance | **Confirmed** (`Number()`; `Math.abs(d - c) > 0.005`) | **REBUILD** (§6) — exact decimal only | 3 |
| **H15** No test boots the server or exercises posting against PostgreSQL | **Confirmed** (no test requires `server.js`, `pg`, or spawns a process) | **FIX** — wave 2, and it is the precondition for the rebuild | 2 |

### 5.4 Medium and low

| ID | Verdict | Decision | Wave |
|---|---|---|---|
| **M1** Intent names and tool-set keys disagree (only `document`/`purchase_request` match) | **Confirmed** | FIX | 4 |
| **M2** Router never passes `raw`, so document search runs on entity names only | **Confirmed** (`route()` returns no `raw`; `searchDocuments` reads `envelope.raw`) | FIX | 4 |
| **M3** Approved document actions are never executed | **Confirmed** (no executor exists) | FIX | 4 |
| **M4** Re-processing overwrites a legal hold | **Confirmed — worse**: a hold is stored as `retention_until = NULL`, and `assign()` unconditionally overwrites it, so a held document is indistinguishable from a `PERM` one | REDESIGN — an explicit `legal_hold` column | 4 |
| **M5** Mail marked processed before processing finishes | **Confirmed** (`processed = 1` before dispatch) | FIX | 4 |
| **M6** Mail sender forgeable; IMAP `pat`/`pat` | **Confirmed** (loopback-only, so impact is local) | FIX — random credentials at start, document the trust boundary | 5 |
| **M7** SMTP advertises 25 MB, enforces nothing | **Confirmed** (EHLO advertises `SIZE`; no DATA cap) | FIX | 5 |
| **M8** `PAT_ALLOW_REMOTE=1` also opens `/api/ingest` | **Confirmed** → **FIXED (wave 1)** | A remote converter no longer implies an open API: the ingest check accepts loopback or a bearer token only | 1 ✅ |
| **M9** Local-converter check accepts any dotless host; redirects not checked | **Confirmed** → **FIXED (wave 1)** | Dotless hosts removed from the allowlist; both converter request paths refuse a 3xx (`CONVERTER_REDIRECT_REFUSED`) | 1 ✅ |
| **M10** `models.json` required at load; `.env` never loaded; `OPENROUTER_API_KEY` unused | **Confirmed** (no `dotenv`, no reference) | FIX — explicit provider config with a clear failure | 5 |
| **M11** CDN scripts without SRI | **Confirmed** (4 scripts, 0 `integrity`) | FIX — vendor the assets | 5 |
| **M12** Hard-coded API base; sample data shown unlabelled | **Confirmed with correction**: the **Ledger** module *does* label demo data; **Warehouse** silently falls back to the `ITEMS`/`BATCHES`/`MOVEMENTS` constants with a static subtitle | FIX | 5 |
| **M13** Start script prints `DATABASE_URL` | **Confirmed** — `scripts/start.sh:55` printed `$(pat_db_url)`, credentials included (our first grep missed it: the call site is indirect; the review's line reference was exact) | **FIXED (wave 1)** — `pat_db_label` prints host/database only | 1 ✅ |
| **M14** Master data in both stores, no shared transaction | **Confirmed** | REDESIGN — one owner per domain | 5 |
| **M15** `server.js` 3,671 lines mixing schema, posting, routes, tools | **Confirmed** | REDESIGN — follows from §6 | 5 |
| **N1** `computeDocumentHash` omits nested field content | **Confirmed — demonstrated** (evidence 10: different invoice lines, identical hash) | FIX | 5 |
| **N2** `checkFilingGate` only called from tests | **Confirmed** | FIX — wire it into the filing path | 5 |
| **N3** Intake follows symlinks | **Confirmed** (no `realpath`/`lstat`) | FIX | 5 |
| **N4** No tool writes `vendor_terms` | **Confirmed** (table exists, no tool) | FIX | 5 |
| **N5** `package.json` says ISC, no `LICENSE` file | **Confirmed** | OWNER — licensing is handled outside this milestone | — |
| **N6** Review RTF, personal paths, extension-less PNG in the repo | **Confirmed**: `static` is a **tracked 40×40 PNG** (not a directory) and is referenced nowhere; `First Architectural Reading gpt.rtf` is tracked; the personal notes and the API-key RTF are gitignored and untracked | FIX — untrack, add to `.gitignore` | 5 |

### 5.5 New findings raised during verification

| ID + finding | Verdict | Decision | Wave |
|---|---|---|---|
| **N7** Role cache poisoning — `authority.resolve()` memoises by lowercase name only, ignoring the title used, so a role minted by `title:"HIL"` is reused for that name later (evidence 9) | **Confirmed — demonstrated** | **FIXED (wave 1)** — only DB-resolved identities are cached, and unknown callers never are | 1 ✅ |
| **N8** Scope coverage is thin, not absent — only 5 of 56 tools declare a scope and 25 of 30 write tools declare none, so enforcement protects 5 tools, and K3 reaches even those | **Confirmed** | **FIXED (wave 1)** — all 30 write tools declare a scope (lists where several roles legitimately act); a write tool with no scope is denied (`SCOPE_UNDECLARED`) | 1 ✅ |
| **D1** `README.md` and `documents/SYSTEM.md` described the `/var` deny rule as effective and `static/` as an asset directory. Both corrected: the deny rule is bypassable (K2) and `static` is a stray PNG | **Confirmed — fixed** | FIX (done) | — |

## 6. Decision D-CORE-1: the accounting core — extract first, then Rust

### 6.1 What the verified findings actually say about the core

The 42 findings do not distribute evenly. Sorting them by **where the defect lives** changes
what "rewrite the core" should mean:

| Where the defect lives | Findings | Fixed by Rust? |
|---|---|---|
| Route/auth/transport (Express, static files, unauthenticated HTTP) | K1, K2, K3, K4, M8, M9, M13 | **No** |
| Identity, approvals, workflow authority | H1, H2, H3, H5, H6, M1, M4 | **No** |
| Documents / mail module | H4, M2, M3, M5, M6, M7, N1, N3 | **No** |
| **The posting core itself** (stock, currency, tax, variance, hash, idempotency, exact arithmetic) | **K6, H7, H8, H9, H10, H11, H12, H13, H14** | **Partly — see 6.2** |
| Installability and tests | K5, H15 | **No** |

Nine findings are genuinely core-accounting. Everything else would survive a language change
untouched — a Rust service behind the same unauthenticated proxy would leak `pat.db` exactly as
it does today.

### 6.2 What Rust buys, and what it does not

| Rust gives | Rust does not give |
|---|---|
| **Exact decimal arithmetic** by construction (`rust_decimal`), so H14's float tolerance cannot reappear | **Traceability of operator changes** — no language records *who* did *what*; that is authenticated identity + an append-only log + idempotency + a content hash. All four are design decisions, and all four are missing today (K3, H2, H8, H10) |
| **Type-level invariants**: a `Posting` cannot be constructed unbalanced; `Quantity` cannot be negative without a checked type; a posted event's entries are immutable by ownership | Concurrency safety *for the database* — PostgreSQL already serialises; Rust removes data races in the service, not double-postings |
| **Exhaustive handling** of movement kinds and leg templates (a new movement type will not silently fall into a default branch — today `costing_method` defaults silently) | Auditing, retention, mail, documents, UI — those stay where they are |
| **No `undefined`, no silent coercion**: the class of bug where a missing currency became USD (H7) becomes a compile error | Organisational certainty: a rewrite is a second system to maintain, and needs the same test discipline |
| **Deterministic replay**: a pure posting function makes "re-derive the ledger from events" testable | Speed of delivery: no date on this milestone, and the current defects are *not* performance defects |

**Correction of a premise worth stating plainly:** "Rust is more accurate because it traces
changes of operators in complex environments" is not how it works. Accuracy under concurrency
and *attribution* of changes are separate properties. Rust strengthens the first (no floats, no
shared mutable state, exhaustive types). The second requires: an authenticated actor on every
write, an event that records that actor and the session, an idempotency key that makes retries
harmless, a chain that covers the *content*, and a verifier that runs. Those are specified in
§6.4 and must be built whichever language hosts them.

### 6.3 The decision

**Do not start with a rewrite.** Verified reasons:

1. **The candidate surface is small.** The posting core is ~350 lines today
   (`postJournalEntry` 27, `handleStockMovement` 113, `receiptCostInfo` 19, `handleInvoice` 97,
   `handlePayment` 75, plus `withTransaction`). The remaining ~3,300 lines of `server.js` are
   routes, schema bootstrap and tool handlers that a rewrite would not touch.
2. **Rewriting without H15 re-creates the same defects.** There is currently no test that
   exercises posting against PostgreSQL. A rewrite would inherit an unverifiable contract.
3. **Half the core defects are invariants in the wrong layer.** Per-currency balance (H7),
   content hashing (H8), insert-into-posted (H9) and idempotency (H10) belong in PostgreSQL
   constraints first — they are cheap, immediate, and protect the data even while the new
   service is being written.
4. **The core must be extracted before it can be replaced.** Today posting is entangled with
   Express handlers (M15); a Rust service cannot be introduced until there is a seam.

**Decision:**
- **D-CORE-1a (now):** make PostgreSQL the enforcer of the invariants that must never break —
  per-currency balance, content-covering hash with a monotonic sequence, no INSERT into posted
  events, non-negative stock per item+location, `source_ref` uniqueness. These are migrations
  and triggers, and they are testable without any rewrite.
- **D-CORE-1b (wave 3):** extract the posting core behind a narrow API —
  `post(event) -> receipt`, `reverse(event_id) -> receipt`, `balance(account, currency, as_of)` —
  in its current language, with the invariant suite as the contract. This is the seam.
- **D-CORE-1c (wave 3, after 1b):** implement that API as a **separate Rust posting service**
  (single writer, exact decimal, typed invariants, content-hash chain, idempotency keys),
  and run the conformance suite against both implementations before the flag flips.
- **D-CORE-1d:** Rust is the *host* for the invariants, not the source of them. Traceability
  (§6.4) is specified independently and must be demonstrable in the Node implementation first —
  otherwise the rewrite would produce a fast, typed system that still cannot say who posted what.

**Alternative considered and rejected:** a typed Node/TypeScript core with `decimal.js`. It is
cheaper and would fix H14, but it keeps the runtime that allowed `undefined` currency to become
USD, and the "single writer" property would remain a convention rather than a structural
guarantee. Rejected as the *target*, retained as the *interim*: the extracted core in 1b may be
typed JavaScript if that ships the seam sooner.

### 6.4 The traceability contract (language-independent)

Required before any posting code is called "traceable":

| Requirement | Today | Target |
|---|---|---|
| Authenticated actor on every write | caller-supplied name (K3) | session-derived identity; unknown = rejected |
| Event records actor, session, intent, and the request id | `created_by` string | same, from the session, immutable |
| Idempotency key | none (H10) | mandatory on `post()`; replay returns the original receipt |
| Chain covers content | ids and timestamps only (H8) | previous hash + full entry set + actor + amounts, over a monotonic sequence |
| Chain verification runs | never | on write, on read, and in CI against a replayed ledger |
| Every mutation attempt is logged, including denials | tool denials traced; HTTP not | one audit stream for HTTP and tools |
| Replay: ledger re-derivable from events | not possible (posting logic is in handlers) | `replay(events) == ledger` asserted in tests |

### 6.5 Acceptance criteria for the core work

1. The invariant suite runs against PostgreSQL in CI and fails on each of K6, H7–H14 if
   reintroduced (mutation testing on the invariants, not just happy paths).
2. `replay(events)` reproduces every balance to the cent, for a corpus that includes: multi-currency
   invoices, reverse-charge purchases, a reversal, a price variance with and without a GRN, an
   adjustment overage and shrinkage, and a retried request.
3. The Rust service and the extracted JS core produce **identical** results for that corpus
   before any traffic is switched.
4. No posting path exists outside the service: the Express routes and the tool registry can only
   create proposals.
5. Documented reconciliation (physical count, invoice/bank match) if real data was ever processed.

## 7. Wave plan

| Wave | Content | Findings | Exit criterion |
|---|---|---|---|
| **0** | Verify | all 42 | **done** — this document |
| **1** | Access control | K1–K4, N7, N8, M8, M9, M13 | **✅ done (2026-12-02)** — loopback bind; session gate before every route; `public/` only; identity from the session; injection closed; no credentials printed; 23 tests in `tests/security-wave1.test.js` |
| **2** | Install + tests | K5, H15 | **✅ done (2026-12-02)** — `setup.sh` fails on SQL errors and asserts the result; `scripts/ci-postgres.sh` reproduces an empty-database install on a throwaway cluster; `tests/pg-posting-contract.test.js` encodes the wave-3 backlog (7 failing invariants, 2 guards) |
| **3** | Core invariants + extraction (+ Rust) | K6, H7–H14; D-CORE-1 | **3a ✅ done (2026-12-02)**: seven invariants are DDL, contract 9/9. **3b ✅ done (2026-12-02)**: `ledger/posting.js`, 11 handler tests against PostgreSQL. **3c open**: the Rust service, with criterion §6.5.3 (both implementations agree on a conformance corpus) unmet |
| **4** | One posting path | H1–H6, M1–M5 | **4a ✅ done (2026-12-02)**: tools propose, a second person approves, the approval executes once (H1); decider from the session (H2); per-transition master-data approval (H3); document approval preconditions (H5); production/period controls fail closed (H6). **4b ✅ done (2026-12-02)**: H4, M1–M5 — provenance says who overrode a field, routing uses the tool filter's vocabulary, approved actions reach the posting path as proposals, legal hold is a flag, mail is processed only when finished |
| **5** | Structure and truth | M6–M15, N1–N6 | **✅ done (2026-12-02)** — M6, M7, M10, M12, N1–N4, N6 fixed and tested; **M14 and M15 are recorded decisions** (§1.7) rather than patches, on the grounds above |

Waves 1–3 are the gate for real data. The review's recommendation to treat a previously
network-exposed instance as a data-leak event is adopted into wave 1's exit criteria.

## 8. Documentation debt

Verified against the code (all confirmed):

| Claim | Reality | Fix in |
|---|---|---|
| "The assistant cannot post" | `record_invoice`/`record_payment` post directly (H1) | wave 4 |
| "Authority comes from the organisation" | caller names the person (K3, N7) | wave 1 |
| "Balanced per currency" | summed across currencies (H7) | wave 3 |
| "No model arithmetic on money" | true in `documents/`, false in the posting core (H14) | wave 3 |
| "The hash chain detects change" | omits amounts and accounts; never verified (H8) | wave 3 |
| "Every tool call passes one gate" | true for chat/MCP; HTTP routes bypass it (K1) | wave 1 |
| "No tool approves an internal document" | true — but a document can be approved pre-processing (H5) and approved actions never execute (M3) | wave 4 |

Already honest and **not** part of this debt: unsigned signatures, remote model, heuristic
extraction, the two-store split, the 13 partial registry documents.

**Rule adopted:** a README claim about behaviour is only admissible if a test asserts it. Until
then it is marked as a goal.

## 9. What remediation must not break

Verified as genuine strengths: delete-proof, sealed document evidence; the document audit log
(strengthened with event detail, verifiable, trigger-protected — **stronger than the ledger
hash**, and a template for the core); deterministic intake validation; integer minor units in
validation and cost calculation; transactional postings with FIFO batch locking; parameterised
SQL apart from K4; numbered SQLite migrations with one transaction each; no credentials in git
history.

## 10. Out of scope

Dependency CVEs, backup/restore, load behaviour, external-service operations. The review did not
examine them and this milestone does not claim to.

## 11. Open owner decisions

1. **Wave 1 sequencing** — freeze feature work until access control lands, or run them in
   parallel on a branch?
2. **The Rust target** — accept D-CORE-1c (separate service), or decide now that the interim
   typed JS core (1b) is permanent and drop Rust?
3. **N5 licensing** — `package.json` says ISC, no `LICENSE` exists; this milestone does not
   touch it.
4. **N6 repository hygiene** — one tracked RTF review and one stray PNG; untrack or keep?
5. **Reconciliation** — was this instance ever reachable beyond loopback? That decides whether
   wave 1's exit includes treating `pat.db` contents as exposed.

## 11.1 What wave 1 changed (files)

| File | Change |
|---|---|
| `migrations/018_sessions.sql` | `persons.credential_hash`, `sessions`, `auth_events` |
| `kernel/session.js` | scrypt PIN, HMAC session tokens, login lockout, revocation, audit |
| `kernel/auth.js` | `/api` gate: token, same-site `Origin`, JSON-only bodies, identity mismatch |
| `kernel/authority.js` | title fallback removed, unknown = not identified, cache fix, array scopes, `SCOPE_UNDECLARED` |
| `kernel/execute.js` | `validateArgs` enforces types, enums and ranges |
| `kernel/registry.js` | every write tool scoped; money arguments declared as decimal strings |
| `server.js` | gate before the first route; session routes; identity from `req.actor`; model pinned; reset role-gated + FK-safe; `create_followup` bound |
| `documents/routes.js` | `PAT_ALLOW_REMOTE` no longer opens the API |
| `documents/docling.js` | dotless hosts refused; redirects refused on both call paths |
| `public/` (moved) | `index.html`, `main-platform.jsx`, `ledger-dashboard.jsx` + login gate; token on every request; same-origin API base |
| `pat-cli.js`, `pat-vendor-cli.js` | sign in at start-up, bearer token on every call |
| `scripts/set-credential.js` | new: set / revoke a PIN, list credentials |
| `scripts/start.sh`, `scripts/pat-manifest.sh` | dev PIN provisioning; `pat_db_label` (no credentials printed) |
| `tests/security-wave1.test.js` | 23 tests, one per property above |

### Wave 2 files

| File | Change |
|---|---|
| `schema.sql` | `CREATE EXTENSION pgcrypto`; `ledger.accounts.is_contra`; contra-aware normal-balance trigger; `core.items` supplier FK moved after `core.parties` |
| `seed.sql` | missing comma fixed; `7200` typed `revenue`; the three contra accounts inserted with `is_contra` (the trigger checks per row, so an UPDATE would be too late) |
| `setup.sh` | `-v ON_ERROR_STOP=1`, fatal SQL errors, no `grep` swallowing, post-install assertions, session hint instead of an unauthenticated `curl` |
| `scripts/ci-postgres.sh` | new: throwaway cluster + empty-database install gate + DDL invariant checks |
| `tests/pg-posting-contract.test.js` | new: 9 database-level contracts, gated by `PAT_TEST_PG` |
| `package.json` | `ci:postgres`, `test:postgres` scripts |

### Wave 3a files

| File | Change |
|---|---|
| `schema.sql` | per-currency balance + "posted must have entries"; `ledger.chain`; content hash; `append_chain` under an advisory lock; `verify_chain`; closed-event guard; idempotency index; `apply_batch_consumption`; `core.batches.warehouse_id` |
| `migrations/upgrades/001_wave3_invariants.sql` | upgrade-only path for existing databases, with a backfill of the chain |
| `server.js` | FIFO branch no longer decrements stock (the trigger owns it); `GET /api/ledger/verify-chain` |
| `scripts/ci-postgres.sh` | asserts the chain and the cross-currency refusal; fixtures post event + lines atomically |
| `tests/pg-posting-contract.test.js` | fixtures corrected (a line cannot be both debit and credit; `created_by` is required; an event cannot commit alone) |

### Wave 3b files

| File | Change |
|---|---|
| `ledger/posting.js` | new (705 lines): `apply`, `postEvent`, `reverse`, `balance`, `trialBalance` + the movement/invoice/payment/reversal handlers, moved byte-for-byte from `server.js` |
| `server.js` | 3,815 → 3,311 lines; `withTransaction` and the posting handlers removed; `/api/operations` and the three ledger tools call `posting.apply()` |
| `tests/pg-posting-core.test.js` | new: 11 handler-level tests against PostgreSQL + 4 `todo` entries for known gaps |
| `scripts/ci-postgres.sh` | `--contract` now runs both Postgres suites; an invariant regression fails the gate, a core failure is reported |

### Wave 4a files

| File | Change |
|---|---|
| `migrations/019_ledger_proposals.sql` | `ledger_proposals` (proposed → approved → posted/failed, with the approver and the produced event ids) |
| `ledger/proposals.js` | new: `propose` / `approve` / `reject` / `list`, self-approval refused, execution keyed to the proposal id |
| `server.js` | the three ledger tools propose; `/api/pat/proposals` routes; `requireScope` uses the kernel authority; decisions take the session identity; `confirm_object` per-transition checks; party resolution degrades |
| `ledger/posting.js` | a refused connection is named (`ledger database unreachable (ECONNREFUSED)`) instead of an empty error |
| `documents/pipeline.js` | approval requires converted + extracted + validated, with blocking reviews reported first |
| `mail/intake.js` | empty authority denies; self-validation refused |
| `kernel/registry.js` | `confirm_object` admits both roles (each transition still role-checked) |
| `tests/wave4-proposals.test.js` | new: 11 tests on the proposal gate |

### Wave 4b files

| File | Change |
|---|---|
| `documents/assemble.js` | `overrideSource` (`model` default / `reviewer`), provenance `override(model)`, threaded through `assembleBatch` |
| `documents/tools.js` | model-supplied payload fields reported as `MODEL_SUPPLIED_VALUES` instead of masquerading as reviewer corrections |
| `memory/router.js` | intents are `INTENT_TOOLS` keys; the envelope carries `raw` |
| `documents/pipeline.js` | an approved action's Xdoc legs become a ledger proposal (`proposeFromAction`) |
| `documents/routes.js` | the action decision takes its actor from the session |
| `documents/retention.js` + `migrations/021_legal_hold.sql` | `legal_hold` flag; `assign()` cannot release a hold |
| `mail/intake.js` | `processed` set at the end of each path, not before the work |
| `tests/wave4b-fixes.test.js` | new: 7 tests, one per finding |

**Operator account.** An `admin` person (role `admin`) was created on demand with
`scripts/set-credential.js --create --role admin`. The role has **no implicit scope**;
its reach comes from `KERNEL_SCOPE_GRANTS`, printed at boot. This keeps the "no
wildcard role" property that K3/N8 were about — the elevation is a named, logged,
removable grant rather than a code path. Segregation verified: accounting is still
refused HIL tools and HIL is still refused `record_invoice`.

### Wave 6 — the Rust platform, phase 1

This wave does not close a numbered finding. It answers the *architecture* question that
D-CORE-1 raised and left open: whether the accounting core becomes a Rust island or the first
component of a Rust platform. The owner's instruction was a platform-wide migration; the plan
is in `documents/ARCHITECTURE_RUST_PLATFORM.md`.

| File | Change |
|---|---|
| `Cargo.toml`, `Cargo.lock` | workspace (resolver 2), five crates, shared dependency table |
| `crates/patia-accounting/` | `ledger-rs` moved in; `money.rs` reduced to a shim over `patia-domain`, so one money implementation serves both |
| `crates/patia-domain/` | `Money`, `CurrencyCode` (declared precision, unknown refused), `TaxRate`, `RoundingRule`, `AccountingPeriod`, seven typed ids — 23 tests |
| `crates/patia-persistence/` | connection, transaction helper, `IdempotencyKey` — 3 tests |
| `crates/patia-audit/` | order-independent canonical JSON, SHA-256 hash-chained event — 4 tests |
| `crates/patia-runtime/` | typed validated `PlatformConfig` + immutable snapshots, `ExecutionContext`, `PermissionSet`, atomic `load`/`activate`, audit-chain verifier — 15 unit + 7 PostgreSQL tests |
| `migrations/pg/002_platform.sql` | `platform` schema: tenant/organisation/membership, versioned config, org settings, feature flags, module registry, policies, append-only audit, event outbox, RLS |
| `scripts/pg-runtime-check.sh` | throwaway cluster → schema + platform + runtime tests, one command |
| `scripts/conformance.js`, `package.json` | paths follow the move; `ledger:build`/`ledger:test` now workspace-wide; `runtime:test` added |

**Three defects this wave found in its own code**, each kept as a test:

1. **Self-deadlock.** `PlatformRuntime::load` held the database write lock and then called
   `activate`, which took it again. Rust's `RwLock` is not reentrant, so the integration tests
   **hung** instead of failing. Fixed by funnelling every access through a `with_db` closure
   whose scope is one statement, and by never nesting locks. The general rule is recorded in
   the module docs.
2. **Rounding was asymmetric.** `round(-15, 10, HalfUp)` returned −1 because of a stray
   `.max(...)` that bound to the else branch; money must round away from zero on both sides.
3. **A test premise was wrong, not the schema.** A runtime test tried to activate a second
   configuration while the first was still `active`; the partial unique index refused it. The
   schema was right and the test now models a real transition (supersede, then activate).

**What this wave does not claim.** No traffic reaches the Rust core (`D-CORE-1d` unstarted: no
health check, flag or rollback). `PlatformRuntime` is not wired into `server.js`. RLS policies
are created but untested. The audit chain detects silent edits; it is not a signature.

**Verification.** `cargo test` 49 passed; `node scripts/conformance.js` CONFORMANCE PASSED
(8/8 cases, identical trial balances, both chains verify 5 events); `./scripts/pg-runtime-check.sh`
7/7 integration tests; `npm test` 490 tests, 465 pass, 0 fail, 22 skipped — unchanged.

### Wave 6b — stock movements ported, and three defects the gate found

Phase 2 of the migration: `patia-accounting::stock` implements receipt, issue, adjustment and
transfer with per-batch consumption under `FOR UPDATE`, FIFO lots and weighted average. The
conformance corpus grew from 8 to 20 cases and now compares **stock state**, not just the trial
balance: movement quantities, consumption rows, batch remainders and unit costs.

Writing that corpus found three defects, **all in the JavaScript core**, none in the port:

| # | Defect | Effect | Resolution |
|---|---|---|---|
| N9 | Stock costing ran on binary floats (`Number(b.unit_cost)`, `op.quantity * avgCost`) | A receipt of 10 @ 12.3456 posted **123.456** — a sub-cent debit the ledger accepted, because `debit_amount` is `NUMERIC` and nothing required minor units. Plausible, balanced, wrong. | `ledger/amount.js`: BigInt scaled integers, one rounding rule; the Rust core already had it. `tests/amount.test.js` (8 tests) pins the arithmetic against hand-computed and Python-verified values. |
| N10 | A `transfer` whose source and destination were the same warehouse was accepted | Dr 1200 / Cr 1200 — a balanced pair claiming an inventory event that moved nothing | Refused in both cores |
| N11 | The seed had **no `transfer` account mapping** | M11 declares a transfer recipe, and no core could post one: every transfer failed on "no approved mapping" | Fixture added; recorded here because the recipe existed without a mapping for two milestones |

Two more things came out of the same work:

* **The balance check in `postJournalEntry` was inert.** `s + (e.debit || 0)` concatenated
  strings (so a decimal-string amount made the sum NaN, and `NaN > 0.005` is false) and its
  0.005 tolerance was a whole half-cent of slack for money. It now sums exact minor units and
  requires equality.
* **Rust parameter typing.** The `postgres` crate will not implicitly cast a `String` for a
  `uuid`, `numeric`, `timestamptz` or enum parameter, and PostgreSQL infers a parameter's type
  from the column it is compared to — so `WHERE movement_type = $1` tied `$1` to the enum even
  though another placeholder in the statement was cast. The rule (`$1::text::uuid`,
  `CAST($1 AS text)::core.movement_type`) is recorded in `stock.rs` so the next port does not
  rediscover it.

**D-CORE-1c is now complete for the movement family.**

### Wave 6c — D-CORE-1d: the switch exists, and it refuses to guess

Phase 3 of the migration. Traffic can now be routed to the Rust core, and — the part that
matters — routed back.

| File | Change |
|---|---|
| `crates/patia-api/` | HTTP surface: `GET /health` (unauthenticated, reports database + chain, never data), `POST /api/ledger/apply`, `GET /api/ledger/trial-balance`, `GET /api/ledger/verify-chain`. Hand-written HTTP/1.1 reader with header/body limits, no chunked encoding, loopback bind unless `PAT_ALLOW_REMOTE=1`. Pool holds a free list, not a lock around the work. |
| `ledger/core.js` | the only place a core is chosen: `js` (default) / `shadow` / `rust` |
| `server.js`, `ledger/proposals.js` | the three `posting.apply` call sites route through `ledger/core.js` |
| `scripts/conformance.js --via-service` | the gate drives the service over HTTP, not just the CLI |
| `scripts/ledger-service.sh` | `gen-token`, `start`, `status`, `stop`, `gate` |
| `tests/ledger-core.test.js` | 12 tests: mode parsing, no fallback, one attempt, non-JSON reply, shadow behaviour, reversal warning |

**The rule the code enforces: a posting is never retried across cores.** There is no
"try rust, fall back to js" mode, because a posting whose answer was lost on the wire would be
posted twice. A transport failure surfaces as
`ledger core unreachable at … (…) — nothing was retried`, so a log answers whether the books
were touched.

**Shadow mode is the release step before the switch**: the JS core posts, the service also
executes the same operation, and a divergence in result shape is logged. Nothing is acted on —
the point is to find production-shaped disagreements that the corpus does not contain.

**Rollback is one line.** `PAT_LEDGER_CORE=js` plus a backend restart: no migration, no data
change, because both cores write the same tables under the same DB-enforced invariants. The
invariants were never moved into either implementation, which is what made the switch safe to
attempt at all.

**Verification.** `cargo test` 84 passed (incl. 16 HTTP-parser/server tests and 3 socket
integration tests against real PostgreSQL); `node scripts/conformance.js` PASSED;
`node scripts/conformance.js --via-service` PASSED (13/13 cases, identical trial balance, stock
and chain, service health clean); `ci-postgres.sh --contract` 9/9 + 17 posting-core + 12 routing;
`npm test` 512 tests, 484 pass, 0 fail, 25 skipped.

**Not done, and recorded as such:** reversals still run in the JS core in `rust` mode (the
service does not expose `reverse()` one-for-one), and there is no supervisor — the service runs
under `nohup`, where a real deployment wants restart-on-failure and log rotation.

## 12. Definition of done

All 42 findings carry a verdict **and** a resolution (fixed with commit, redesigned with a
decision record, or accepted with a rationale); waves 1–3 closed with §6.5 acceptance criteria
met; the documentation-debt table resolved; and — if real data was ever posted — a documented
reconciliation.
