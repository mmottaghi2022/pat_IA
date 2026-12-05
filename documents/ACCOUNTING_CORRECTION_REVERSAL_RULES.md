# Correction, reversal and adjustment rules for posted entries

**Owner:** `cons_acc` · **v1.0 · 2026-12-04** · Research only.

Companion to `ACCOUNTING_LEDGER_MODIFICATION_STANDARDS.md` (sources and verbatim text there; this
file is the operational rulebook). Marks: ✔ read in primary text today · ○ article-level only ·
**I** = interpretation (reasoned from the text, not stated by it).

---

## 1. Verdict matrix

Verdicts: **PERMITTED** · **CONDITIONAL** · **PROHIBITED** · **NOT PRESCRIBED** (no standard
addresses it; governed by internal control and by the accounting treatment of the effect).

| # | Operation | Verdict | Governing rule (layer) |
|---|---|---|---|
1 | **Edit an unposted draft** | **PERMITTED** | No rule protects a draft: CCo 29.1 protects *anotaciones contables* (entries made in the books); IAS/ISA silent; a draft is not a posting. **Evidence of drafting/approval must still be retained if it is the basis of the approval** (proposals, see §3.9) |
2 | **Edit a posted entry's amount** | **PROHIBITED** | CCo 29.1 ✔ (no erasures/interlineations; errors must be "salvados" by a subsequent entry); LGT 200.1.a ✔ (inexactitude); IAS 8.46 ✔ (a prior-period correction may not be routed through current P&L — which an in-place edit cannot express) |
3 | **Edit a posted entry's account allocation** | **PROHIBITED** | CCo 29.1 ✔ + LGT 200.1.b ✔ (using accounts with a meaning other than their nature) |
4 | **Delete a posted entry** | **PROHIBITED** | CCo 25.1 ✔ ("seguimiento cronológico de **todas** sus operaciones") + 29.1 ✔; RD 1007/2023 art 8.2.a/b ✔ for invoicing records (deletion = "alteración"; trail must not be hideable); ISA 230.15 ✔ for the auditor's file |
5 | **Replace a posted entry with a corrected version** | **PROHIBITED** as replacement; **PERMITTED** as *reverse + re-post as two new events* | Same as 2–4. "Replacement" leaves no original → defeats CCo 29.1 and ISA 240.49(b) completeness |
6 | **Reverse a posted entry** | **CONDITIONAL** | Permitted and normal. Conditions: new event, opposite amounts, **reference to the reversed event**, actor, timestamp, **reason**, same-period reversal if the error is discovered before the period closes (I), and the original must remain readable. RD 1007/2023 art 8.2.a §2 ✔ is the clearest statement of the shape: correction "mediante al menos un registro… adicional posterior" |
7 | **Post a correcting/adjustment entry (same period)** | **PERMITTED, CONDITIONAL on evidence** | The standard mechanism when the period is open. Must be dated within the open period and carry the reason. ISAs require the auditor to test **non-standard** adjusting entries (ISA 315.26(a)(ii) ✔, ISA 240.48 ✔) |
8 | **Correct a prior-period error, period closed, FS not yet authorised** | **PERMITTED as correction before authorisation** | IAS 8.41 ✔ (errors found before authorisation are corrected in that period's statements) |
9 | **Correct a material prior-period error after FS authorised** | **MANDATORY retrospective restatement** | IAS 8.42 ✔ (restate comparatives, or opening balances if earlier); PGC NRV 22ª ✔ (same rules; cumulative effect **directly to equity, reserves item**; comparatives restated); IAS 8.49 ✔ (disclosures). **Not** a current-period P&L entry (IAS 8.46 ✔) |
10 | **Correct an immaterial prior-period error** | **NOT PRESCRIBED** / practice: correct in the current period | IAS 8.42 applies to *material* errors; PGC NRV 22ª ✔ states no threshold (conflict C1). Spanish practice treats non-significant errors in the current period (I) — needs professional confirmation → Open Questions Q4 |
11 | **Change an entry's date or accounting period** | **PROHIBITED** in place | CCo 29.1 ✔ (order of dates); LGT 200.1.a/e ✔ (delay/inexactitude); restate or reverse+repost instead |
12 | **Change an entry's description** | **NOT PRESCRIBED** in standards; **PROHIBITED in practice** once posted if it is part of the recorded entry | CCo 29.1 ✔ protects the "anotación contable" as recorded; an editable description makes the record non-self-evidencing. Descriptive *supplements* belong in the new correcting event, not in the old one (I) |
13 | **Change an entry's source-document reference** | **PROHIBITED** in place; **PERMITTED** as a new linking event | CCo 30.1 ✔ (justificantes preserved); traceability = ISA 230.9(a) ✔ / 240.49(b) ✔ |
14 | **Change metadata / tags** | **CONDITIONAL — split by significance** | See §7. If any report, tax register, or sub-ledger total depends on the tag, it is accounting-significant → PROHIBITED in place. If purely descriptive (free text, colour, UI grouping) → no standard governs it (NOT PRESCRIBED) |
15 | **Attach a supporting document** | **PERMITTED** (adding) | CCo 30.1 ✔ requires preservation, not immutability of the folder; adding evidence after the fact must itself be dated and attributed (ISA 230.16 logic ✔ by analogy) |
16 | **Replace / overwrite a supporting document** | **PROHIBITED** | "Justificantes" must be preserved ✔ (CCo 30.1); a superseding document must be a **new** attachment with its own metadata |
17 | **Correct an incorrect inventory movement** | **CONDITIONAL — new movement + counter-movement** | Not an accounting-standard rule; the inventory must state the correct quantity and value (PGC NRV 10ª ✔ cost basis), so the correction is a **new physical/valuation event** with documented reason and, where material, a physical-count reference. Both quantity and monetary effect (COGS, 610/300) must be recorded |

---

## 2. The only true "edit": draft → posted

The single boundary that matters:

| State | What is protected | Basis |
|---|---|---|
**Draft / proposed** | nothing by accounting law; the *proposal* may be edited freely | CCo 29.1 applies to entries in the books; a draft is not in the books ✔/I |
**Posted** | the record is fixed; corrections are new events | CCo 29.1 ✔; RD 1007/2023 art 8.2.a ✔ (by analogy for invoicing); ISA 240.49(b) ✔ |

Practical consequence: **the moment of posting is a one-way door.** Everything that can still
change must change before it, and everything after it must be additive. If the system allows editing
between "created" and "posted", it must also record *who* posted it and *when* (see
`ACCOUNTING_AUDIT_TRAIL_REQUIREMENTS.md` §3).

---

## 3. Rules per operation (conditions and what must be preserved)

### 3.1 Reversal

A reversal is appropriate when the original posting was **wrong and should be withdrawn**. It is
**not** a substitute for restatement (see §5).

Must carry: reversing event id; **reference to the reversed event** (FK or immutable link);
reversal date; actor; **reason** (free text, non-empty); the reversed amounts (or a verifiable
projection of them); a flag distinguishing `reversal_of` from `reversal_by`.

Must be refused: reversing an event that is already reversed (double reversal); reversing an event
from a closed period into the open period **without** restatement logic when the error is material
(§4); a reversal whose lines do not exactly mirror the original by account and currency.

### 3.2 Correcting entry (no reversal)

Appropriate when the original posting was **right at the time** but a subsequent fact changes the
amount (price adjustment, credit note, discount, measurement change), or when the error is
additive (an omitted line).

Must carry: reference to the affected event(s); the delta only; reason; actor; timestamp.

### 3.3 Prior-period error — decision tree

```
Error discovered
│
├─ Period still open ─────────────► correcting entry in that period (same-period adjustment)
│                                   original stays; reason + actor + link
│
└─ Period closed
   │
   ├─ Financial statements NOT yet authorised/formulated
   │        └─► correct in those statements (IAS 8.41 ✔)
   │
   └─ Financial statements authorised/issued
        │
        ├─ Material ──► IAS 8.42 ✔ / PGC NRV 22ª ✔
        │                restate comparatives (or opening balances if earlier period)
        │                cumulative effect → equity/reserves (PGC) — NOT current P&L (IAS 8.46 ✔)
        │                disclose per IAS 8.49 ✔
        │                if impracticable → IAS 8.43–47 ✔ + disclose circumstances
        │
        └─ Immaterial ─► IAS 8 silent; PGC NRV 22ª has no threshold (C1)
                         practice: current-period correction (I) → confirm with adviser (Q4)
```

### 3.4 Materiality determination

Materiality is not a threshold in the ledger; it is a judgement on the **financial statements**
(IAS 8.5 "could influence economic decisions"; PGC "importancia relativa" ○). The ledger's job is to
**carry the flag and the evidence** (`prior_period`, `material`, `restatement_basis`) so that
whoever makes the judgement does not have to reconstruct it.

### 3.5 What a correction may never do

- Change an amount, account, currency, date or period **in place**.
- Remove, hide or make unreadable any prior posted event (RD 1007/2023 art 8.2.a ✔ by analogy;
  CCo 29.1 ✔).
- Route a material prior-period correction through the current period's P&L (IAS 8.46 ✔).
- Leave the correction unlinked from the corrected event (traceability: ISA 240.49(b) ✔).
- Post without an identified actor (CCA 25.2 ✔ authorises named persons; ISA 230.9(b) ✔ requires
  identification of who did the work).

### 3.6 Errors vs changes in estimate vs changes in policy

| Type | Test | Treatment |
|---|---|---|
**Error** | information was available and misused/omitted | retrospective (IAS 8.42 ✔; PGC NRV 22ª ✔) |
**Change in estimate** | new information/new facts; result of reassessment | **prospective** (IAS 8.48 ✔; PGC NRV 22ª ✔) |
**Change in policy** | new principle adopted | retrospective unless impracticable (IAS 8 ○ / IAS 8.19 ○ not re-read) |

The confusion is the most common cause of a wrong correction. A correction event must state which
of the three it is (`correction_type`), because the treatment differs.

### 3.7 Inventory-specific corrections

An inventory error has **two** effects, and both must be recorded:

1. **Quantity** — the physical count/movement correction.
2. **Value** — COGS (PGC 610/600) and the inventory balance (PGC 300/350), at cost (NRV 10ª ✔).

A correction that only fixes the quantity leaves the P&L wrong; a correction that only fixes the
value leaves the stock record wrong. The correction event must carry: the count evidence (date,
who counted), the previous and corrected quantity, the unit cost used, and the resulting monetary
delta.

### 3.8 Metadata significance test (three classes)

| Class | Examples | Verdict |
|---|---|---|
**Accounting-significant** | account code, amount, currency, FX rate, date/period, tax code, party, direction (debit/credit) | **PROHIBITED** in place — these are the entry |
**Evidence-linking** | source document id, document type, hash of the source, extraction confidence | **PROHIBITED** in place — a changed link breaks the audit trail (ISA 230.9(a) ✔) |
**Descriptive** | free-text description, analyst tags not used in any report, UI grouping | **NOT PRESCRIBED**; may be additive-only by policy. Note: if a tag feeds a VAT register, a sub-ledger or a report total, it *becomes* accounting-significant (LGT 200.1.a ✔) |

### 3.9 Approval evidence before posting

If the approval happened on a draft (proposal), the approved values must be the posted values.
Binding the approval to a **content fingerprint of the operation** (and refusing to post if the
fingerprint differs) is not an accounting requirement — it is the technical way to make "approve
exactly these numbers" true. Pat_IA already does this with a request fingerprint (see
`PAT_IA_LEDGER_COMPLIANCE_REQUIREMENTS.md` §2).

