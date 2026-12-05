# Audit-trail and record-preservation requirements

**Owner:** `cons_acc` · **v1.0 · 2026-12-04** · Research only.

Sources and verbatim text: `ACCOUNTING_LEDGER_MODIFICATION_STANDARDS.md`. Marks: ✔ verified today ·
○ article-level · **I** = interpretation · **T** = technical recommendation, **not** a standard.

---

## 1. Three different obligations, commonly conflated

| Obligation | Who bears it | Instrument | What it demands |
|---|---|---|---|
**A. Legal preservation of accounting records** | the **entity** | CCo 29.1, 30.1 ✔; LGT 29.2.d, 70 ✔ | books kept in order, **no erasure**, corrective entries, kept **6 years from the last entry**, and the **programs and files** that support them, convertible to legible format |
**B. Audit documentation & traceability** | the **auditor** (and, through ISA 315/240, the controls the auditor evaluates) | ISA 230.7–16 ✔; ISA 240.48–49 ✔; ISA 315.26(a)(ii) ✔ | the auditor's file must let an experienced auditor reconstruct **who did what, when, and why it changed**; the entity's journal-entry population must be **complete** and its controls over journal entries understood |
**C. Technical implementation choice** | nobody by law | append-only tables, hash chains, event sourcing, WORM storage | **no accounting or audit standard mandates any of these** |

**The trap.** A hash chain satisfies none of A; an audit log satisfies none of A; keeping every draft
satisfies none of A and is expressly not required of the auditor (ISA 230.A4 ✔). What A requires is
that **the books show the operation and its correction in date order, with nothing erased** — and
that the underlying files remain readable for six years.

---

## 2. The fourteen attributes, by source

For each attribute: is it **legally** required, **audit**-required, or a **technical** choice?

| # | Attribute | Legal (ES) | Audit (ISA) | Technical | Today in Pat_IA |
|---|---|---|---|---|---|
1 | **Original posted transaction preserved** | **Yes** — CCo 29.1 ✔ (no erasure; errors "salvados" later); LGT 200.1.c ✔ | **Yes** — ISA 240.49(b) ✔ completeness; ISA 230.A3 ✔ (entity records ≠ auditor file) | storage | ✔ trigger `ledger.block_mutation()` blocks UPDATE/DELETE on entries and on posted events |
2 | **Identity of the creator** | **Yes** — CCo 25.2 ✔ ("personas debidamente autorizadas") | **Yes** — ISA 230.9(b) ✔ (who performed) | column | ✔ `ledger.events.created_by NOT NULL` (may be `'pat-ai-agent'`) |
3 | **Identity of the authoriser/approver** | **Yes** (implied by 25.2 ✔ authorised persons; explicit for tax systems in RD 1007/2023 art 8.3 ✔ event log) | **Yes** — ISA 230.9(c) ✔ (who reviewed); ISA 315.26(a)(ii) ✔ controls over journal entries | column | ⚠ **not in the ledger.** Lives in `ledger_proposals.approved_by` (SQLite), not bound to the ledger event |
4 | **Original posting date and accounting period** | **Yes** — CCo 29.1 ✔ (date order); LGT 200.1.e ✔ (delay > 4 months) | **Yes** — ISA 240.49(c) ✔ (end-of-period entries) | columns | ⚠ `event_timestamp` exists; **no explicit `period` column** — the period is derived |
5 | **Date/time of subsequent corrections** | **Yes** — CCo 29.1 ✔ ("a continuación, inmediatamente que se adviertan") | **Yes** — ISA 230.9(b), 16 ✔ | column | ✔ the correcting event carries its own timestamp (if one exists) |
6 | **Identity of the corrector** | **Yes** — CCo 25.2 ✔ | **Yes** — ISA 230.16(b) ✔ ("when and by whom") | column | ✔ via the new event's `created_by` |
7 | **Reason for the correction** | **No explicit text** — but CCo 29.1 ✔ requires the error to be *saved/explained* in place; LGT 200.1.a ✔ penalises unexplained inexactitude (**I**) | **Yes, by analogy** — ISA 230.16(a) ✔ ("the specific reasons") | free text, mandatory | ⚠ `Operation.reason: Option<String>` — **optional**; no ledger column |
8 | **Original and corrected values** | **Yes** — CCo 29.1 ✔ (both must be visible) | **Yes** — ISA 230.8(b) ✔ (results and evidence) | both rows exist | ✔ by construction (original row + new event) |
9 | **Link original ↔ reversal/replacement** | **Yes** (I, from 29.1 ✔ order/traceability) | **Yes** — ISA 240.49(b) ✔; ISA 230.9(a) ✔ | FK / immutable link | ⚠ reversal links via `linked_operation_id` → document payload; **no FK to the reversed event** (documented gap) |
10 | **Supporting documents preserved** | **Yes** — CCo 30.1 ✔ ("libros, correspondencia, documentación y justificantes… seis años") | **Yes** — ISA 230.A3 ✔; ISA 500 ○ | repository + hash | ⚠ depends on `documents/`/`core.documents`; no retention/immutability guarantee verified for attachments |
11 | **Complete history of changes** | **Yes** (I) — CCo 29.1 ✔ "seguimiento cronológico de todas sus operaciones" | **Yes** — ISA 240.49(b) ✔ | append log | ✔ for the ledger; ⚠ **not** for metadata outside the ledger (proposals, document payloads) |
12 | **Original remains accessible after correction** | **Yes** — CCo 29.1, 30.1 ✔ | **Yes** — ISA 230.8 ✔ | read path | ✔ (no mutation) — but **⚠ the chain table itself has no mutation guard** (§7.3) |
13 | **Who may not change what (access control)** | **Yes** — LGT 29.2.d ✔ (preserve programs/files); RD 1007/2023 art 8.2.a, 8.4 ✔ | **Yes** — ISA 240.A106 ✔ (segregation of prod access, privileged access, log review) | RBAC/RLS | partial — see §3 |
14 | **Detection of unauthorised change** | **Yes for invoicing** — RD 1007/2023 art 8.2.a ✔ ("no puedan ser alterados sin que el sistema lo detecte y avise") | **Yes** — ISA 240.A106 ✔ (review of system logs) | verifier/monitor | ✔ `ledger.verify_chain()` exists; ⚠ nothing schedules it; ⚠ chain table unprotected |

