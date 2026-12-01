# Debug_1 — external code-review remediation register

> **Status: OPEN — nothing has been fixed.** This document is a record, not a work log.
> No code, schema, migration, test or configuration was changed when it was created.

| | |
|---|---|
| **Milestone** | Debug_1 (first remediation milestone after M11) |
| **Opened** | 2026-12-01 |
| **Reviewed commit** | `2cbf22c409422af186110dda171e085efdcf3700` (39 commits) |
| **Source** | External consultancy code review, Maxwel Consulting, 2026-12-01, written in German (`2026 12 01 - Code-Review Pat_IA.md`) |
| **Review method** | Static reading of the source, plus two independent cross-checks (GPT‑6 Astra via `codex exec`, Gemini 4 Neon via `pi`), then re-checking of adopted findings against the code. **No repository code was executed.** |
| **Our verification** | **None yet.** Every item below is an unverified claim (§2, wave 0) |
| **Scope of this file** | Findings register, triage scheme, wave plan, acceptance criteria, documentation debt |

---

## 1. How to read this register

The review is itself an AI-generated document that states its own fallibility, and it
retracted or downgraded several of its own findings after cross-checking (§8). Copying its
claims into this repository as facts would import exactly the kind of unverified assertion the
project's own rules forbid for documents. So:

- Every row is a **claim** with a `Verification` column, all currently `unverified`.
- Nothing here is a confirmed defect until a read-only check reproduces it (wave 0).
- Severity is **as the review assigned it**, not as we would rank it after verification.
- Locations (`file:line`) are as reported and may be stale after the M11 edits — they are
  navigation hints, not evidence.

A claim can leave this register in exactly three ways: **confirmed and fixed** (with the fix
commit referenced), **confirmed and deferred** (with the reason), or **rejected** (with the
counter-evidence). Silent removal is not an option.

## 2. Why this milestone exists before any feature work

The review makes one recommendation that outranks the rest and is adopted here as a gate:

> The system should not process real company data, and should not be reachable over a
> network, in its current state.

Whether or not every finding survives verification, the categories it points at — no
authentication on the write routes, the SQLite database served over HTTP, caller-supplied
identity, and a posting core with no tests — are the ones a customer evaluation would ask
about first. Debug_1 therefore runs **before** any further feature milestone, including the
local-AI direction.

## 3. Verification status of the review itself

| Aspect | Status |
|---|---|
| Reviewed commit matches this repository | **Confirmed** — `2cbf22c` is HEAD, 39 commits |
| Findings reproduced by us | **None yet** — wave 0 |
| Review's own retractions applied here | Yes (§8) |
| Review's unverified areas (dependencies/CVEs, backups, load, external services) | Out of scope for Debug_1 |
| Review's own caveat on the test count (414/415) | It neither confirmed nor refuted it; ours is the recorded suite result |

## 4. Severity waves

| Wave | Theme | Gate to close the wave |
|---|---|---|
| **0** | Verify | Every claim is classified confirmed / rejected / unreproducible, with the check recorded |
| **1** | Access control | Server binds loopback by default; only a `public/` root is served; authenticated session required for every state-changing route; identity cannot be supplied by the caller; K4 injection closed |
| **2** | Installability + test foundation | `setup.sh` succeeds on an empty database in CI; posting-core tests run against PostgreSQL in CI (posting, stock issue, reversal, denied access) |
| **3** | Posting and inventory correctness | Stock decreases on issue under every costing method; per-currency balance enforced; reversal restores currency; tax split posted; exact minor-unit arithmetic; hash chain covers the entry content and is verified |
| **4** | One posting path | Model and HTTP routes can only create proposals; a signed-in human approves the exact displayed values; a single service posts exactly once |
| **5** | Structure and truth | `server.js` decomposed; one leading store per data domain; UI builds locally; every README claim is backed by a test |

Waves 1–3 are the release gate for real data. Waves 4–5 may run in parallel with feature work.

---

## 5. Critical findings (as reported)

