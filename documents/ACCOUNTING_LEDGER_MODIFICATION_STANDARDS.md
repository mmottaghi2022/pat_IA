# Accounting ledger modification — standards and regulatory findings

**Owner:** `cons_acc` · **v1.0 · 2026-12-04** · **Research only — nothing implemented.**

**Question.** What actually governs the creation, modification, correction, reversal and
preservation of ledger records, and what must Pat_IA enforce?

---

## 0. Method and verification legend

Every claim below is tagged:

| Mark | Meaning |
|---|---|
| ✔ | Read in the primary text during this investigation (2026-12-04) |
| ○ | Known to exist / cited at article level, **not** re-read today — do not rely on the wording |
| ✗ | Source unreachable; no conclusion drawn from it |

**Version caveat that matters.** The IFRS Foundation now lists **IAS 8 as "Basis of Preparation of
Financial Statements"** with a **2026** issue date ✔ (the 2003–2021 title was *Accounting Policies,
Changes in Accounting Estimates and Errors*). The free summary still states that it prescribes
accounting policies, changes in estimates and **corrections of errors**, and that material prior
period errors are corrected retrospectively ✔ — but the paragraph-level text is behind a login ✗.
The paragraph text quoted in §3 is from **IAS 8 as reproduced verbatim in AASB 108 (August 2015)**,
an official government standard-setter publication ✔. Paragraph numbers match IAS 8. **The
effective date and any renumbering of the 2026 standard must be confirmed before citing by number
in a filing** — see `ACCOUNTING_STANDARDS_OPEN_QUESTIONS.md` Q1.

---

## 1. The five layers, and why the question has no single answer

The question "may a posted ledger entry be modified?" is **not answered by IFRS at all**. It is
answered, in descending order of force, by:

| # | Layer | What it regulates | Force |
|---|---|---|---|
**L1** | **Accounting standards** (IFRS/IAS; PGC in Spain) | recognition, measurement, **how errors are corrected in the financial statements** | mandatory where applicable, but **silent on ledger mechanics** |
**L2** | **Auditing standards** (ISA / NIA-ES) | what the **auditor** must document and test — including *the entity's* controls over journal entries | mandatory for the audit, **indirect for the entity** |
**L3** | **Company law / statutory bookkeeping** (Código de Comercio) | how books must be **kept, corrected and preserved** | **mandatory, directly on the entity**, criminal/civil consequences |
**L4** | **Tax law** (LGT; RGAT; Verifactu RD 1007/2023) | preservation, legibility, **inalterability of invoicing records** | **mandatory**, with penalty regime |
**L5** | **Electronic-records requirements** | technical properties of the system (integrity, traceability, export, event log) | mandatory **only within the scope the instrument defines** |

**The structural finding:** the only layer that mandates inalterability as a *technical property* is
**L5/L4 — and in Spain it does so for invoicing systems, while expressly excluding accounting
processes** (see §6.2). Immutability of the *ledger* is therefore a **company-law**
non-erasure obligation (L3) plus an **audit-evidence** expectation (L2), not an IFRS requirement.

---

## 2. Applicable standards and jurisdiction

### 2.1 Jurisdiction

`platform_settings.jurisdiction` = **ES** (basis "España", national instrument modelled, updated by
`admin` 2026-12-03). Therefore:

- **Statutory single-entity accounts:** PGC (RD 1514/2007) — L1.
- **Audit:** NIA-ES (ICAC), which correspond to the ISAs — L2 ○ (mapping asserted by ICAC; the
  Spanish text of NIA-ES 230 was not fetched today).
- **Bookkeeping and preservation:** Código de Comercio arts 25–31 — L3.
- **Tax records:** LGT 58/2003; RGAT RD 1065/2007 ○; Verifactu RD 1007/2023 — L4.
- **Consolidated/listed groups:** IFRS as adopted by the EU (Reg. 1606/2002 ○) — L1.

### 2.2 Two source notes (honesty about reproduction)

- IFRS/FASB-style texts are paywalled here. IAS 8 paragraph text was read from **AASB 108** (official
  Australian adoption, verbatim IAS 8) ✔.