---

## 4. Period closure

| Situation | Rule | Basis |
|---|---|---|
Period open | post, correct, reverse freely; corrections dated in the period | CCo 29.1 ✔ (chronological order) |
Period **closed** (books formulated, not yet approved) | no new entries dated in it, **except** the restatement path; a technically locked period is the practical enforcement | CCo 29.1 ✔; IAS 8.41 ✔ |
Period closed and **FS issued** | corrections only via restatement (material) or current-period (immaterial); the closed period's entries never change | IAS 8.42/46 ✔; PGC NRV 22ª ✔ |
Reopening | **not a right.** No source authorises reopening a formulated period; the mechanism is a new event in the open period with a restatement flag | I, based on IAS 8.42 ✔ and CCo 29.1 ✔ |

**Is a technical lock required?** No standard says "lock the period in the database". But a lock is
the only reliable way to satisfy CCo 29.1 + IAS 8.41 in a multi-user system (I). Controlled
exceptions must exist for: audit adjustments before formulation; restatement postings tagged
`prior_period`; and reversal of a posting made in error in the same closed period **before
formulation**.

---

## 5. Why a reversal alone is not sufficient

| Situation | Reversal gives you | What is still missing |
|---|---|---|
Wrong account, same amount, period open | net zero in the wrong account, correct amount in the right one | nothing — reversal+repost is the right tool |
Material error in a **closed** period | a current-period P&L effect | **IAS 8.42/46 compliance**: comparatives must be restated, not current P&L |
Revenue recognised too early last year, discovered now | current-year credit to revenue (wrong) | restatement of prior-year revenue and the corresponding asset/equity |
Duplicated posting | one cancellation | nothing, if both are in the same period |
Understated expense, immaterial | current-period expense | nothing (accepted practice) |
Wrong party / wrong invoice reference | balanced entries | traceability: the correction must still link to the original (ISA 240.49(b) ✔) |
Fraudulent entry | a reversing entry | the **original remains**, which is exactly what an investigation needs (ISA 240.48–49 ✔) — and that is why reversal, not deletion, is the only acceptable withdrawal |