| ID | Claim | Location (as reported) | Verification | Wave |
|---|---|---|---|---|
| **K1** | No authentication on the 59 app routes; `app.listen(PORT)` binds all interfaces; `PAT_API_TOKEN` covers only `/api/ingest`. `POST /api/operations` writes invoices/payments/reversals to the ledger; `POST /api/reset` drops eight tables and runs a shell script with no origin or content-type check; `POST /api/pat/chat` accepts a caller-supplied model name | `server.js:3611`, `:1378`, `:3055`, `:3161` | unverified | 1 |
| **K2** | `express.static('.')` serves the working directory, including `pat.db` (conversations, mail with attachments, approvals, document data). The `/var` `/storage` deny rule checks the still-encoded path, so `/%76ar/…` bypasses it; on case-insensitive filesystems `/Var/…` does too | `server.js:3608`, `:3603` | unverified | 1 |
| **K3** | Role is looked up server-side but from the **caller-supplied name**; naming a seeded person yields that person's role, and an unknown name with the title "Accountant" resolves to accounting; unknown names count as identified and may use the 25 of 30 write tools that need no specific role | `server.js:2930`, `kernel/authority.js:82` | unverified | 1 |
| **K4** | `create_followup` interpolates `due_in_days` into `interval '${args.due_in_days} days'`; `validateArgs` only checks required-field presence; reachable unauthenticated via `/api/mcp`. Single-statement protocol limits the blast radius; the sibling `createFollowup` uses `Number()` and is not vulnerable | `server.js:2194`, `kernel/execute.js`, `server.js:923` | unverified | 1 |
| **K5** | A fresh install fails: `core.items` references `core.parties` before it is created; the hash trigger calls `digest()` without `pgcrypto` being installed; `seed.sql` is missing a comma and uses an undefined account type `other`; accounts 1590/1130/1690 are `asset` with `credit` normal balance, which the trigger rejects. `setup.sh` hides all of it (`psql` without `ON_ERROR_STOP`, output filtered through `grep -v`, `pipefail`) | `schema.sql:189`, `:293`, `:129`, `:32`; `seed.sql:56`, `:45` | unverified | 2 |
| **K6** | Under `weighted_average` (the DB default and the default for model-created items) an issue posts cost and logs consumption but never decrements `quantity_remaining`, and there is no stock-sufficiency check; both exist only in the FIFO branch. Result: stock never falls, while the inventory account does | `server.js:983–1007`, `:1022–1028`, `:2068`, `schema.sql:185` | unverified | 3 |

## 6. High findings (as reported)

### Approvals and the assistant

| ID | Claim | Location | Verification | Wave |
|---|---|---|---|---|
| **H1** | `record_invoice` / `record_payment` write `status = 'posted'` directly, requiring only the accounting role and no approval — contradicting the README's "the assistant cannot post". Document excerpts enter the system prompt, so injection defence is prompt-only | `server.js:2560+`, `:3239` | unverified | 4 |
| **H2** | The approvals register does not evidence who decided: `decide` records the authority holder as decider regardless of caller; `/api/pat/decisions/record` takes the name from the request; `delegate` is open to any caller; the approval hash chain is never verified and has no anti-mutation triggers | `server.js:2431`, `:811` | unverified | 4 |
| **H3** | The two-stage master-data approval can be skipped: `confirm_object` requires the `hil` role but accepts the status `accounting_approved`, so HIL can perform the accounting approval, and no check exists that a HIL approval preceded it | `kernel/registry.js:540`, `server.js:2852` | unverified | 4 |
| **H4** | Derived amounts are overridable: the tool description says the model cannot set amounts or counterparties, but every `payload` field is merged as an override and then recorded in the provenance as a *reviewer* correction | `documents/tools.js:768–774`, `documents/assemble.js:568` | unverified | 4 |
| **H5** | A document can be approved before processing: `approveDocument` rejects only failed documents and those with open blocking reviews, and a fresh upload has none — so it becomes `validated` immediately and is never processed. Approver names come from the request | `documents/pipeline.js:533` | unverified | 4 |
| **H6** | Production and period controls are bypassable: with no `work_center_authority` rows any known person may report and any supplied name may validate; self-validation is not blocked (contrary to `SYSTEM.md`); `record_production_report` bypasses the mail validation path entirely; `close_period` is open to any role with caller-supplied checklist, hash and approver | `mail/intake.js:126`, `:207`; `SYSTEM.md:789` | unverified | 4 |

### Accounting and inventory