- `iaasb.org` and `ifac.org` were **unreachable** ✗. ISA 230/240/315 text was read from **AUASB**
  compilations (ASA 230 Dec-2023 ✔, ASA 240 Oct-2025 ✔, ASA 315 Dec-2023 ✔), which reproduce the
  ISAs and state so in their conformity statements ✔. Paragraph numbers are the ISA numbers. The
  Australian-specific paragraphs are prefixed `Aus` and are excluded from every conclusion here.

---

## 3. Layer 1 — Accounting standards (IFRS / IAS 8; PGC NRV 22ª)

### 3.1 IFRS does not regulate the ledger

Nothing in IAS 8 (or IAS 1/IFRS 18, IAS 10, the Conceptual Framework) prescribes how an entity
stores, edits, voids or versions its journal entries. **IAS 8 regulates the financial statements,
not the books.** Searches of the free standard summary ✔ and of the full IAS 8 text ✔ found no
provision on journal-entry mutation. Any claim that "IFRS requires an append-only ledger" is
unsupported.

What IFRS *does* require is the **treatment of the correction in the financial statements**:

| Ref | Requirement | Force |
|---|---|---|
**IAS 8.5** ✔ | *Prior period errors* = omissions/misstatements in prior-period financial statements arising from failure to use, or misuse of, reliable information that (a) was available when those statements were authorised for issue and (b) could reasonably be expected to have been obtained. Includes "mathematical mistakes, mistakes in applying accounting policies, oversights or misinterpretations of facts, **and fraud**". *Retrospective restatement* = correcting recognition, measurement and disclosure "as if a prior period error had never occurred". | definition |
**IAS 8.41** ✔ | Errors found in the current period are corrected before authorisation for issue; **material** errors found later are corrected in the comparatives of the next set. | mandatory |
**IAS 8.42** ✔ | *"Subject to paragraph 43, an entity shall correct material prior period errors retrospectively in the first set of financial statements authorised for issue after their discovery by: (a) restating the comparative amounts for the prior period(s) presented in which the error occurred; or (b) if the error occurred before the earliest prior period presented, restating the opening balances of assets, liabilities and equity for the earliest prior period presented."* | **mandatory** |
**IAS 8.43–47** ✔ | Retrospective restatement is required **except to the extent it is impracticable**; then restate from the earliest practicable date; the cumulative effect before that date is disregarded; guidance on impracticability in 50–53. | conditional |
**IAS 8.46** ✔ | *"The correction of a prior period error is **excluded from profit or loss for the period in which the error is discovered**."* Historical summaries restated as far back as practicable. | **mandatory** |
**IAS 8.48** ✔ | Corrections of errors ≠ changes in accounting estimates (estimates are approximations revised with new information). | boundary |
**IAS 8.49** ✔ | Disclose: nature of the error; per prior period, the amount of correction for each affected line item (and EPS); the correction at the beginning of the earliest period presented; and, if restatement is impracticable, the circumstances and how/from when corrected. | **mandatory disclosure** |

**Consequence for a ledger.** IAS 8.42 + 8.46 mean the ledger must be able to express a correction
that **does not pass through the current period's P&L**. A system whose only correction mechanism is
"reverse and re-post in the current period" makes IAS 8.42/8.46 impossible to satisfy without manual
top-side adjustments. That is a *design* consequence of an accounting rule — not a ledger rule.

### 3.2 Spain: PGC NRV 22ª — stricter than IAS 8 on one point

**PGC NRV 22ª "Cambios en criterios contables, errores y estimaciones contables"** ✔:

> *"En la subsanación de errores relativos a ejercicios anteriores serán de aplicación las mismas
> reglas que para los cambios de criterios contables… el correspondiente ajuste por el efecto
> acumulado de las variaciones de los activos y pasivos… **se imputará directamente en el patrimonio
> neto, en concreto, en una partida de reservas**… Asimismo se modificarán las cifras afectadas en la
> información comparativa…"*

Definition of error ✔: omissions or inaccuracies in prior years' annual accounts from not using, or
not using properly, reliable information that was available when the accounts were formulated and
could have been obtained. Adjustments from additional information/experience/new facts are
**estimates**, applied prospectively ✔.