---

## 3. Authorisation and segregation of duties

### 3.1 What the sources actually say

| Source | Requirement | Force on the entity |
|---|---|---|
**CCo 25.2** ✔ | Books kept by the entrepreneur or **"otras personas debidamente autorizadas"**; authorisation presumed unless proven otherwise | **legal**: someone must be authorised; the presumption makes undocumented delegation risky |
**CCo 29.1** ✔ | books kept "con claridad" | **legal** |
**LGT 29.2.d** ✔ | preserve the **programs and files** supporting the books, legible/convertible | **legal** |
**RD 1007/2023 art 8.3** ✔ | automatic **registro de eventos** of interactions/operations/incidents | **legal — invoicing systems only** |
**RD 1007/2023 art 8.4** ✔ | dissociate access to tax-relevant information from confidential non-patrimonial information | **legal — invoicing systems only** |
**ISA 315.26(a)(ii), 26(d)** ✔ | auditor must identify and evaluate **controls over journal entries**, including non-standard ones | **indirect**: the entity's controls are the object of the audit |
**ISA 240.A104–A106** ✔ | examples: segregate access to production; privileged-access controls; provisioning for generic accounts; **review of system logs** | **indirect** (audit expectation) |
**ISA 230.9(c)** ✔ | the auditor must record **who reviewed** and when/how extensively | auditor's file |

### 3.2 What the sources do **not** say

- **No Spanish statute found** requiring four-eyes approval for **every** journal entry in a private
  company ○. The general statutory duty is that the books be kept by authorised persons, in order,
  without erasure (CCo 25.2, 29.1 ✔).
- **No IFRS or ISA text** requires a specific approval workflow.
- Therefore: **who may create/post/correct is a governance decision** that must be *documented*,
  *enforced in code*, and *evidenced* — but its shape (maker-checker on all entries vs only on
  non-standard ones) is not dictated by a standard.

### 3.3 The four roles and where the requirement comes from

| Role | Requirement origin | Notes |
|---|---|---|
Create a draft | internal control | untrusted by definition; the AI may propose |
Post (release to the ledger) | CCo 25.2 ✔ (authorised persons) + ISA 315.26(a)(ii) ✔ (controls exist and are designed) | must be a **named human** if the creator is an agent — otherwise the "authorised person" requirement has no subject |
Correct/reverse a posted entry | internal control + ISA 315 ✔ | higher privilege than posting; should require the reason |
Approve a **material** correction or a prior-period restatement | internal control + IAS 8.49 disclosure ✔ | approve the **treatment**, not only the amount |