---

## 6. Worked examples (numbers)

Assume VAT 21%, EUR, PGC accounts, and a period P1 (closed) and P2 (open).

### 6.1 Example A — wrong account, same period (period P2 open)

Invoice posted: `Dr 6200 1,000 / Cr 4100 1,000`. Should be `6400` (personnel services vs supplies).

```
Reversal:   Dr 4100 1,000 / Cr 6200 1,000      (reason: misclassified supplier invoice)
Repost:     Dr 6400 1,000 / Cr 4100 1,000
```
Net effect on P&L: −1,000 either way; presentation corrected. No restatement needed. Both new
events reference the original.

### 6.2 Example B — wrong amount, same period

Posted €900, correct €1,000 (VAT-exclusive), supplier invoice.

```
Delta entry: Dr 6200 100 / Dr 4720 21 / Cr 4100 121
```
(No reversal needed: the original was directionally correct and only understated.)

### 6.3 Example C — immaterial prior-period error (P1 closed, FS issued)

P1 recorded €500 of office supplies as an asset (6200 capitalised by mistake) instead of expense.
Immaterial (I).

```
P2 entry: Dr 6290 500 / Cr 2100 500   (correction_type = prior_period_immaterial)
```
No restatement. Disclose if relevant (IAS 8.49 applies to material errors only ✔).

