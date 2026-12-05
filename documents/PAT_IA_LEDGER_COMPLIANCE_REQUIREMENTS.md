# Pat_IA — ledger compliance requirements matrix

**Owner:** `cons_acc` · **v1.0 · 2026-12-04** · Derived from the four research documents; **nothing
implemented, no schema touched.**

Legend: **M** = mandatory (legal), **A** = audit-driven (what an auditor will require to be able to
test), **R** = recommended engineering control (**not** a standard), **✗** = explicitly not required.

Current-state references were read from the repository at this commit; each is cited with file and
line.

---

## 1. Verified current state

| Property | Status | Evidence |
|---|---|---|
No UPDATE/DELETE on `ledger.entries` | **enforced** | `ledger.block_mutation()` + `trg_block_entries_mutation` (`schema.sql:261`, trigger `:267–269`) |
No UPDATE/DELETE on **posted** events | **enforced** (drafts remain mutable) | `trg_block_events_mutation … WHEN (OLD.status = 'posted')` (`schema.sql:271–274`) |
No line may be added to a closed event | **enforced** | `trg_block_closed_event_entries` (`schema.sql:402`) |
Per-currency balance | **enforced** | `ledger.check_event_balance()` (`schema.sql:209`), deferred trigger |
Hash chain over event **content** | **enforced when `ledger.chain` exists** | `ledger.compute_event_hash` (`schema.sql:303`), `ledger.append_chain` under `pg_advisory_xact_lock` (`schema.sql:333`) |
Chain **table itself** protected from UPDATE/DELETE | **NO trigger** | no `block_mutation` on `ledger.chain` (table at `schema.sql:290`) |
Verifier | **exists** | `ledger.verify_chain()` (`migrations/upgrades/001_wave3_invariants.sql:143`), `GET /api/ledger/verify-chain` |
Mutation endpoint | **none** (good) | only `POST /api/ledger/apply`, `GET trial-balance`, `GET verify-chain` (`crates/patia-api/src/server.rs:224–235`); `PUT` returns 405 |
Reversal | **implemented** | `posting::reversal` (`crates/patia-accounting/src/posting.rs:425`), `reverse()` in `ledger/posting.js` |
Reversal **linkage** | **indirect, no FK** | resolves `linked_operation_id` → `core.documents` → `payload->>'ledger_event_id'` (`posting.rs:426–439`) |
Reversal **reason** | **optional** | `Operation.reason: Option<String>` (`crates/patia-accounting/src/model.rs:83`) |
Creator identity | **recorded** | `ledger.events.created_by NOT NULL` (`schema.sql:84`); may be `'pat-ai-agent'` |
Approver identity in the ledger | **absent** | no `approved_by`/`posted_by` on `ledger.events`; approvals live in `ledger_proposals` (`migrations/019`, SQLite) |
Accounting period on the event | **absent** | no `period`/`fiscal_year` column (`schema.sql:77–89`) |
Period lock location | **different database** | `migrations/010` (SQLite) vs PostgreSQL ledger — documented in `LEDGER_IMMUTABILITY_AND_RECOVERY.md` |
Idempotency | **enforced** | `uq_events_source_ref_type` (`schema.sql:95`); request fingerprint check (`posting.rs:231`) |
Audit log | **separate store** | `patia-audit::AuditRecord` (actor, authority, correlation, chained payload) |
Live chain | **absent** (documented) | `LEDGER_IMMUTABILITY_AND_RECOVERY.md` §"Missing database-level enforcement" |

---

## 2. Compliance matrix — the ten proposed behaviours