**Same person create + approve?** Nothing prohibits it by statute for a private company ○, but it
defeats the control the auditor is required to evaluate (ISA 315.26(a)(ii) ✔) and removes the
evidence ISA 230.9(c) presupposes. **T:** prohibit self-approval in the same session; require a
different principal.

---

## 4. Period closure and locking

| Question | Answer | Basis |
|---|---|---|
Must a closed period be technically locked? | **Not by a standard**; **yes in practice** — otherwise CCo 29.1 ✔ and IAS 8.41 ✔ cannot be guaranteed in a multi-user system (I) | legal + I |
What exceptions are legitimate? | (a) audit adjustments before formulation; (b) restatement events tagged `prior_period` + `material`; (c) reversal of an erroneous posting made in the same period before formulation | IAS 8.41/42 ✔ |
Must a re-opened period be authorised? | **No source**; governance decision — but the re-opening must itself be recorded (who, when, why) | I |
Where must the lock live? | **In the same store as the entries.** A lock in a different database is advisory only | T |

---

## 5. Electronic accounting systems — what is mandated, in scope

| Requirement | Source | Applies to | Status |
|---|---|---|---|
Integrity, conservation, accessibility, legibility, traceability, **inalterability** | RD 1007/2023 art 8.1 ✔ | **invoicing systems** | ✔ mandatory |
Correction **only** by an additional later record; original unalterable; "alteración" includes hiding, deleting, or adding simulated records | RD 1007/2023 art 8.2.a ✔ | invoicing systems | ✔ mandatory |
**Chaining** verifiable first→last; every record dated at the moment of registration; no mechanism may alter/hide the trail | RD 1007/2023 art 8.2.b ✔ | invoicing systems | ✔ mandatory |
Conservation for the LGT period + **download/dump/secure-archive procedure**, exportable in a legible electronic format | RD 1007/2023 art 8.2.c ✔ | invoicing systems | ✔ mandatory |
Automatic **event log**, consultable from the system | RD 1007/2023 art 8.3 ✔ | invoicing systems | ✔ mandatory |
Access dissociation (tax vs confidential) | RD 1007/2023 art 8.4 ✔ | invoicing systems | ✔ mandatory |
**Anulación by annulment record**, not deletion | RD 1007/2023 art 11 ✔ | invoicing systems | ✔ mandatory |
**Hash + signature** | RD 1007/2023 art 12 ✔ | invoicing systems | ✔ mandatory |
Keep books **and the programs/files/coding systems**, convert to legible format | LGT 29.2.d ✔ | **all taxpayers** | ✔ mandatory |
Books kept in date order, no erasures, errors saved | CCo 29.1 ✔ | **all merchants** | ✔ mandatory |
6-year retention of books, correspondence, documents, vouchers | CCo 30.1 ✔ | all merchants | ✔ mandatory |
4-day SII submission and rectificative records | RD 596/2016 ○ | SII taxpayers | ○ not verified |

**Critical scope statement (verified):** RD 1007/2023's preamble says it *"se centra exclusivamente
en… los procesos de facturación… quedando fuera de su ámbito objetivo los procesos contables y de
gestión"* ✔. So the technical mandates above do **not** bind the accounting ledger. The ledger is
bound by CCo 29.1/30.1 and LGT 29.2.d — obligations of *outcome* (order, preservation, legibility),
not of *architecture*.

---

## 6. Minimum content of an audit log (for the parts that are not the ledger)

No standard prescribes the schema. The union of what A, B and the mandated invoicing event log
require yields:

| Field | Why |
|---|---|
`event_id` / `seq` | ordering; tamper-evidence |
`occurred_at` (UTC, with zone) | CCo 29.1 ✔ date order; RD 1007/2023 art 8.2.b ✔ ("correctamente fechados") |
`actor_id` + `actor_role` | CCo 25.2 ✔; ISA 230.9(b) ✔ |
`action` (posted / reversed / corrected / approved / rejected / period_locked / exported) | ISA 315.26(a)(ii) ✔ |
`subject` (event id, proposal id, period) | traceability |
`before` / `after` (or a hash of them) | ISA 230.8(b) ✔ |
`reason` | ISA 230.16(a) ✔ by analogy |
`correlation_id` (request/session) | reconstruct a sequence of acts |
`hash` + `prev_hash` | tamper-evidence (**T**, not required for the ledger) |