### 6.4 Example D — material prior-period error (P1 closed, FS issued)

P1 omitted €120,000 of accrued subcontractor cost. Material.

Wrong (and forbidden) treatment:
```
P2: Dr 6200 120,000 / Cr 4100 120,000     ← puts a prior-year error in current P&L (IAS 8.46 ✗)
```

Correct treatment (PGC NRV 22ª ✔ / IAS 8.42 ✔):
```
Opening/equity effect in P1 comparatives:
   Dr 113 Reservas voluntarias 120,000
      Cr 4100 120,000
Restate P1 comparatives (cost ↑, equity ↓, liabilities ↑); disclose per IAS 8.49 ✔:
   nature, amount per line item, effect at the beginning of the earliest period presented.
```
The **P1 entries are not touched.** The P2 posting is a restatement event, flagged
`prior_period`, `material`, `restatement_basis = IAS8.42 / PGC NRV 22ª`.

### 6.5 Example E — reversed twice (must be refused)

Event E1 reversed by R1. A second reversal R2 against E1 must be refused at posting time. Check:
does an event with `reverses = E1` already exist? If yes → reject (idempotency, not just a warning).

### 6.6 Example F — inventory movement correcting 8 recorded vs 10 shipped

Shipped 10 units, recorded 8; unit cost €60; price €100 (VAT already accrued on the advance).

```
Movement correction: WRDOC.MOVEMENT.ADJUST, +2 units, reason "delivery note quantity error",
                       count_ref = DN-xxxx
Accounting: Dr 610 120 / Cr 300 120          (cost of the 2 units)
Revenue:    10 units already released from 438 — no revenue change if the price was for 10.
```
If revenue was recognised for 8 only, a second event recognises the remaining 2 (€200) and releases
438 — the two effects are **separate and both required**.

---

## 7. Anti-patterns (each traceable to a rule above)

| Anti-pattern | Why it fails |
|---|---|
`UPDATE ledger.entries SET amount = …` | CCo 29.1 ✔; ISA 240.49(b) ✔ population no longer reliable |
`DELETE FROM ledger.events WHERE …` | CCo 25.1 ✔ (all operations must be traceable); RD 1007/2023 art 8.2.a ✔ by analogy |
"Soft delete" flag on a posted event | functionally a deletion; the auditor cannot establish completeness without extra work (ISA 240.49(b) ✔) |
"Recalculate" a posted entry when the FX rate is corrected | FX-1 style: the original rate/amount is the record; a new event carries the corrected rate |
Storing the correction only in the audit log | the **accounting** record must show it (CCo 29.1 ✔ "salvarse… los errores"); a log is not an accounting entry |
Storing the correction only in the ledger, with no reason/actor | traceability: ISA 230.9(b) ✔ / 240.49(b) ✔; LGT 200.1 ✔ exposure |
Editing the source-document link to point at a fresh document | the original evidence must remain (CCo 30.1 ✔) |
Reversal-only workflow for every error | breaks IAS 8.42/46 ✔ for material prior-period errors |
Hash chain presented as compliance | proves integrity of content, not completeness, authorisation or correctness (§7 of the standards file) |

---

*Rules only. No code, schema, migration or accounting record was modified.*