| # | Proposed behaviour | Verdict | Basis | Required control | Gap |
|---|---|---|---|---|---|
1 | **Edit an unposted draft** | **PERMITTED** | no rule protects a draft (CCo 29.1 ✔ protects entries *in the books*) | the draft must be editable only by its creator or a privileged user; the approved values must be the posted values | ⚠ drafts are mutable with no role distinction on *who* may edit them (`trg_block_events_mutation` only guards `status='posted'`) |
2 | **Edit a posted journal entry** | **PROHIBITED** | CCo 29.1 ✔; LGT 200.1.a/b ✔; IAS 8.46 ✔ | reject at the storage layer *and* at the API (already true) | ✗ none — this is correct today. Must never be relaxed |
3 | **Delete a posted entry** | **PROHIBITED** | CCo 25.1/29.1 ✔; LGT 200.1.c ✔; ISA 240.49(b) ✔ | same | ✗ none |
4 | **Reverse a posted entry** | **CONDITIONAL** | correction must be a later record: CCo 29.1 ✔, RD 1007/2023 art 8.2.a ✔ (by analogy); ISA 240.49(b) ✔ | reversal event must carry: link to reversed event, **reason (non-empty, min length)**, actor, timestamp; refuse double reversal; refuse partial mirror | **G1** no `reverses` FK; **G2** reason optional; **G3** no double-reversal guard verified |
5 | **Post a correcting entry** | **PERMITTED, conditional** | ISA 315.26(a)(ii) ✔ (non-standard entries are tested); IAS 8.42 ✔ (shape must allow restatement) | must be flagged `non_standard` / `correction`; must carry reason and link; must **not** be usable for a material prior-period error without restatement fields | **G4** no correction-type field |
6 | **Correct a prior-period error** | **CONDITIONAL → MANDATORY if material** | IAS 8.41 ✔ (before authorisation: in-period); IAS 8.42/46 ✔ + PGC NRV 22ª ✔ (after: retrospective, equity, **never current P&L**) | the ledger must express an event dated in the **closed** period's restatement, or an equity-accounted opening adjustment, flagged `prior_period + material + restatement_basis` | **G5** no period dimension → restatement cannot be represented without touching current P&L |
7 | **Modify tags or metadata** | **PROHIBITED if report-bearing; NOT PRESCRIBED if purely descriptive** | LGT 200.1.a ✔ (any report-visible change is an inexactitude if wrong); CCo 29.1 ✔ | freeze `ledger.entries.tags` (already frozen by trigger); any tag that feeds a report must be derived, not stored | **G6** `tags JSONB` is frozen but its **semantics are undefined** — no register of which tags are report-bearing |
8 | **Modify supporting documents** | **PROHIBITED (replace); PERMITTED (add)** | CCo 30.1 ✔ ("justificantes… seis años"); ISA 230.A3 ✔ | attachments immutable; superseding attachment is a **new** document with its own metadata; ledger→document link immutable | **G7** no immutability/retention guarantee verified for the document store |
9 | **Change an entry's source reference** | **PROHIBITED in place** | CCo 30.1 ✔; ISA 230.9(a) ✔; ISA 240.49(b) ✔ | `source_ref` frozen on posted events (true today) + correction must create a **new** event carrying the new reference and a link to the old | ⚠ frozen by the block trigger, but there is no "re-link" event shape |
10 | **Correct an incorrect inventory movement** | **CONDITIONAL — new movement + counter-movement** | PGC NRV 10ª ✔ (cost); CCo 29.1 ✔; PGC 610/300 ✔ | movement correction event with previous/corrected quantity, unit cost, count evidence, actor, reason; **both** the quantity and the monetary effect | **G8** no movement-correction document type verified; no count evidence field |

---

## 3. Gaps, ranked

| # | Gap | Severity | Why it matters |
|---|---|---|---|
**G5** | **No accounting-period dimension** on `ledger.events`; the period is derived | **high** | a material prior-period error cannot be expressed as a restatement without either (a) posting into a closed period (blocked) or (b) routing it through current P&L (forbidden by IAS 8.46 ✔). This is the one gap that can produce a *wrong financial statement* |
**G4** | No `correction_type` / `prior_period` / `material` flags | **high** | the treatment (retrospective vs prospective vs current period) is undecidable after the fact; IAS 8.49 disclosures cannot be produced |
**G2** | Reversal reason optional | **high** | ISA 230.16(a) ✔ by analogy; LGT 200.1.a ✔ exposure; an unexplained reversal is the classic fraud signal ISA 240 tests for |
**G1** | No FK from reversal to reversed event | **high** | ISA 240.49(b) ✔ completeness/traceability; a reversal of a non-existent event is caught only by account mapping |
**G3** | Double-reversal guard not verified | **medium** | two reversals silently double the correction |
**G9** | Approver identity not in the ledger | **medium** | CCo 25.2 ✔ (authorised persons) + ISA 230.9(c) ✔; `ledger_proposals` is in a different store with no atomic binding |
**W1/G10** | `ledger.chain` unprotected from UPDATE/DELETE | **medium** | the tamper-evidence store can be rewritten; `verify_chain()` recomputes from entries, so a coordinated edit of chain rows defeats it |
**W5** | Period lock in a different database | **medium** | a lock that the posting path does not consult is advisory |
**W6** | Chain absent from the live database | **high (ops)** | the live ledger is currently unchained — already documented |
**G6** | `tags` semantics undefined | **low–medium** | a tag that feeds a report becomes accounting-significant (LGT 200.1.a ✔); nobody knows which ones do |
**G7** | Document-store immutability unverified | **medium** | CCo 30.1 ✔ requires preserving vouchers; if attachments are replaceable, the evidence is not preserved |
**G8** | Inventory correction shape missing | **medium** | two-sided effect (quantity + value) cannot be recorded atomically |

