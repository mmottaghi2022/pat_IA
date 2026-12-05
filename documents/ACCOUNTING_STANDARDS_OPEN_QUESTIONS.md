# Accounting standards — open questions and inaccessible sources

**Owner:** `cons_acc` · **v1.0 · 2026-12-04**

Everything here is a point where the investigation **stopped on purpose** rather than guess. Each
item states what is missing, why it matters, and who can close it.

---

## 1. Sources that could not be read (✗)

| Source | Endpoint tried | Result | What is therefore unverified |
|---|---|---|---|
**IFRS Foundation — IAS 8 (2026) full text** | `ifrs.org/issued-standards/list-of-standards/ias-8-…` | page 200, body behind sign-in | paragraph text and numbering of the **2026** standard. The texts quoted in the reports are IAS 8 as reproduced in **AASB 108 (Aug 2015)** ✔ |
**IAASB / IFAC** | `iaasb.org`, `ifac.org` | unreachable (000) | the official ISA PDFs and the IAASB *Technology FAQ*; mitigated by using AUASB compilations, which reproduce the ISAs verbatim ✔ |
**EUR-Lex** | `publications.europa.eu` cellar | HTTP 400 | EU Directive/Regulation text (2013/34, 537/2014, 1606/2002) — all such citations in the reports are ○ |
**PCAOB / SEC** | `pcaobus.org`, `sec.gov` | 403 | US requirements (AS 2201, 17 CFR 210.2-06 retention) — not used |
**ICAC (NIA-ES)** | `icac.gob.es/normativa/auditoria` | 404 on the paths tried (site root 200) | **NIA-ES 230/240/315 Spanish wording**; the mapping NIA-ES ≡ ISA is asserted, not verified ○ |
**AEAT guidance on registration/correction** | not attempted beyond BOE | — | administrative criteria on corrections in the SII |
**RGAT (RD 1065/2007), SII (RD 596/2016)** | not fetched | — | Spanish book-keeping formalities and SII correction records ○ |
**LAC 22/2015 / Reg. 537/2014 art 15** | not fetched | — | statutory auditor retention period (5 years) is ○ |
**GDPR art 17(3)(b)** | not fetched | — | the erasure-vs-retention analysis is ○ (§5) |

---

## 2. Version and numbering ambiguities

**Q1 — Which IAS 8 applies, and with what paragraph numbers?**
The IFRS Foundation lists **IAS 8 "Basis of Preparation of Financial Statements", issued 2026** ✔.
The free summary retains accounting policies, changes in estimates and **retrospective correction of
material prior period errors** ✔. But:
- is the 2026 standard a **replacement** of IAS 8 (2003) or a re-titled consolidation?
- does it keep paragraphs **42/46/49** at those numbers?
- what is its **effective date** (the page does not state one in the free text)?
**Who closes it:** whoever has an IFRS Foundation subscription. Until then, cite as *"IAS 8 (as
reproduced in AASB 108, 2015), paras 42, 46, 49"* — which is precise and auditable.

**Q2 — ISA 240 renumbered the journal-entry requirements.**
The **Oct-2025** ISA 240 puts journal-entry testing at **paras 48–49** ✔. The 2009 ISA 240 (still the
basis of many national adoptions, incl. NIA-ES) has it at **para 32** ○. Two auditors citing "ISA
240" can mean different paragraphs. **Confirm which ISA 240 edition the Spanish NIA-ES 240
corresponds to** before quoting a number in a working paper.

**Q3 — ISA 315 (Revised 2019) vs earlier.**
`26(a)(ii)` (controls over journal entries) is the revised numbering ✔. Pre-2019 references
(paras 18/26 in the old structure) will not align.

---

## 3. Conflicts identified but not reconciled