**Divergence to note (do not silently reconcile):** NRV 22ª states the retrospective rule **without a
materiality threshold**; IAS 8.42 applies to **material** errors. Spanish materiality enters through
the conceptual framework's relevance requirement (○ — the framework text's paragraph was not
re-read), not through NRV 22ª. Whether a small error must therefore be restated under PGC is a
**professional interpretation question** → `ACCOUNTING_STANDARDS_OPEN_QUESTIONS.md` Q4.

**Account:** the PGC route for the accumulated effect is a **reserves** item (in practice **113
Reservas voluntarias** ✔ exists in the chart; the PGC's own exposición de motivos states the same ✔).

---

## 4. Layer 2 — Auditing standards (ISA 230, 240, 315)

Auditing standards bind the **auditor**, not the entity. Three of them nonetheless shape what the
entity's system must be able to demonstrate, because the auditor is required to obtain evidence
about it.

### 4.1 ISA 230 — audit documentation (ASA 230, Dec-2023 compilation) ✔

| Ref | Requirement (verbatim where quoted) |
|---|---|
**7** | *"The auditor shall prepare audit documentation on a timely basis."* |
**8** | Documentation must be **sufficient to enable an experienced auditor, having no previous connection with the audit, to understand**: (a) nature, timing and extent of procedures; (b) **results and audit evidence obtained**; (c) significant matters, conclusions and significant professional judgements. |
**9** | Record **(a)** identifying characteristics of items tested; **(b)** *"who performed the audit work and the date such work was completed"*; **(c)** *"who reviewed the audit work performed and the date and extent of such review"*. |
**11** | If information inconsistent with the final conclusion was identified, document how the inconsistency was addressed. |
**13** | New procedures/conclusions after the report date: document circumstances, new evidence, **and "when and by whom the resulting changes to audit documentation were made and reviewed"**. |
**15** | *"After the assembly of the final audit file has been completed, the auditor shall **not delete or discard audit documentation of any nature** before the end of its retention period."* |
**16** | Any modification or addition after final assembly must document **(a) the specific reasons** and **(b) when and by whom they were made and reviewed**. |
**A3** | *"Audit documentation … **is not a substitute for the entity's accounting records**."* |
**A4** | The auditor need **not** keep superseded drafts, preliminary thinking, or copies corrected for typographical errors. |

**What this gives the design (and what it does not).** ISA 230.9(b)-(c), 15 and 16 are the closest
thing in the standards to an audit-trail specification: **actor, timestamp, reviewer, reason, and
no deletion**. But they govern the *auditor's file*; the entity's ledger is a separate record (A3).
ISA 230 does **not** require the entity to keep an audit log, and it explicitly permits the auditor
to discard superseded drafts (A4) — so "keep every version of everything" is not an audit
requirement either.

### 4.2 ISA 240 — journal entries and management override (ASA 240, Oct-2025) ✔

| Ref | Requirement |
|---|---|
**48** | *"The auditor shall design and perform audit procedures to test the appropriateness of **journal entries recorded in the general ledger** and other adjustments made in the preparation of the financial report."* |
**49(b)** | *"Obtain audit evidence about the **completeness of the population of journal entries** and other adjustments made throughout the period."* |
**49(c)** | Select entries made **at the end of a reporting period**. |
**49(d)** | Determine the need to test entries made throughout the period. |
**A104** | The auditor must understand **controls over journal entries** (cross-referring ISA 315.26(a)(ii), 26(d)). |
**A106** | Examples of relevant general IT controls: segregation of access to the **production environment**; **privileged access** controls; provisioning controls including non-personal/generic accounts; **review of system logs** tracking access. |

**This is the operative reason an immutable, complete ledger matters commercially:** the auditor is
required to establish the **completeness of the journal-entry population** (49(b)) and to test
end-of-period entries (49(c)). A system that can silently delete or overwrite entries cannot
demonstrate completeness, and the auditor must respond with more substantive work (or a
deficiency). That is a *consequence*, not a legal mandate on the software.

### 4.3 ISA 315 (Revised) — controls over journal entries and IT general controls ✔

| Ref | Requirement |
|---|---|
**26(a)(ii)** | Identify *"controls over journal entries, including non-standard journal entries used to record non-recurring, unusual transactions or adjustments"* — including for fraud-risk purposes. |
**26(b)-(c)** | Identify the IT applications and IT environment subject to risks from IT, the related risks, and the **general IT controls** that address them. |
**27** | Determine whether control deficiencies exist. |

ISA 315 also treats "**records**" as part of the information system ○ (para-level text not extracted).
It does **not** prescribe append-only storage, hash chains, or any architecture.

---

## 5. Layer 3 — Company law: the strongest binding rule in this report

**Código de Comercio (BOE-A-1885-6627)** ✔:

| Ref | Text | Effect |
|---|---|---|
**art 25.1** ✔ | *"Todo empresario deberá llevar una contabilidad **ordenada**, adecuada a la actividad de su empresa que permita un **seguimiento cronológico** de todas sus operaciones… Llevará necesariamente… un libro de Inventarios y Cuentas anuales y otro Diario."* | ordered, chronological, complete |
**art 25.2** ✔ | Books kept by the entrepreneur *"o por otras personas **debidamente autorizadas**"*, presumption of authorisation unless proven otherwise. | authorisation is legally contemplated |
**art 29.1** ✔ | *"Todos los libros y documentos contables deben ser llevados, cualquiera que sea el procedimiento utilizado, con claridad, **por orden de fechas, sin espacios en blanco, interpolaciones, tachaduras ni raspaduras**. **Deberán salvarse a continuación, inmediatamente que se adviertan, los errores u omisiones** padecidos en las anotaciones contables. No podrán utilizarse abreviaturas o símbolos cuyo significado no sea preciso…"* | **prohibition on erasure/interlineation; mandate to correct by a subsequent, dated entry** |
**art 30.1** ✔ | Keep books, correspondence, documentation and vouchers, duly ordered, **for six years from the last entry made in the books**, unless a general or special provision says otherwise. | **6-year retention** |
**art 30.2** ✔ | Cessation does not extinguish the duty; on death it passes to heirs; on liquidation, to liquidators. | survives the entity's activity |
**art 31** ✔ | *"El valor probatorio de los libros… será apreciado por los Tribunales conforme a las reglas generales del Derecho."* | evidential weight, not automatic proof |

**Reading.** Art 29.1 is the closest thing in Spanish law to "no editing a posted entry": the books
must be kept **without erasures, interlineations or blank spaces**, and errors must be **"saved"**
(rectified) *immediately upon discovery* — i.e. by a subsequent entry that preserves the original.
This is a **direct, mandatory obligation on the entity**, applicable whatever the technology
("cualquiera que sea el procedimiento utilizado"). It is not an IFRS rule and not an audit rule.

Related statutory layers not re-read today: LSC (RD Leg. 1/2010) on approval/formulation of accounts
and liability of directors ○; Registro Mercantil *legalización* of books ○.

---

## 6. Layer 4 — Tax law

### 6.1 Ley 58/2003 General Tributaria (BOE-A-2003-23186) ✔

| Ref | Text | Effect |
|---|---|---|
**art 29.2.d** ✔ | Obligation to *"llevar y conservar libros de contabilidad y registros, **así como los programas, ficheros y archivos informáticos que les sirvan de soporte y los sistemas de codificación utilizados** que permitan la interpretación de los datos… Se deberá facilitar la conversión de dichos datos a formato legible…"* | the **software and its files** are themselves record-keeping obligations; legibility/export is mandatory |
**art 29.2.j** ○ | The formal obligation (introduced by Ley 11/2021) underlying the invoicing-systems regulation — cited in the Verifactu preamble ✔ as amended ✔ | enables L4 electronic rules |
**art 66** ✔ | 4-year limitation for assessing/settling/refunding. | tax retention driver |
**art 70.2** ✔ | Conservation/supply obligations must be met within the **mercantile** period or the tax period, **whichever is longer**. | **6 years (CCo) prevails over 4** |
**art 70.3** ✔ | Duty to justify data originating in already-prescribed periods persists while the related tax debt can be assessed. | tail risk beyond 6 years |
**art 200.1** ✔ | Infringement for: (a) inexactitude or omission of operations in the accounts; (b) **using accounts with a meaning different from their nature** that hinders inspection; (c) failure to keep/preserve the books, records, **programs and computer files**; (d) keeping **separate sets of books** for the same activity and year; (e) delay of more than four months; (f) …; (g) … | penalty exposure for ledger practices |

### 6.2 Real Decreto 1007/2023 (Verifactu) — the *only* mandated hash chain in scope (BOE-A-2023-24840) ✔

**Scope, verbatim from the preamble** ✔: the regulation *"se centra exclusivamente en garantizar que
los sistemas informáticos que soporten los **procesos de facturación**… cumplan el conjunto de estos
requisitos, **quedando fuera de su ámbito objetivo los procesos contables y de gestión** de
empresarios y profesionales."*

That sentence is decisive for this investigation: **Spain's legal hash-chain requirement does not
apply to the accounting ledger.** It applies to invoicing systems. It is nonetheless the best
available example of a Spanish legislature specifying *exactly* the correction mechanics that a
records system must implement:

| Ref | Requirement (verbatim where quoted) |
|---|---|
**art 8.1** ✔ | Systems must guarantee *"la integridad, conservación, accesibilidad, legibilidad, trazabilidad e **inalterabilidad** de los registros de facturación"*, and be able to transmit them to the AEAT continuously, securely, correctly, integrally, automatically, consecutively, instantaneously and authentically. |
**art 8.2.a** ✔ | *"La integridad e inalterabilidad de los registros… de forma que, una vez generados y registrados, **no puedan ser alterados sin que el sistema informático lo detecte y avise de ello**."* "Alteración" is defined to include **hiding or deleting** any originally generated record, hiding or modifying any of its data in whole or part, **or adding simulated or false records**. And: *"**Cualquier necesidad de corrección o anulación de los datos registrados deberá ser realizada mediante al menos un registro de facturación adicional posterior, de forma que se conserven inalterables los datos originalmente registrados**."* |
**art 8.2.b** ✔ | Records must be **chained** so the trail can be verified from first to last; every record correctly **dated with the moment of registration**; *"cualquier funcionalidad o mecanismo que permita alterar u ocultar el rastro de las operaciones supone un incumplimiento"*. |
**art 8.2.c** ✔ | Conservation for the LGT period, plus **accessibility and legibility**, plus a **download/dump/secure-archive procedure** exportable to external storage in a legible electronic format. |
**art 8.3** ✔ | An automatic **registro de eventos** capturing interactions, operations and incidents at the moment they occur, consultable from the system. |
**art 8.4** ✔ | Access to tax-relevant information must be dissociated from confidential non-patrimonial information. |
**art 11** ✔ | **Anulación** is done by generating an *annulment record* referencing the annulled one — not by deletion. |
**art 12** ✔ | **Hash ("huella") and electronic signature** of records, chained. |

**What this proves, narrowly:** a Spanish regulator *can* and *does* mandate a hash chain, chaining,
an event log, exportability and correction-by-later-record — **for invoicing records**. It proves
nothing about the accounting ledger, which the same instrument expressly excludes. Anyone citing
Verifactu as authority for an immutable accounting ledger is over-reading it (**and Pat_IA's hash
chain must not be justified by citing this RD**).

Other tax instruments not re-read today: **RGAT (RD 1065/2007)** on book-keeping formalities and
registro books ○; **SII (RD 596/2016)** — 4-day submission and correction by rectificative records ○.

---

## 7. What **no** source in this investigation requires

Stated explicitly, because each is commonly asserted:

| Claim | Status |
|---|---|
"IFRS requires an append-only ledger" | **No source.** IFRS is silent on ledger mechanics. |
"An immutable database is legally mandatory in Spain" | **No source for the ledger.** Mandated **for invoicing systems** (RD 1007/2023 art 8) only, and that RD excludes accounting processes. |
"A hash chain establishes accounting compliance" | **No source.** A hash chain proves *content has not changed since hashing*; it says nothing about completeness, classification, authorisation, or whether the entry was ever right. |
"ISA 230 requires the entity to keep every draft" | **Contrary**: ISA 230.A4 says superseded drafts need not be kept. |
"Segregation of duties (four-eyes) is legally required for all entries" | **No source found** imposing it generally on private companies in Spain ○. It is an **internal-control expectation** that the auditor evaluates (ISA 315.26(a)(ii)) and that Spanish criminal/mercantile liability makes prudent. |
"Audit logs must be kept for N years" | **No single N.** Retention is driven by CCo 30.1 (6 years), LGT 70.2, and — for invoicing — RD 1007/2023 art 8.2.c by reference to LGT. |

---

## 8. Conflicts between layers (identified, not reconciled)

| # | Conflict | Where it bites |
|---|---|---|
**C1** | IAS 8.42 restates only **material** errors; PGC NRV 22ª requires retrospective correction **without stating a threshold** | a small prior-period error: restate under PGC but perhaps not under IFRS → different comparatives in statutory vs consolidated accounts |
**C2** | CCo 30.1 = **6 years**; LGT 66 = **4 years**; LGT 70.2 resolves in favour of the longer **for formal obligations** | retention policy must be 6 years minimum, with a longer tail under LGT 70.3 |
**C3** | Correction-by-later-record (CCo 29.1, Verifactu 8.2.a) vs a data-protection **erasure request** for the same record ○ (GDPR art 17(3)(b) legal-obligation exemption not re-read) | needs a documented retention-overrides-erasure position → Q6 |
**C4** | IAS 8.46 excludes prior-period corrections from current P&L; a "reverse and repost in the current period" workflow puts them in current P&L | the ledger design forces an accounting error if it offers only one correction shape |
**C5** | ISA 240.49(b) needs a **complete population**; ISA 230.A4 lets the auditor discard drafts; the entity must therefore hold the complete ledger itself | the completeness obligation lands on the entity, not the auditor |
**C6** | IFRS 18 / new IAS 8 (2026) may renumber or restate the rules cited here | citation risk in filings → Q1 |

---

## 9. Source table

| Ref | Instrument | Para/art | URL | Read | Force | Applies |
|---|---|---|---|---|---|---|
IAS 8 | Accounting Policies… (verbatim in AASB 108) | 5, 41–49 | `aasb.gov.au/admin/file/content105/c9/AASB108_08-15.pdf` | ✔ | mandatory | IFRS reporters |
IAS 8 (2026) | Basis of Preparation of Financial Statements | summary only | `ifrs.org/issued-standards/list-of-standards/ias-8-...` | ○ (text ✗ login) | mandatory (from effective date ○) | IFRS reporters |
PGC | RD 1514/2007 | NRV 22ª; acct 113 | `boe.es/buscar/act.php?id=BOE-A-2007-19884` | ✔ | mandatory | Spain, single entity |
ISA 230 | Audit Documentation (ASA 230 compilation) | 7–16, A3–A4 | `standards.auasb.gov.au/asa-230-apr-2022` | ✔ | mandatory for auditor | audit engagements |
ISA 240 | Fraud (ASA 240 Oct-2025) | 48, 49, A104, A106 | `standards.auasb.gov.au/asa-240-oct-2025` | ✔ | mandatory for auditor | audit engagements |
ISA 315 | Risk identification (ASA 315) | 26(a)(ii), 26(b)-(c), 27 | `standards.auasb.gov.au/asa-315-apr-2022` | ✔ | mandatory for auditor | audit engagements |
CCo | Código de Comercio | 25, 29, 30, 31 | `boe.es/buscar/act.php?id=BOE-A-1885-6627` | ✔ | **mandatory for entity** | Spain |
LGT | Ley 58/2003 | 29.2.d, 66, 70, 200.1 | `boe.es/buscar/act.php?id=BOE-A-2003-23186` | ✔ | **mandatory for entity** | Spain |
RD 1007/2023 | Verifactu | preámbulo; 8, 11, 12 | `boe.es/buscar/act.php?id=BOE-A-2023-24840` | ✔ | mandatory | Spain, **invoicing systems only** |
NIA-ES 230 | ICAC adoption | — | not fetched | ✗ ○ | mandatory for auditor | Spain |
RGAT / SII | RD 1065/2007 / RD 596/2016 | — | not fetched | ✗ ○ | mandatory | Spain |
COSO 2013 | Internal control framework | — | not fetched | ○ | **guidance** | voluntary |

---

*Findings only. No schema, migration, code or accounting record was modified. Companion:
`ACCOUNTING_CORRECTION_REVERSAL_RULES.md`, `ACCOUNTING_AUDIT_TRAIL_REQUIREMENTS.md`,
`PAT_IA_LEDGER_COMPLIANCE_REQUIREMENTS.md`, `ACCOUNTING_STANDARDS_OPEN_QUESTIONS.md`.*