---

## 4. Required record fields

| Field | Level | Basis | Present |
|---|---|---|---|
`event_id` | M | traceability | ✔ |
`event_timestamp` (UTC) | M | CCo 29.1 ✔; RD 1007/2023 art 8.2.b ✔ (by analogy) | ✔ |
`accounting_period` / `fiscal_year` | **M** (derived today) | IAS 8.41/42 ✔; CCo 29.1 ✔ | **✗** → G5 |
`created_by` | M | CCo 25.2 ✔; ISA 230.9(b) ✔ | ✔ |
`posted_by` (**the human who released it**) | M | CCo 25.2 ✔; ISA 230.9(c) ✔ | **✗** → G9 |
`posted_at` | M | as above | **✗** |
`source_ref` | M | ISA 230.9(a) ✔ | ✔ |
`correction_type` (`reversal`/`adjustment`/`prior_period_error`/`estimate_change`) | **M** | IAS 8.42/48 ✔ | **✗** → G4 |
`reverses_event_id` (FK) | **M** | ISA 240.49(b) ✔ | **✗** → G1 |
`reason` (non-empty, min length for corrections) | **M** | ISA 230.16(a) ✔ by analogy; LGT 200.1.a ✔ | ⚠ optional |
`material` / `restatement_basis` | M for prior-period | IAS 8.42/49 ✔ | **✗** |
`content_hash`, `prev_hash` | R (not law) | tamper-evidence | ✔ (W1) |
`confidence` (AI extraction) | R | audit of automated postings | ✔ |

---

## 5. Period model (the one structural change worth making)

Requirements, not design:

1. An event belongs to **exactly one** accounting period, determined at posting and **immutable**.
2. A period has a state: `open` → `closed` → `formulated`/`approved`. Posting into a non-`open`
   period is refused unless the event is a **restatement** event (§5.3).
3. Refusal must happen **in the ledger's own database** (constraint or trigger), not only in
   application code — a lock in SQLite is advisory (W5).
4. Restatement events are the **only** exception, and they must carry `prior_period`,
   `material`, `restatement_basis`, `approved_by`.
5. Closing a period must record who closed it and when.

This is the minimum that makes IAS 8.41 ✔/8.42 ✔ representable. Everything else in this document is
already largely satisfied.

---

## 6. Approval and segregation of duties

| Requirement | Level | Basis | Current |
|---|---|---|---|
A named human must approve before posting | **M** if the creator is an agent | CCo 25.2 ✔ (authorised persons) | ✔ `ledger_proposals` (proposed_by/approved_by), but no binding to the event |
The approved values must equal the posted values | M | this is what "approval" means | ✔ request fingerprint (`posting.rs:231`) |
Self-approval must be refused | R | ISA 315.26(a)(ii) ✔ (controls must exist); not a statute ○ | ⚠ to verify |
Approver identity must be **on the ledger event** | M | CCo 25.2 ✔; ISA 230.9(c) ✔ | **✗** (G9) |
Corrections require the same authority as posting, plus reason | R | ISA 315.26(a)(ii) ✔ | ⚠ reason optional (G2) |
Material corrections/restatements require a second, distinct approval | R | IAS 8.49 ✔ (the treatment is disclosed) | **✗** |
Production access segregated; privileged access controlled; logs reviewed | A | ISA 240.A106 ✔ | ⚠ partial |

---

## 7. Export and inspection

| Requirement | Level | Basis |
|---|---|---|
Complete, ordered, gapless export of all events and entries | **M** | CCo 30.1 ✔; LGT 29.2.d ✔ ("convertir a formato legible"); ISA 240.49(b) ✔ |
Export readable **without** the application | **M** | LGT 29.2.d ✔ |
Export includes corrections and their links | **M** | CCo 29.1 ✔ (errors must be visible, saved) |
Export verifiable (hash manifest) | R | tamper-evidence |
Trial balance + full ledger for any closed period, reproducible | A | ISA 240.49(b)–(c) ✔ |
Documents retrievable with the entry | A | ISA 230.A3 ✔; CCo 30.1 ✔ |

---

## 8. Tests that must exist before any correction feature is approved

| # | Test | Expected |
|---|---|---|
T1 | `UPDATE ledger.entries` | refused by trigger |
T2 | `DELETE FROM ledger.events` where posted | refused |
T3 | reverse an event twice | second refused |
T4 | reverse with an empty reason | refused |
T5 | reverse an event from a closed period, no restatement flag | refused |
T6 | post a restatement event into a closed period with `prior_period + material + basis + approved_by` | accepted; comparatives restatement reproducible |
T7 | post into a closed period with the lock in another store | refused **by the ledger database** |
T8 | post an event whose approved fingerprint differs from the posted payload | refused |
T9 | `UPDATE ledger.chain` | refused (after W1 is closed) |
T10 | export a period and re-verify the chain from the export | passes |
T11 | correction of an inventory movement | quantity **and** value both corrected, linked, reasoned |