| # | Conflict | Why it cannot be resolved here | Who decides |
|---|---|---|---|
**C1** | **IAS 8.42** restates **material** errors; **PGC NRV 22ª** ✔ states the retrospective rule with **no materiality threshold** | the PGC's materiality enters via the conceptual framework (○ not re-read); Spanish doctrine may or may not import a threshold | Spanish accounting adviser / ICAC criteria |
**C2** | CCo 30.1 **6 years** vs LGT 66 **4 years**; LGT 70.2 resolves in favour of the longer **for formal obligations** | the interaction with "justificantes" not tied to a formal obligation is not explicit | tax adviser |
**C3** | Correction-by-later-record (CCo 29.1 ✔, RD 1007/2023 art 8.2.a ✔) vs a **data-subject erasure request** for the same record | GDPR art 17(3)(b) legal-obligation exemption not read ○ | DPO + lawyer |
**C4** | IAS 8.46 excludes prior-period corrections from current P&L; a system offering only "reverse + repost now" forces them into current P&L | technical, but the accounting consequence is a misstatement | Pat_IA design owner (gap **G5**) |
**C5** | ISA 240.49(b) needs a complete population; ISA 230.A4 lets the auditor discard drafts | the completeness duty lands on the entity, not the auditor | nobody — it is a design consequence |
**C6** | New IAS 8 (2026) / IFRS 18 may change what "comparative information" means | text inaccessible ✗ | IFRS subscription holder |

---

## 4. Professional-interpretation questions (accounting)

**Q4 — Does PGC require restatement of an *immaterial* prior-period error?**
NRV 22ª ✔ has no threshold. Practice corrects non-significant errors in the current period (I). If
the answer is "restate everything", Pat_IA needs the restatement path for *every* prior-period
correction, not only material ones. **This changes the data model**, so it must be answered before
implementing G5.
**Who:** Spanish accounting adviser; the ICAC's *Boletín de Consultas* ○ is the usual source.

**Q5 — Is a reversal into a closed period ever acceptable?**
My position (I): no — the closed period's entries never change; the correction is a new event in the
open period, flagged as a prior-period item, and the *financial statements* are restated. An
alternative reading treats a reversal dated *within* the closed period as a legitimate "salvamento"
under CCo 29.1 ✔ if the period is not yet formulated. The difference is material for the design:
does the system allow back-dated corrections in `closed` periods? **Who:** auditor + adviser.

**Q6 — How immediate is "inmediatamente que se adviertan" (CCo 29.1 ✔)?**
No case law reviewed. Does a correction posted 3 months later, but within the same period, satisfy
it? **Who:** Spanish lawyer.

**Q7 — Is an entry's *description* part of the protected "anotación contable"?**
I treated it as protected (rule 12 in the correction file). A defensible alternative treats the
description as non-accounting metadata. The answer decides whether descriptions are writable.
**Who:** adviser + auditor.

**Q8 — Which `tags` are "report-bearing" (G6)?**
LGT 200.1.a ✔ makes a report-visible misclassification an infringement, so a tag that feeds a report
is accounting-significant. Nobody has enumerated Pat_IA's tags into that split. **Who:** Pat_IA
product owner, with the accountant.

**Q9 — Is the hash chain's "hash of content" strong enough to be evidence?**
It detects change, but nothing in any source says a self-computed hash is *evidence* of integrity to
a tax inspector. RD 1007/2023 art 12 ✔ requires hash **and signature** for invoicing — a different
standard. **Who:** auditor.

---

## 5. Legal/regulatory questions for a Spanish lawyer or tax adviser

**Q10 — Is Pat_IA a "sistema informático de facturación" within RD 1007/2023?**
This is the highest-value open question. Pat_IA produces invoices (`ADOC.SAL.INVOICE`,
`test_doc/*.pdf`). RD 1007/2023 applies to systems supporting *"los procesos de facturación de
empresarios y profesionales"* (art 1/3 ✔) and imposes a **declaración responsable on the producer**
of the software (art 13 ✔). If Pat_IA is such a system (or is distributed to taxpayers as one), then
**hash chaining, event log, QR, signature and submission become legally mandatory for that
subsystem** — while still not applying to the ledger (preamble ✔ excludes accounting processes).
The investigation's "not required" conclusions in §7 of the standards file apply to the **ledger**,
not to invoice issuance.
**Also unresolved:** the applicable *start date* of the obligation (calendar dates were amended
more than once ○ — not verified).