| ID | Claim | Location | Verification | Wave |
|---|---|---|---|---|
| **H7** | Currencies are mixed or lost: the balance trigger is not per currency, so 100 USD debit against 100 EUR credit balances; invoice/payment postings pass no currency and default to USD; reversal does not read the original currency, leaving the EUR balance and adding a spurious USD entry | `schema.sql:86`, `server.js:1335` | unverified | 3 |
| **H8** | The hash chain does not cover content: it hashes only predecessor, event id, type and timestamp — no amounts, accounts or entries. The predecessor is selected by `created_at` without a lock (forking), and two events created in one transaction share a timestamp, leaving the link ambiguous. No ledger chain verification exists; `/api/ingest/audit/verify` covers only the document audit log | `schema.sql:129` | unverified | 3 |
| **H9** | Posted events are extensible: triggers block update and delete of entries but not insertion of additional balanced lines into a posted event, and the event hash is unchanged by it. No HTTP route for this was found | `schema.sql:113` | unverified | 3 |
| **H10** | No idempotency: no idempotency keys, `source_ref` is not unique, a client retrying after a timeout can double-post, and the same posting can be reversed more than once | — | unverified | 3 |
| **H11** | Invoice posting does no tax split: a sales invoice of 119 including 19 tax is booked entirely to revenue, and purchase invoices omit input tax; the path does not use the Xdoc tax templates | `server.js:1133–1185` | unverified | 3 |
| **H12** | Price variance is mishandled: without a linked goods receipt the code compares against an expected value of 0, so the whole amount becomes a variance posted to 1200 raw materials — a service invoice increases inventory value. Reversal reverses only the main entry, leaving the variance | `server.js:1104`, `:1152` | unverified | 3 |
| **H13** | Locations are ignored on issue: `core.batches` stores no location, so an issue against warehouse A can consume B; a FIFO transfer reduces stock without creating it at the destination | — | unverified | 3 |
| **H14** | The posting core uses floating point (`Number`) with a 0.005 tolerance, despite the README saying otherwise; the database rounds per row to two decimals and rejects the entry if debits and credits then disagree — so equal errors on both sides pass unnoticed. The documents module uses integer minor units | `server.js:896` | unverified | 3 |

### Tests

| ID | Claim | Verification | Wave |
|---|---|---|---|
| **H15** | No test starts `server.js` or exercises the posting logic against PostgreSQL; the 27 files use in-memory SQLite, a fake converter and source-text greps, and there is no CI. Defects like K5 and K6 therefore cannot be caught | unverified | 2 |

## 7. Medium and low findings (as reported)

| ID | Claim | Location | Verification | Wave |
|---|---|---|---|---|
| M1 | Intent detection and tool-set names disagree — only `document` and `purchase_request` match, everything else falls back to `general`, so approval tools are not offered in chat | `memory/router.js`, `kernel/registry.js:673` | unverified | 4 |
| M2 | The router does not pass `raw` on, so without a detected item or party the automatic document search finds nothing | `memory/retriever.js:41` | unverified | 4 |
| M3 | Approved document actions are not executed — approval only changes a status | `documents/pipeline.js:588` | unverified | 4 |
| M4 | Re-processing a document overwrites a legal hold (nothing is deleted automatically today) | `documents/retention.js:82` | unverified | 5 |
| M5 | A mail message is marked processed before processing finishes, so after a failed attachment the rest of the message is skipped | `mail/intake.js:104` | unverified | 4 |
| M6 | Local processes can forge a sender, and IMAP uses a fixed `pat`/`pat`; both services are loopback-only | `mail/server.js:96`, `mail/index.js:14` | unverified | 5 |
| M7 | SMTP advertises a 25 MB limit but does not enforce it; a very large message can exhaust memory | `mail/server.js:155` | unverified | 5 |
| M8 | `PAT_ALLOW_REMOTE=1` permits a remote converter and, without a token, also opens `/api/ingest` to other machines | `documents/routes.js:51` | unverified | 1 |
| M9 | The local-converter check accepts any hostname without a dot and does not follow redirects | `documents/docling.js:25` | unverified | 1 |
| M10 | Without `~/.pi/agent/models.json` containing the `maxwel` provider the server does not start; `OPENROUTER_API_KEY` from `.env.example` is unused and `.env` is not loaded on a normal start | `pat-ai.js:11` | unverified | 5 |
| M11 | React, Babel and Tailwind load from third-party CDNs without SRI; the UI is unusable offline | `index.html:9–25` | unverified | 5 |
| M12 | The API base is hard-coded to `localhost:4000`, and the warehouse view shows unlabelled sample data on load failure | `main-platform.jsx:12` | unverified | 5 |
| M13 | The start script echoes `DATABASE_URL`, possibly including a password | `scripts/start.sh:55` | unverified | 1 |
| M14 | Warehouse, tasks and master data exist in both SQLite and PostgreSQL without a single owner or shared transaction | `server.js:2852`, `migrations/015_warehouses.sql` | unverified | 5 |
| M15 | `server.js` (3,671 lines) mixes schema creation, posting logic, routes and tools; SQLite tables are created partly there and partly in migrations | `server.js` | unverified | 5 |
| N1 | `computeDocumentHash` omits the content of nested fields such as invoice lines; the function is not called outside tests | `documents/xdocs.js:1851` | unverified | 5 |
| N2 | `checkFilingGate` is meant to secure tax filings but is only called from tests | `documents/xdocs.js:1831` | unverified | 5 |
| N3 | File intake follows symbolic links (requires write access to the intake directory) | `documents/pipeline.js:232` | unverified | 5 |
| N4 | The prompt instructs Pat to store delivery terms in `vendor_terms`, but no tool exists to do so | `pat-ai.js:154` | unverified | 5 |
| N5 | `package.json` declares ISC while the README says there is no licence, and no licence file exists | `package.json:22` | unverified | 5 |
| N6 | The repository root carries an earlier AI review as RTF, personal paths in `.pi/agents`, and a PNG named `static` without an extension | repository root, `.pi/agents/` | unverified | 5 |