---

## 9. Non-goals (do not build)

| Non-goal | Why |
|---|---|
"Edit posted entry" endpoint, even for admins | breaks CCo 29.1 ✔, LGT 200.1 ✔, ISA 240.49(b) ✔ |
Cascade delete of an event and its entries | same |
Soft-delete flag on posted events | functionally a deletion |
Recomputing/rewriting `entries` when a rate or master datum is corrected | the original is the record (FX-1); a new event carries the correction |
Presenting the hash chain as "compliance" | it proves content-unchanged, nothing else |
Keeping every draft forever as a legal requirement | **not required** (ISA 230.A4 ✔); keep proposals for approval evidence only |
Four-eyes on *every* entry as a claimed legal duty | no statute found ○; it is an R |

---

## 10. The answer

### 10.1 Minimum legally and professionally defensible behaviour

When an accounting transaction is already **posted** and someone wants to change it, Pat_IA must:

1. **Refuse** any in-place modification or deletion of the posted event or any of its entries —
   amounts, accounts, currency, date, period, description, source reference, tags. Enforce at the
   **storage layer** (triggers), not only in the API.
2. **Accept** only *new* events: a **reversal** (mirroring the original), an **adjustment**
   (delta), or a **restatement** (prior-period, material).
3. Require every such event to carry: **actor, timestamp, reference to the affected event, a
   non-empty reason, and a correction type** (`reversal` / `adjustment` / `prior_period_error` /
   `estimate_change`).
4. Keep the **original readable and exportable forever** (6 years minimum, CCo 30.1 ✔).
5. **Never** route a material prior-period error through the current period's P&L (IAS 8.46 ✔);
   represent it as a restatement with equity/opening-balance effect and the IAS 8.49 disclosures.
6. **Bind the approval to the posted values**, and record **who approved** on the accounting record
   itself, not only in a different system.
7. **Enforce period closure in the ledger's database**, with restatement as the single controlled
   exception.
8. Be able to **produce a complete, ordered, gapless, human-readable export** of every event,
   including corrections and their links.

That set is defensible under every source in this investigation: it satisfies CCo 25/29/30 ✔,
LGT 29.2.d/200 ✔, IAS 8.41/42/46/49 ✔, PGC NRV 22ª ✔, and gives an auditor the population
completeness it is required to establish (ISA 240.49(b) ✔).

### 10.2 Strongest practical implementation — **engineering recommendation, not a standard**

Explicitly **not** mandated by any source reviewed:

| Control | Recommendation | Justification |
|---|---|---|
Append-only event store + counter-events | **keep** (already the architecture) | makes items 1–3 structural rather than procedural |
Per-event content hash chained to the previous event, with the chain in its **own protected table** | **keep, and protect it** (`block_mutation` on `ledger.chain`) | tamper-evidence; supports completeness assertions |
Period dimension as a first-class, immutable column; period lock as a **trigger in the ledger database** | **add** | closes G5 and W5; makes restatement representable |
`reverses_event_id` FK + `correction_type` + `reason NOT NULL` for corrections | **add** | closes G1, G2, G4 |
`posted_by` / `approved_by` on `ledger.events`, written in the same transaction as the posting | **add** | closes G9 without a cross-store join |
Two-key approval for material corrections | **add** | audit expectation (ISA 315.26(a)(ii) ✔), not law |
Scheduled `verify_chain()` with alerting | **add** | detection, not prevention; mirrors RD 1007/2023 art 8.2.a ✔ ("lo detecte y avise") without claiming it applies |
Immutable document store with content hash + ledger link | **add** | CCo 30.1 ✔ evidence preservation |
Read-only export bundle (CSV + JSON + hash manifest) per period | **add** | LGT 29.2.d ✔ legibility; ISA 240.49(b) ✔ |

**What the hash chain is and is not.** It is a **technical** control that detects content changes.
It is **not** an accounting requirement, does **not** establish compliance, and does **not** prove
completeness. No source in this investigation requires it for a ledger — Spain mandates it
**only for invoicing systems** (RD 1007/2023 art 8 ✔), an instrument which expressly excludes
accounting processes ✔. Keep it because it is good engineering, and say so.

---

*Assessment only. No code, schema, migration or accounting record was modified. Any ledger mutation
or correction architecture must be approved against §10.1 first.*