**Q11 — Is any approval or signature legally required on the books themselves?**
CCo 25.2 ✔ requires authorised persons; it does not prescribe a signature per entry. Whether the
`legalización` of books at the Registro Mercantil (○) interacts with an electronic ledger is
unverified.

**Q12 — What format satisfies "conversión a formato legible" (LGT 29.2.d ✔) in an inspection?**
A CSV? A PDF? The AEAT's own criteria were not retrieved. Affects the export design.

**Q13 — SII and Verifactu interaction for Pat_IA's VAT registers.**
If Pat_IA submits VAT registers (SII ○), correction records have their own prescribed shape. Not
investigated.

**Q14 — Retention of `ledger_proposals` and audit logs.**
No period is prescribed for internal approval records. Is 6 years (by analogy with CCo 30.1 ✔)
enough, or does the 10-year tail in LGT 66 bis ○ apply? **Who:** adviser.

---

## 6. Scope questions for Pat_IA

**Q15 — Does Pat_IA hold the *statutory* books, or feed someone else's?**
If the entity's legal books are kept in another system and Pat_IA is a management ledger, then CCo
29/30 bind the *other* system and Pat_IA is bound only by contract and by the audit requirement.
This changes the severity of every gap. **Who:** product/governance.

**Q16 — Is the platform multi-jurisdictional in practice?**
`jurisdiction = ES` today. If a second basis is added (US, EU-only, Iran), the correction rules
diverge (e.g. US GAAP has its own prior-period-error regime ○, not investigated). The reports are
**ES-scoped** and must not be reused as-is.

**Q17 — AI-proposed postings.**
`created_by` may be `'pat-ai-agent'` (`schema.sql:84`). No source addresses agent-authored entries.
My position (I): the requirement is unchanged — a **named human** must be the "authorised person"
(CCo 25.2 ✔) and must appear on the record (G9). Needs explicit governance sign-off.

---

## 7. What would change the conclusions

| If this is established… | …then |
|---|---|
IAS 8 (2026) renumbers or narrows the prior-period rules (Q1) | §3.1 of the standards file and the restatement matrix must be re-cited |
NIA-ES 240 uses the pre-2025 paragraph numbers (Q2) | the citation in the audit-trail file changes; the substance does not |
PGC requires restatement of immaterial errors (Q4) | **G5 becomes blocking for all prior-period corrections**, not just material ones |
Pat_IA falls inside RD 1007/2023 (Q10) | a new mandatory workstream: hash+signature, QR, event log, AEAT submission for invoices |
Pat_IA is not the statutory book (Q15) | gaps G5/G9 drop from "legal" to "contractual/audit" severity |
GDPR erasure applies to ledger records (Q6/C3) | retention must be justified in a DPIA before any deletion path is considered |

---

## 8. Decisions needed before implementation

| # | Decision | Owner |
|---|---|---|
D1 | Answer Q10 (is Pat_IA an invoicing system?) | product + lawyer |
D2 | Answer Q4 (PGC materiality threshold) | accounting adviser |
D3 | Confirm Q15 (statutory books vs management ledger) | governance |
D4 | Approve the period dimension + restatement event (G5) | architecture + cons_acc |
D5 | Approve `reverses_event_id`, `correction_type`, mandatory `reason` (G1/G2/G4) | architecture |
D6 | Decide whether descriptions are writable (Q7) | cons_acc + adviser |
D7 | Record the tags classification (Q8) | product + accountant |
D8 | Confirm the retention schedule including proposals/logs (Q14) | adviser |

---

*Open questions only. No code, schema, migration or accounting record was modified.*