## 8. Findings the review itself withdrew or qualified

Recorded so they are not re-imported as defects:

| From | Original claim | Resolution in the review |
|---|---|---|
| Neon | `setup.sh` does not install `better-sqlite3` | **Withdrawn** — it is in `package.json` and installed by `npm install` |
| Astra | No SQL injection found in the main paths | Kept as an explicit non-guarantee, not as a clean bill |
| Neon | Arbitrary SQL via the `create_followup` injection | **Qualified** — single statement only; the finding stands |
| Neon | Symlink following is high severity | **Downgraded** to low (needs write access to the intake folder) |
| Neon | Credentials may be committed | **Not substantiated** — history pattern search found none; a dedicated scanner is still recommended |
| Neon | Line numbers in `schema.sql` / `seed.sql` | **Partly wrong**; this register keeps them only as hints |

## 9. Documentation debt (README/SYSTEM claims contradicted by the code)

Tracked as a separate workstream because it is cheap to fix and expensive to leave: a
document that overstates maturity is the failure this project's rules exist to prevent.

| Document claim | Reported reality | Verification | Wave |
|---|---|---|---|
| "The assistant cannot post" | Invoice and payment tools post directly (H1) | unverified | 4 |
| "Authority comes from the organisation" | The caller names the person whose role is used (K3) | unverified | 1 |
| "Balanced per currency" | All currencies are summed (H7) | unverified | 3 |
| "No model arithmetic on money" | True for the documents module, not for the posting core (H14) | unverified | 3 |
| "The hash chain detects change" | Ledger hash omits amounts and accounts, and is never verified (H8) | unverified | 3 |
| "Every tool call passes one gate" | Chat/MCP do; the same postings are reachable via HTTP routes without it (K1) | unverified | 1 |
| "No tool approves an internal document" | Consistent — but a *document* can be approved pre-processing (H5) and actions are not executed (M3) | unverified | 4 |

Already honest in the current documentation and **not** part of this debt: unsigned
signatures, remote model, heuristic extraction, the two-store schema split.

## 10. What the review credits, and what remediation must not break

- Immutable document evidence: delete-proof rows, sealed columns, no overwrite on store.
- The document audit log is stronger than the ledger hash chain: it covers event detail, is
  verifiable and trigger-protected.
- Intake validation (size, filename, extension, magic bytes, `unscanned` marking).
- Integer minor-unit arithmetic in validation and cost calculation.
- Transactional postings, FIFO batch locking, corrections as counter-entries.
- Parameterised SQL in most queries (K4 is the one substantiated exception).
- Numbered SQLite migrations, one transaction each.
- No credentials found in git history by pattern search.

## 11. Out of scope for Debug_1

Dependency CVEs, backup and restore, load behaviour, and the operation of external services —
the review did not examine these, and this milestone does not claim to cover them. A future
milestone must, before any production claim.

## 12. Definition of done

Debug_1 closes when:

1. every claim in §5–§7 is classified (confirmed / rejected / unreproducible) with the check
   recorded, and no row remains `unverified`;
2. waves 1–3 are complete, with the posting-core test suite running against PostgreSQL in CI;
3. the documentation-debt table in §9 is resolved, and any remaining limitation is stated in
   the README rather than implied away;
4. if real data was ever processed before the fixes, a reconciliation is documented:
   stock by physical count, postings against invoices and bank statements, with foreign
   currency, tax, reversal and duplicate postings checked specifically.

## 13. Register maintenance

- One commit per fixed finding or coherent group, the ID in the message (`Debug_1: K6 …`).
- The row's `Verification` becomes `confirmed (commit)` or `rejected (evidence)`; rows are
  never deleted.
- New findings discovered while fixing are added here before they are fixed, so the register
  stays the single list.