Pat_IA's `patia-audit::AuditRecord` already carries actor/authority/correlation/payload with a
per-tenant hash chain — that is **design T**, valuable, and must not be presented as a legal
requirement.

---

## 7. The three stores and what each can prove

| Store | Proves | Cannot prove |
|---|---|---|
**Ledger** (`ledger.events`, `ledger.entries`) | the accounting record exists as posted, unaltered (triggers) | who approved it (no column), why it was corrected (no column), that nothing was *never* recorded |
**Audit log** (`patia-audit`, `ledger_proposals`) | who did what, when, with what authority | that the accounting record is complete or correct |
**Document repository** (`core.documents`, attachments) | the evidence existed and its content (if hashed) | that the ledger entry matches the document unless explicitly linked |

### 7.3 Verified weaknesses in the current protection set

| # | Finding | Evidence |
|---|---|---|
**W1** | `ledger.chain` has **no** `block_mutation()` trigger — only `ledger.events`/`ledger.entries` do | `schema.sql` — `trg_block_entries_mutation`, `trg_block_events_mutation`; no equivalent on `ledger.chain` |
**W2** | Events may be **updated while `status <> 'posted'`** — so the draft→posted transition is an UPDATE; fine, but **the actor of that transition is not recorded** | trigger predicate `WHEN (OLD.status = 'posted')` |
**W3** | Reversal references a **document payload**, not a ledger FK | `crates/patia-accounting/src/posting.rs:425-455` (`linked_operation_id` → `core.documents` → `payload->>'ledger_event_id'`) |
**W4** | Approval evidence is in **SQLite** (`ledger_proposals`), the ledger in **PostgreSQL** — no atomic binding | `migrations/019_ledger_proposals.sql`; `schema.sql` |
**W5** | Period lock is in **SQLite** (`migrations/010`), ledger in PostgreSQL | documented in `LEDGER_IMMUTABILITY_AND_RECOVERY.md` |
**W6** | `ledger.chain` is **absent from the live database** (documented) | `LEDGER_IMMUTABILITY_AND_RECOVERY.md` |

---

## 8. Retention matrix

| Record | Minimum period | Source | Notes |
|---|---|---|---|
Books, correspondence, documentation, **vouchers** | **6 years from the last entry** | CCo 30.1 ✔ | survives cessation/death/liquidation (30.2 ✔) |
Books, records, **programs, files, coding systems** | LGT period; **longer of mercantile or tax** | LGT 29.2.d ✔; 70.2 ✔ | 6 years wins |
Tax-relevant data for prescribed years | until the related debt can be assessed; extended cases 10 years | LGT 70.3 ✔; 66 bis ○ | tail risk |
Invoicing records | LGT period | RD 1007/2023 art 8.2.c ✔ | + export/archive procedure |
Audit documentation (auditor) | not less than 5 years ○ (EU/Spanish audit rules — art-level, not re-read) | LAC 22/2015 ○; Reg. 537/2014 ○ | not the entity's clock |
Drafts / superseded proposals | **no requirement** | ISA 230.A4 ✔ (auditor may discard) | retention is a business choice (**T**) |

---

## 9. What an auditor will actually do with this (so the design targets the right thing)

1. **Understand controls over journal entries** (ISA 315.26(a)(ii) ✔) — so the approval workflow,
   the access model and the "no edit" rule must be *documented and demonstrable*, not merely true.
2. **Establish completeness of the journal-entry population** (ISA 240.49(b) ✔) — needs a
   monotonic, gapless, exportable event list. This is the single strongest practical argument for an
   append-only ledger (**T**, justified by the audit requirement, not by a legal mandate).
3. **Test entries at period end** (ISA 240.49(c) ✔) and **non-standard entries** (315.26(a)(ii) ✔)
   — needs a flag distinguishing manual/non-standard postings from system-generated ones.
4. **Test IT general controls** (315.26(b)-(c) ✔): production access segregation, privileged access,
   generic accounts, **log review** (240.A106 ✔).
5. **Check preservation and legibility** (CCo 30.1 ✔, LGT 29.2.d ✔) — needs an export that a
   third party can read without the application.

---

*Requirements only. No code, schema, migration or accounting record was modified.*
