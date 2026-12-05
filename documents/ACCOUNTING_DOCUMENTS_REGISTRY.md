# Standard Accounting Documents — Registry & Required Data

**Owner:** `cons_acc` (accounting-standards consultant, Pat herd)
**Version:** 1.0 · **Compiled:** 2026-11-27
**Scope:** US (US GAAP + IRC/IRS) · EU (Accounting Directive, VAT Directive/ViDA, Intrastat,
DAC, CSRD) · international (IFRS/IAS, OECD, ISO, EN 16931)
**Purpose:** authoritative list of every document the books must be able to produce or
receive, with the field-level data each one must carry, each field tied to a source.
**Jurisdiction variants:** US / EU / Spain are annotated in Part 11; **Iran** is a
**locked, separate namespace** — `documents/iran/` (read `documents/iran/README.md` first); it does
not modify anything in this file. A Farsi / RTL / Jalali version is planned for later.
**Companions:** `AUDIT_FORMS_REGISTRY.md` (audit forms) · `FX_TRANSLATION_RULES.md` (currency) ·
`KERNEL_TOOL_GAPS.md` (which of these 95 documents the kernel can actually post today) ·
`ADVISORY_PREPAYMENTS_PARTIAL_DELIVERY.md` (customer advances with partial deliveries — Spain) ·
**ledger-modification pack:** `ACCOUNTING_LEDGER_MODIFICATION_STANDARDS.md`,
`ACCOUNTING_CORRECTION_REVERSAL_RULES.md`, `ACCOUNTING_AUDIT_TRAIL_REQUIREMENTS.md`,
`PAT_IA_LEDGER_COMPLIANCE_REQUIREMENTS.md`, `ACCOUNTING_STANDARDS_OPEN_QUESTIONS.md`.

**Implementation status.** Coverage is a query, not a reading exercise:
`GET /api/ingest/registry/coverage` (or the `get_accounting_registry` tool) reports
per-document state. As of the M9 fill — **0 missing, 18 partial, 73 covered of 95
(90.1%)** — every document in this list has a type. See
`MILESTONE_M9_REGISTRY_FILL.md` for what each new type enforces, and
`registry-map.js` for the per-document opinion and its justification.

---

## 0. Method, sources, and honesty statement

Rules I applied while compiling this:

1. **No field is listed unless a standard, a regulation, or an official form demands it.**
   Where a field is good practice rather than mandated, it is marked `(practice)`.
2. **Primary sources only.** Everything marked ✔ below was read from the primary legal/
   official text on 2026-11-27, not from memory. Items marked ○ are cited at *topic /
   article* level only — the exact text is licensed (ASC, IAS/IFRS) or national and must be
   checked against the licensed copy / national transposition before being coded as a
   hard validation rule.
3. **Two-layer reality.** The EU *harmonises* the invoice and the annual accounts; it does
   **not** harmonise bookkeeping form, retention length, VAT return boxes, or audit filing.
   Those are national. Every "EU" row below is a floor, not a full spec.
4. **The US does not mandate a chart of accounts or a voucher format.** US GAAP governs
   *recognition/measurement/presentation*; the IRS governs *records and information
   returns*. So the US "document list" is: financial statements per ASC/Reg S-X, plus
   IRC §6001 records, plus the information-return estate.

### Verified primary sources

| Ref | Source | What was verified |
|---|---|---|
| ✔ EU-VAT | Directive 2006/112/EC, consolidated to 2025-01-01 (CELEX 02006L0112-20250101) | Art 214, 217–218, 219–226b, 227–233, 247, 250, 252, 262–266, 271, 369g |
| ✔ ViDA | Directive (EU) 2025/516 (CELEX 32025L0516) | New Art 217/218 (mandatory structured e-invoicing), Art 222/223 deadlines, Art 226(16)(17), Art 232, Art 271a/271b digital reporting, ESL abolition |
| ✔ ACC-DIR | Directive 2013/34/EU (CELEX 32013L0034) | Art 2–6, 10–14, 15–18, 19–20, 22–29, 34, 30; Annexes III, IV, V, VI (full layouts) |
| ✔ ACC-DIR-T | Commission Delegated Directive (EU) 2023/2775 (CELEX 32023L2775) | Amended size thresholds (see §4.2) |
| ✔ CSRD | Directive (EU) 2022/2464 (CELEX 32022L2464); "stop-the-clock" Directive (EU) 2025/794 | Sustainability reporting scope/timing |
| ✔ ESEF | Commission Delegated Regulation (EU) 2019/815 (CELEX 32019R0815) | XHTML + Inline XBRL annual financial report |
| ✔ EINV | Directive 2014/55/EU (CELEX 32014L0055) | European e-invoicing standard (semantic core model), syntax list, no signature requirement |
| ✔ INTRA | Regulation (EU) 2019/2152 + Implementing Regulation (EU) 2020/1197 (CELEX 32020R1197), Annex V Table 34–35 | Intrastat variables & breakdowns, T+70D |
| ✔ CbCR | Council Directive (EU) 2016/881 (CELEX 32016L0881), Annex III | Tables 1–3 field-by-field |
| ✔ DAC6 | Council Directive (EU) 2018/822 (CELEX 32018L0822) | Art 8ab(14)(a)–(h), Annex IV hallmarks |
| ✔ DAC7/DAC8 | Directives (EU) 2021/514, (EU) 2023/2226 | Platform / crypto-asset reporting scope |
| ○ P2 | Council Directive (EU) 2022/2523 (Pillar Two) + OECD GloBE Information Return schema | GIR obligation, Art 44 filing |
| ○ IFRS | IAS 1, 2, 7, 8, 10, 12, 16, 19, 21, 24, 33, 34, 36, 37; IFRS 3, 8, 9, 10, 12, 15, 16, 18 | IFRS 18 effective **1 Jan 2027** verified on ifrs.org |
| ✔ RegSX | 17 CFR Part 210 (Reg S-X), §§ 210.5-01 to 210.5-04 (govinfo, CFR-2024-title17-vol3) | Rule titles/structure |
| ✔ IRS | irs.gov form PDFs, 2026 revisions: W-9 (3/2024), 1099-NEC, 1099-MISC, 1099-K, 1096, 1042-S (2026), 8300, 941 (3/2026), 940 (2026), W-2, 1095-C (2026), 1120 (2025), 1120-S (2025), 1065 (2025), 5472, 8938 | Box-level labels read from the forms themselves |
| ✔ BOI | fincen.gov/boi, final rule 2026-08-11 | US companies exempt from BOI reporting; U.S. persons not reported |

**Not verified / explicitly out of scope here:** ASC paragraph text (paywalled), IAS/IFRS
paragraph text (licensed), national VAT-return boxes, national retention periods, national
e-invoicing mandates (IT/ES/FR/PL/DE/BE) — see §8 backlog. Do not hard-code those from
this document.

---

## 1. The document model

Accounting documents are not one list; they are six layers, each with a different legal
owner and a different failure mode if it is wrong.

| Layer | Code | What it is | Legal basis | Failure if wrong |
|---|---|---|---|---|
| 1 Evidence / commercial | `SD-*` | The paper or file that proves a business fact: order, delivery note, invoice, statement, receipt | VAT Dir. Art 226/233; IAS 2/7/21; IRC §6001 | No deduction, no audit trail |
| 2 Books of prime entry | `BE-*` | Where facts first hit the books: sales/purchase daybooks, cash book, general journal, sub-ledgers, registers | 2013/34/EU Art 6 (accrual, prudence, going concern), Art 10/13; national | Books don't reconcile; VAT return disagrees with GL |
| 3 Ledger & control | `GL-*` | GL, trial balance, reconciliations, schedules, valuation reports | Double entry (2013/34 Art 6; ASC 210/205); sub-ledger = control account | Silent drift, misstated balances |
| 4 Financial statements | `FS-*` | Statutory output: balance sheet, P&L/OCI, equity, cash flow, notes, management report, audit report | IAS 1; 2013/34 Art 4–34 + Annexes; ASC 205/210/220/230/235; Reg S-X 5 | Wrong accounts filed, director liability |
| 5 Tax & regulatory filings | `TX-*` | VAT, ESL, Intrastat, OSS, CbCR, DAC, GIR, 1099/W-2/941/1120 etc. | VAT Dir.; 2019/2152; 2016/881; 2018/822; IRC 6031–6050W, 6011 | Penalties, interest, criminal exposure |
| 6 Retention & audit trail | `RT-*` | Immutability, e-archiving, audit file (SAF-T/FEC/GoBD), audit working papers | VAT Dir. Art 233/247; IRC/Reg 1.6001-1; ISA 230; PCAOB AS 1215 | Books inadmissible, qualified opinion |

**Cardinal rule for this project:** a Layer-5 filing must be *derivable* from Layer 2–3
records without re-keying. Any tax figure that cannot be traced back to a `BE-*`/`GL-*`
record is a defect, not a workaround.

---

## 2. Master index

| ID | Document | Layer | Primary obligation | Retention (see §6) |
|---|---|---|---|---|
| SD-01 | Quotation / offer | 1 | Commercial (IFRS 15 contract negotiation, IAS 37) | 6–10 y |
| SD-02 | Sales order / customer purchase order | 1 | IFRS 15; ASC 606 | 6–10 y |
| SD-03 | Purchase order | 1 | IAS 2; ASC 330; 3-way match control | 6–10 y |
| SD-04 | Contract / framework / SOW | 1 | IFRS 15 (contract existence); ASC 606; IAS 37 | contract + 6–10 y |
| SD-05 | Delivery note / packing list / CMR / B/L / AWB | 1 | VAT (proof of dispatch/export), Incoterms 2020 | 6–10 y |
| SD-06 | Goods received note (GRN) | 1 | IAS 2; ASC 330; GRNI | 6–10 y |
| SD-07 | Material requisition / goods issue | 1 | IAS 2 (cost accumulation) | 6–10 y |
| SD-08 | Production order / completion report | 1 | IAS 2.10–12 (WIP, conversion cost) | 6–10 y |
| SD-09 | Stock count sheet / count file | 1 | IAS 2.28–33 (count procedures), ASC 330 | 6–10 y |
| SD-10 | Inventory adjustment / scrap / shrinkage note | 1 | IAS 2.33–34, ASC 330-10-35 | 6–10 y |
| SD-11 | Customs declaration (SAD) + import documents | 1 | UCC (Reg 952/2013); VAT Dir. Art 178(e) | 6–10 y |
| SD-12 | Certificate of origin / EUR.1 / supplier origin declaration | 1 | UCC; preferential origin rules | 6–10 y |
| SD-13 | Bank statement (camt.053 / MT940) + advice | 1 | IAS 7.45; bank rec control | 6–10 y |
| SD-14 | Payment instruction / remittance advice | 1 | IAS 7; ISO 20022; SEPA Reg 260/2012 | 6–10 y |
| SD-15 | Expense claim + receipts | 1 | IRC §162 substantiation (Reg 1.274-5T); VAT input | 6–10 y |
| SD-16 | Petty cash voucher | 1 | 2013/34 Art 6; internal control | 6–10 y |
| SD-17 | Payroll input (timesheets, contracts, changes) | 1 | Employment/tax law; ASC 710/712/715 | 6–10 y |
| SD-18 | Payslip / payroll register extract | 1 | National employment law; IRC 6051 | 6–10 y |
| SD-19 | Fixed-asset capitalisation / disposal / transfer form | 1 | IAS 16.7–14, 67–72; ASC 360 | asset life + 6–10 y |
| SD-20 | Physical verification / impairment assessment memo | 1 | IAS 36; ASC 360-10-35 | 6–10 y |
| SD-21 | Board resolution / minutes / approval record | 1 | Governance; ASC 450 (assertion of intent) | permanent |
| SD-22 | Sales invoice (VAT invoice) | 1/2 | **VAT Dir. Art 226** (mandatory content) | 6–10 y |
| SD-23 | Correction invoice (credit/debit note) | 1/2 | VAT Dir. Art 219, ViDA Art 226(16) | 6–10 y |
| SD-24 | Self-billed invoice | 1/2 | VAT Dir. Art 224, 226(10a) | 6–10 y |
| SD-25 | Summary (periodic) invoice | 1/2 | VAT Dir. Art 223 | 6–10 y |
| SD-26 | Simplified invoice | 1/2 | VAT Dir. Art 220a, 226b, 238 | 6–10 y |
| SD-27 | Purchase invoice (incoming) | 1/2 | IAS 2; 3-way match; VAT Art 178 | 6–10 y |
| SD-28 | Structured e-invoice (EN 16931 / Peppol BIS / national) | 1/2 | Dir. 2014/55/EU; ViDA Art 218 (from 2030) | 6–10 y |
| SD-29 | Statement of account / dunning / reminder | 1 | IAS 7; IFRS 9 credit evidence | 6–10 y |
| SD-30 | Intercompany invoice / recharge / IC agreement | 1 | IAS 24; Art 9 OECD MTC; 2013/34 Art 17(1)(r) | 6–10 y |
| BE-01 | Sales daybook / VAT output register | 2 | 2013/34 Art 6; VAT Dir. Art 250 | 6–10 y |
| BE-02 | Purchase daybook / VAT input register | 2 | 2013/34 Art 6; VAT Dir. Art 250 | 6–10 y |
| BE-03 | Cash book / bank book | 2 | 2013/34 Art 6 | 6–10 y |
| BE-04 | General journal (journal vouchers) | 2 | Double entry | 6–10 y |
| BE-05 | Sales returns / credit-note register | 2 | VAT Art 90, 219 | 6–10 y |
| BE-06 | Inventory movement register / stock ledger | 2 | IAS 2.6, 10–27; ASC 330 | 6–10 y |
| BE-07 | Fixed-asset register | 2 | IAS 16.73(d); ASC 360-10-50 | life + 6–10 y |
| BE-08 | Payroll journal | 2 | ASC 710; national | 6–40 y (varies) |
| BE-09 | AR sub-ledger + aging | 2/3 | IFRS 9 (ECL), ASC 326 | 6–10 y |
| BE-10 | AP sub-ledger + aging | 2/3 | IAS 37 / IAS 1.60; ASC 405 | 6–10 y |
| BE-11 | GRNI / accruals register | 2/3 | IAS 2; matching principle | 6–10 y |
| BE-12 | Revenue contract register + contract asset/liability roll-forward | 2/3 | **IFRS 15.113–118; ASC 606-10-50** | contract + 6–10 y |
| BE-13 | Lease register | 2/3 | **IFRS 16.51–60; ASC 842-20-50** | lease + 6–10 y |
| BE-14 | FX revaluation register | 2/3 | IAS 21.23–30, 39; ASC 830 | 6–10 y |
| GL-16 | **FX boundary register** (recognition / settlement / closing / presentation / tax, per rate type and source) | 3 | **FX-1** in `FX_TRANSLATION_RULES.md`; IAS 21.21–23, 38–43; PGC NRV 11ª; ASC 830-20/30; IRC §985–§988 | 6–10 y |
| BE-15 | Tax register (current + deferred tax computation) | 2/3 | IAS 12.80–81; ASC 740-10-50 | 6–10 y |
| GL-01 | General ledger + chart of accounts | 3 | 2013/34 Art 6; ASC 210 | 6–10 y |
| GL-02 | Trial balance | 3 | Double entry | 6–10 y |
| GL-03 | Sub-ledger ↔ control account reconciliation | 3 | Project rule 4 (cons_acc) | 6–10 y |
| GL-04 | Bank reconciliation statement | 3 | IAS 7.45; SOX/internal control | 6–10 y |
| GL-05 | Intercompany reconciliation + elimination file | 3 | IAS 24; 2013/34 Art 29 | 6–10 y |
| GL-06 | VAT reconciliation (return ↔ GL) | 3 | VAT Dir. Art 250; control | 6–10 y |
| GL-07 | Inventory valuation report + COGS bridge | 3 | **IAS 2.36; ASC 330-10-50** | 6–10 y |
| GL-08 | Depreciation run / schedule | 3 | IAS 16.73; ASC 360-10-50 | 6–10 y |
| GL-09 | Impairment test file | 3 | **IAS 36.126–133; ASC 360-10-35** | 6–10 y |
| GL-10 | ECL / bad-debt provision file | 3 | **IFRS 9.35A–35N; ASC 326-20-50** | 6–10 y |
| GL-11 | Provision / warranty / restructuring file | 3 | **IAS 37.84–92; ASC 450-20-50** | 6–10 y |
| GL-12 | Consolidation worksheet / group reporting pack | 3 | IFRS 10; 2013/34 Art 22–29 | 6–10 y |
| GL-13 | Closing checklist + journal approval matrix | 3 | ISA 230; SOX 404 | 6–10 y |
| FS-01 | Statement of financial position | 4 | IAS 1.54; 2013/34 Annex III/IV; Reg S-X 210.5-02 | 10 y / permanent |
| FS-02 | Statement of profit or loss (+ OCI) | 4 | IAS 1.81A–105; 2013/34 Annex V/VI; Reg S-X 210.5-03 | 10 y |
| FS-03 | Statement of changes in equity | 4 | IAS 1.106–110 | 10 y |
| FS-04 | Statement of cash flows | 4 | **IAS 7.10–17, 31–35, 43–45**; ASC 230 | 10 y |
| FS-05 | Notes (accounting policies + disclosures) | 4 | IAS 1.112–138; 2013/34 Art 16–18; ASC 235 | 10 y |
| FS-06 | Management report / MD&A | 4 | **2013/34 Art 19–20**; Reg S-K 303 | 10 y |
| FS-07 | Sustainability statement (ESRS) | 4 | CSRD 2022/2464 + Del. Reg 2023/2772 | 10 y |
| FS-08 | Audit report + management representation letter | 4 | **2013/34 Art 34**; ISA 700/701/705/706; ISA 580 | 10 y |
| FS-09 | Structured electronic report (ESEF iXBRL / US XBRL) | 4 | Reg 2019/815; Reg S-T | 10 y |
| FS-10 | Published/filed annual report + tax return schedules | 4/5 | 2013/34 Art 30; SEC 10-K; Form 1120 Sch M-3, 1125-A | 10 y / permanent |
| TX-EU-01 | VAT return | 5 | VAT Dir. **Art 250**, 252 | 6–10 y |
| TX-EU-02 | EC Sales List / recapitulative statement | 5 | VAT Dir. **Art 262–264** (abolished by ViDA from 2030) | 6–10 y |
| TX-EU-03 | Intrastat declaration | 5 | Reg. 2019/2152 + 2020/1197 Annex V | 4 y (typical) |
| TX-EU-04 | OSS / IOSS return | 5 | VAT Dir. **Art 369g** (and 369 sections) | 6–10 y |
| TX-EU-05 | Import VAT / customs entry support | 5 | VAT Dir. Art 178(e); UCC | 6–10 y |
| TX-EU-06 | VAT refund claim (cross-border) | 5 | Dir. 2008/9/EC; Art 170 | 6–10 y |
| TX-EU-07 | Country-by-Country Report | 5 | **Dir. 2016/881 Annex III Tables 1–3** | 6 y |
| TX-EU-08 | DAC6 reportable-arrangement disclosure | 5 | **Dir. 2018/822 Art 8ab(14)** | 6 y |
| TX-EU-09 | DAC7 / DAC8 platform & crypto reports | 5 | Dir. 2021/514; 2023/2226 | 6 y |
| TX-EU-10 | GloBE Information Return (Pillar Two) | 5 | Dir. 2022/2523 Art 44; OECD GIR schema | 6 y |
| TX-EU-11 | SAF-T / FEC / GoBD audit file | 5/6 | OECD SAF-T; FR LPF Art A47 A-1; DE GoBD | 6–10 y |
| TX-US-01 | W-9 / W-8BEN / W-8BEN-E / W-8ECI | 5 | IRC 1441–1446, 3406; chapter 3/4 | 4 y after filing |
| TX-US-02 | 1099-NEC / 1099-MISC / 1099-K / 1099-INT / -DIV / -B / -R / -S | 5 | IRC 6041, 6041A, 6050W, 6042, 6045 | 4 y |
| TX-US-03 | 1096 transmittal / e-file confirmation (FIRE) | 5 | IRC 6011; Pub 1220 | 4 y |
| TX-US-04 | 1042 / 1042-S / 1042-T | 5 | IRC 1441, 1461; chapter 3 | 4 y |
| TX-US-05 | 945 / 940 / 941 / state UI & withholding | 5 | IRC 31, 3301, 3402 | 4 y |
| TX-US-06 | W-2 / W-3 (and state copies) | 5 | IRC 6051; SSA | 4 y |
| TX-US-07 | 1095-C / 1094-C (ACA) | 5 | IRC 6055/6056 | 4 y |
| TX-US-08 | 8300 (cash > $10k) | 5 | IRC 6050I; 31 CFR 1010.330 | 5 y |
| TX-US-09 | 1120 / 1120-S / 1065 (+ K-1, 1125-A, 4562, 4797, M-1/M-2/M-3) | 5 | IRC 6012, 6031, 6037 | 3 y from filing (7 y practical) |
| TX-US-10 | 5472 / 8938 / FBAR (FinCEN 114) | 5 | IRC 6038A, 6038D; 31 CFR 1010.350 | 4–6 y |
| TX-US-11 | 8804 / 8805 / 8288 / 8288-A (withholding returns) | 5 | IRC 1446, 1445 | 4 y |
| TX-US-12 | State sales/use, franchise, property, annual report | 5 | State statutes | varies (3–4 y) |
| TX-US-13 | Form 6166 residency certification / treaty forms | 5 | IRC 6103? (per treaty) | 4 y |
| RT-01 | Immutable journal + hash chain | 6 | Project rules 2–3; ISA 230 | 6–10 y |
| RT-02 | Audit working papers / engagement file | 6 | ISA 230.14–A21; PCAOB AS 1215 | 5 y (ISA) / 7 y (PCAOB) |
| RT-03 | E-archive (format, legibility, retrievability) | 6 | VAT Dir. Art 233.1, 247; GoBD | 6–10 y |

---

## 3. Layer 1–2: source and prime-entry documents, field by field

Format: `field (source)`; `(practice)` = not mandated, needed for control.

### 3.1 SD-22 Sales invoice — the only fully harmonised document in the EU

Mandatory content, **VAT Directive Art 226**, with the 2026 ViDA additions:

| # | Field | Source |
|---|---|---|
| 1 | Date of issue | Art 226(1) |
| 2 | Sequential number, one or more series, unique | Art 226(2) |
| 3 | Supplier VAT ID | Art 226(3) |
| 4 | Customer VAT ID (reverse charge / intra-EU supply) | Art 226(4) |
| 5 | Full name and address of supplier **and** customer | Art 226(5) |
| 6 | Quantity and nature of goods / extent and nature of services | Art 226(6) |
| 7 | Date of supply/completion (if different from issue date); date of payment on account | Art 226(7) |
| 7a | Mention "Cash accounting" (where Art 66(b) applies) | Art 226(7a) |
| 8 | Taxable amount per VAT rate or per exemption; unit price **excl.** VAT; discounts/rebates not in unit price | Art 226(8) |
| 9 | VAT rate applied | Art 226(9) |
| 10 | VAT amount payable | Art 226(10) |
| 10a | Mention "Self-billing" (customer issues the invoice) | Art 226(10a) |
| 11 | Exemption reference (Art 131–165) or equivalent national provision | Art 226(11) |
| 11a | Mention "Reverse charge" (+ "triangular transaction" where Art 197 applies) | Art 226(11a) as replaced by ViDA |
| 12 | New means of transport: the Art 2(2)(b) characteristics | Art 226(12) |
| 13 | "Margin scheme — Travel agents" | Art 226(13) |
| 14 | "Margin scheme — Second-hand goods / Works of art / Collector's items and antiques" | Art 226(14) |
| 15 | Tax representative's VAT ID + name + address (Art 204) | Art 226(15) |
| 16 | **Corrective invoice: number of the invoice corrected** | Art 226(16), added by ViDA (from 2027/2030 per Art 5 timetable) |
| 17 | **Supplier's bank account(s) / virtual account identifiers for payment** | Art 226(17), added by ViDA |

Non-VAT content mandated elsewhere:

| Field | Source |
|---|---|
| Currency of the invoice; VAT amount also in national currency | Art 230 |
| No signature may be required | Art 229 |
| Authenticity, integrity, legibility preserved until end of storage period | Art 233(1) |
| Language may be required by the MS | Art 231 |
| Invoice issued by 15th of following month (intra-EU / reverse charge); ViDA: **10 days** | Art 222 (as amended 2025/516) |

Content required by **EN 16931** (semantic model, Dir. 2014/55/EU Art 2 + Art 6) — this is
the field set to code if the invoice must be machine-readable:

- **Process/identity:** specification identifier, invoice number, issue date, invoice type
  code (380 invoice, 381 credit note, 384 corrected, 389 self-billed), currency, VAT
  accounting currency + FX rate, business process type, profile, note.
- **References:** purchase order ref, sales order ref, contract ref, receiving advice ref,
  despatch advice ref, tender/lot ref, project ref, buyer reference, preceding invoice
  reference (+ issue date), originating order reference.
- **Seller / Buyer:** name, trading name, identifier (VAT ID / tax ID / legal registration
  ID), postal address (street, city, post code, country subdivision, country), contact
  (name, phone, email), legal form.
- **Payee / Seller tax representative:** name, VAT ID, address.
- **Delivery:** delivery date or period, deliver-to party + location, deliver-to identifier.
- **Payment:** payment terms (description + net due date), payment means code (UNTDID 4461),
  payment ID/account (IBAN), payment mandate reference, prepayment date/amount, credit
  transfer / direct debit flags.
- **Allowances & charges** (document level and line level): amount, base amount, base
  quantity, percentage, reason code, reason text, VAT category/rate.
- **Tax:** per VAT category: taxable base, category code (S standard, Z zero, E exempt,
  AE reverse charge, K intra-EU, G export, O out of scope, L IGIC, M IPSI), rate,
  exemption reason code/text, tax scheme.
- **Totals:** sum of line net amounts, allowance/charge total, tax-exclusive total,
  tax breakdown, tax-inclusive total, prepaid amount, rounding amount, amount due for
  payment, paid amount.
- **Lines:** identifier, note, object identifier (article/item), description, quantity +
  unit code (UN/ECE Rec 20), net price + price base quantity + base quantity unit, gross
  price, price discount, line net amount, item classification identifiers (CPV, HS/CN,
  GTIN), origin country, order line reference, buyer accounting reference, period,
  allowance/charge, VAT category/rate.
- **Supporting documents:** external document reference (despatch advice, receipt).
- **Payment reconciliation:** remittance information (ISO 11649 structured reference).

Accounting content on top (not VAT):

| Field | Source |
|---|---|
| Functional-currency amount + FX rate and rate date | IAS 21.21–22; ASC 830-30 |
| Performance obligation / revenue contract reference | IFRS 15.22–30, 113–118; ASC 606-10-50 |
| Revenue category for disaggregation (product/geography/timing) | IFRS 15.114–115; ASC 606-10-50-5 |
| Cost center / profit center / segment | IFRS 8.22; (practice) |
| Incoterm + named place | Incoterms 2020 (ICC) |
| Customer PO number and date | (practice; required for 3-way/4-way match) |
| Credit terms (IAS 7.45); early-settlement discount | (practice) |

Reject-on-post conditions (deterministic validation): duplicate `(supplier VAT ID,
invoice number)`; tax point outside open period; arithmetic mismatch; VAT amount ≠
base × rate ± rounding; missing VAT ID where reverse charge is asserted; invoice currency
not ISO 4217; EN 16931 business rules BR-01…BR-CO-* failing.

### 3.2 SD-23 Correction invoice (credit / debit note)

Same as SD-22 **plus**: reference to the corrected invoice number and date (Art 226(16)
ViDA; Art 219 "documents treated as invoices" must reference the initial invoice
unambiguously, Art 226b(e)), reason code (return, price correction, discount, cancellation,
VAT adjustment under Art 90), corrected amounts per base, and reversal linkage in the
ledger (never an UPDATE — post a new event, project rule 3).

### 3.3 SD-24 Self-billed invoice

Art 224 + 226(10a). Fields: supplier (as "issuer") name/VAT ID, issuer (customer) VAT ID
and mandate reference, plus explicit "Self-billing" mention and the prior-agreement
reference. Retain the acceptance procedure evidence (Art 224 requires an acceptance
procedure per invoice).

### 3.4 SD-25 Summary invoice / SD-26 Simplified invoice

- Summary (Art 223): same content as SD-22, aggregated; every constituent supply must
  fall in the same calendar month; ViDA: issued within 10 days of month end.
- Simplified (Art 226b, allowed under Art 220a/238 up to EUR 400 or where practice makes
  full invoicing difficult): (a) issue date; (b) supplier identification; (c) type of
  goods/services; (d) VAT amount payable or data to compute it; (e) for documents treated
  as invoices, the specific reference to the initial invoice and the details amended.

### 3.5 SD-27 Purchase invoice (incoming)

Everything in SD-22 (as the supplier must have sent it) **plus** the receiving side:

| Field | Source / purpose |
|---|---|
| Supplier legal name, VAT ID / tax ID, country, address | Art 226(3)(5); W-9/W-8 for US |
| Supplier invoice number + date, received date, scan ID | Art 226(1)(2); audit trail |
| PO number / line references | 3-way match |
| GRN number(s) + received quantities | IAS 2; GRNI clearing |
| Match status, tolerance result, variance amount (price/qty) | GRNI + PPV control |
| Tax point, reverse-charge flag, import VAT + customs declaration number | Art 226(11a), 178(e) |
| Withholding-tax fields (rate, base, amount) | IRC 1441/1446; national WHT |
| US: payee TIN, TIN match result, 1099 reportable flag + box + amount, backup-withholding flag | IRC 3406, 6041 |
| Payment terms, due date, early-pay discount terms | IAS 7.45; (practice) |
| IBAN / BIC and bank-detail-change verification | (practice; fraud control) |
| Incoterm + place, freight/duty/insurance split (capitalisable vs expense) | IAS 2.11; ASC 330-10-30 |
| Non-recoverable VAT treatment (cost vs capitalisable) | IAS 2.11, IAS 16.16 |
| Approval chain (who, when, limit) | SOX 404; ISA 240 |

### 3.6 SD-28 Structured e-invoice

- Legally an invoice only if issued/transmitted/received in a **structured electronic
  format allowing automated processing** — ViDA Art 217 definition; a PDF image is not an
  e-invoice (Dir. 2014/55/EU recital + Art 2(1)).
- Must comply with **EN 16931-1** and a syntax on the published list (UBL, CII, UN/CEFACT);
  from **1 July 2030** intra-EU B2B invoices must be e-invoices under Art 218 (ViDA),
  containing at minimum the data reported under Art 271b.
- No electronic signature may be *required* (Dir. 2014/55/EU; Art 233 lets the taxable
  person choose business controls / e-signature / EDI).
- Store the original structured file and, where hybrid, the human-readable part.

### 3.7 SD-13/14 Bank statement & payment

Bank statement (ISO 20022 `camt.053` / legacy MT940): account IBAN + currency, statement
number, sequence, opening and closing balance with C/D indicator, booking date, value date,
amount + direction, bank transaction code, counterparty name/IBAN/BIC, remittance
information, end-to-end ID, charges, FX details.

Payment instruction (ISO 20022 `pain.001` / SEPA per Reg. 260/2012): debtor name/IBAN/BIC,
instruction ID, end-to-end ID, amount + currency, requested execution date, creditor
name/IBAN/BIC, charge bearer, purpose code, structured remittance reference (ISO 11649),
ultimate debtor/creditor, and the accounting side: **what it settles** (invoice list),
discount taken, WHT withheld, FX rate and value date (IAS 21.21–23: monetary items
translated at the transaction date rate).

### 3.8 SD-06 Goods received note

Item + description, ordered qty, received qty, UoM, PO + line ref, supplier, receipt date,
warehouse/location, batch/lot/serial, expiry, condition/damage code, unit cost + currency,
customs/import reference, packing-list / B/L reference, QC hold status, receiver ID.
Ledger effect: `Dr 1200 / Cr 2100 GRNI` at receipt (project mapping table). IAS 2.10:
cost of purchase includes duties, non-recoverable taxes, transport, handling.

### 3.9 SD-09/10 Stock count and adjustment

Count ID and scope, count date/time and cutoff, warehouse/location, item, UoM, system
quantity, counted quantity, variance, reason code (shrinkage, damage, scrap, error),
counter and approver, cost at cutoff and resulting valuation effect. IAS 2.33–34: write
down to NRV is a separate, documented decision; ASC 330-10-35 same.

### 3.10 SD-19 Fixed asset register record

Asset ID, description, asset class, location, custodian, supplier + invoice ref,
acquisition date, in-service date, cost build-up (purchase price, import duties,
non-recoverable taxes, directly attributable labour, site preparation, borrowing costs
eligible under IAS 23), residual value, useful life, depreciation method, component
breakdown, accumulated depreciation, NBV, revaluation (date, index/market evidence,
surplus to OCI, deferred tax), impairment (date, CGU, recoverable amount = higher of FVLCD
and VIU, loss), disposal (date, proceeds, gain/loss, VAT), tax attributes (US: MACRS
class/life, §179, bonus depreciation).

### 3.11 BE-12 Revenue contract register (the most-missed document in ERPs)

Per IFRS 15.113–118 / ASC 606-10-50: contract ID and parties, date and duration,
distinct performance obligations, transaction price and variable consideration (with
constraint), allocation by standalone selling price, satisfaction method (point in time
vs over time + progress measure), contract asset / contract liability balances and
movements, deferred revenue roll-forward, remaining performance obligations, returns /
refunds / warranties, significant financing component, principal-vs-agent conclusion,
disaggregation of revenue, and the closing/disclosure assertions.

### 3.12 BE-13 Lease register

IFRS 16.51–60 / ASC 842: lease ID, lessor, asset class, commencement date, term including
extension/termination options and the assessment thereof, fixed vs variable payments,
discount rate (IBR derivation), initial lease liability, ROU asset and its depreciation,
interest expense, remeasurement triggers (index change, residual guarantees, purchase
options), short-term/low-value exemptions, maturity analysis by year and total
undiscounted cash flows, sale-and-leaseback treatment.

### 3.13 BE-01/BE-02 VAT registers

Every VAT-bearing line must carry: document type and number, issue date, **tax point**
(chargeable event), counterparty name + VAT ID + country, taxable base per rate, rate,
VAT amount, VAT category code, exemption/reverse-charge reference, deduction right
(full / partial pro-rata percentage), period, currency + FX rate, and the link to the
ledger entry. Without tax point and category, the return cannot be rebuilt and the ESL
cannot be generated (Art 264(2): values go in the period in which VAT became chargeable).

### 3.14 BE-14 FX revaluation register

Monetary item identification (IAS 21.16, 23), original amount + rate, closing rate
(IAS 21.39, spot at reporting date), retranslation difference, destination (P&L vs OCI for
net-investment hedge / foreign operation), and the register of non-monetary items that must
**not** be retranslated (IAS 21.23(b), 25).

### 3.15 GL-03 the reconciliation set (project rule 4)

Every sub-ledger must reconcile to its control account continuously, not at period end:
AR sub-ledger vs `1100`; AP vs `2000`; GRNI vs `2100`; inventory register vs
`1200+1210+1220`; FA register vs `1xxx` cost and accumulated depreciation; payroll
liability vs statutory accounts; VAT registers vs `2200/2300` and vs the filed return;
bank ledger vs bank statement. Each reconciliation is a document with: as-of timestamp,
both sides, difference, aged items, owner, sign-off.

---

## 4. Layer 4: financial statements — required composition and line items

### 4.1 The international baseline (IFRS)

IAS 1.10 — a complete set comprises: (a) statement of financial position; (b) statement(s)
of profit or loss and OCI; (c) statement of changes in equity; (d) statement of cash flows;
(e) notes comprising material accounting policy information and other explanatory
information; (f) comparative information for the preceding period; (g) (where applicable)
a statement of financial position as at the beginning of the preceding period on
retrospective restatement.

Minimum line items on the face (IAS 1.54): PP&E · investment property · intangible assets ·
financial assets · investments accounted for by the equity method · biological assets ·
inventories · trade and other receivables · cash and cash equivalents · total assets
classified as held for sale · trade and other payables · provisions · financial liabilities ·
current tax liabilities · deferred tax liabilities · liabilities in disposal groups ·
non-controlling interests · issued capital and reserves attributable to owners.
P&L: revenue · gains/losses on derecognition of financial assets at amortised cost ·
finance costs · share of profit/loss of associates and JVs · tax expense ·
single amount for discontinued operations · profit or loss. OCI (IAS 1.82A): items that
will not be reclassified to P&L vs items that will.

Statement of cash flows (IAS 7): three activities (operating — direct or indirect,
investing, financing), interest and dividends disclosed separately with consistent
classification, taxes on income as operating unless specifically identifiable, non-cash
transactions excluded, and the components of cash and cash equivalents reconciled
(IAS 7.45).

Notes (IAS 1.117–138): basis of preparation and compliance statement; material accounting
policy information; significant judgements and estimation uncertainty; capital management;
puttable instruments; dividends; and the standard-specific disclosures — IAS 2.36 (inventory
carrying amounts by class, write-downs, reversals, inventory pledged), IAS 16.73, IAS 36.126,
IAS 37.84–92, IAS 12.79–88, IAS 19.120+, IAS 21, IAS 24, IFRS 8.22+, IFRS 9 (credit risk,
ECL), IFRS 15.113–118, IFRS 16.51–60, IFRS 12, IAS 33 (EPS), IFRS 3 (business combinations).

**IFRS 18 (effective 1 January 2027)** restructures the P&L into operating / investing /
financing categories with mandatory subtotals, requires management-defined performance
measures (MPMs) to be disclosed and reconciled, and tightens aggregation/disaggregation
rules. Build FS-02 so that the category split is a dimension, not a hard-coded layout.

### 4.2 EU statutory annual accounts (Directive 2013/34/EU)

Size classes (Art 3, thresholds as amended by Del. Dir. (EU) 2023/2775, applicable to
financial years from 1 Jan 2024) — must not exceed **two of three**:

| Class | Balance sheet total | Net turnover | Employees |
|---|---|---|---|
| Micro | ≤ EUR 450 000 | ≤ EUR 900 000 | ≤ 10 |
| Small | ≤ EUR 5 000 000 | ≤ EUR 10 000 000 | ≤ 50 |
| Medium | ≤ EUR 25 000 000 | ≤ EUR 50 000 000 | ≤ 250 |
| Large | above medium | above medium | > 250 |

Required documents per class:

| Document | Micro | Small | Medium | Large / PIE | Source |
|---|---|---|---|---|---|
| Balance sheet | abridged (Art 14) | abridged (Art 14) | full (Annex III/IV) | full | Art 4–5, 10–14 |
| P&L | may be exempt in some MS | abridged (gross profit) | full (Annex V/VI) | full | Art 13–14 |
| Notes | limited | Art 16 | Art 16+17 | Art 16+17+18 | Art 15–18 |
| Management report | MS may exempt | MS may exempt | required | required | Art 19 |
| Corporate governance statement | — | — | — | PIE | Art 20 |
| Sustainability statement (ESRS) | — | — | — | large + listed SMEs (as phased by CSRD/2025/794) | Dir. 2022/2464 |
| Statutory audit | — | — | — | required | Art 34 / Dir. 2006/43/EC |
| Publication (filing) | required | required | required | required | Art 30 |

Mandatory balance-sheet layout (Annex III, horizontal) — code this as the EU chart skeleton:

```
ASSETS
A. Subscribed capital unpaid
B. Formation expenses
C. Fixed assets   I. Intangible (development costs, concessions/patents/licences,
                     goodwill, payments on account)
                  II. Tangible (land & buildings, plant & machinery, other fixtures/
                     fittings/tools, payments on account & assets under construction)
                  III. Financial (shares in affiliates, loans to affiliates,
                     participating interests, loans to participating undertakings,
                     investments held as fixed assets, other loans)
D. Current assets I. Stocks (raw materials & consumables, WIP, finished goods & goods
                     for resale, payments on account)
                  II. Debtors (trade; owed by affiliates; owed by participating
                     undertakings; other; called-up capital unpaid; prepayments &
                     accrued income) — >1 year shown separately per item
                  III. Investments (shares in affiliates, own shares, other)
                  IV. Cash at bank and in hand
E. Prepayments and accrued income
CAPITAL, RESERVES AND LIABILITIES
A. Capital and reserves  I. Subscribed capital · II. Share premium · III. Revaluation
     reserve · IV. Reserves (legal, own shares, articles, other incl. fair value) ·
     V. Profit or loss brought forward · VI. Profit or loss for the financial year
B. Provisions  1. pensions · 2. taxation · 3. other
C. Creditors   (split due ≤1 year / >1 year for each item)
     1. debenture loans (convertible shown separately) · 2. credit institutions ·
     3. payments received on account of orders · 4. trade creditors · 5. bills of
     exchange payable · 6. owed to affiliates · 7. owed to participating undertakings ·
     8. other creditors incl. tax and social security · 9. accruals and deferred income
D. Accruals and deferred income
```

Mandatory P&L layouts — Annex V (by nature): 1 net turnover · 2 variation in stocks of FG
and WIP · 3 own work capitalised · 4 other operating income · 5a raw materials and
consumables · 5b other external expenses · 6 staff costs (6a wages and salaries, 6b social
security with pensions separately) · 7a value adjustments on formation expenses and
tangible/intangible fixed assets · 7b value adjustments on current assets (excess over
normal) · 8 other operating expenses · 9 income from participating interests · 10 income
from other investments and loans forming part of fixed assets · 11 other interest
receivable and similar income · 12 value adjustments on financial assets and current-asset
investments · 13 interest payable and similar expenses · 14 tax on profit or loss ·
15 profit or loss after taxation · 16 other taxes not shown above · 17 profit or loss for
the financial year.
Annex VI (by function): 1 net turnover · 2 cost of sales · 3 gross profit/loss ·
4 distribution costs · 5 administrative expenses · 6 other operating income · 7–11 as
above · 12 tax · 13 profit after tax · 14 other taxes · 15 profit or loss for the year.

Notes — Art 16 (all undertakings): accounting policies; revaluation table (movements in
revaluation reserve + carrying amount had assets not been revalued); fair-value disclosures
(model assumptions, per-category fair value and P&L/reserve split, derivatives by class,
fair-value reserve movements); total amount of commitments/guarantees/contingencies off
balance sheet + nature of security; advances and credits to board members with rates and
conditions; exceptional items by amount and nature; amounts due after >5 years and debts
covered by security; **average number of employees**.
Art 17 (medium/large/PIE): movements in fixed-asset items, commitments, financial
instruments, shareholdings, own shares, and related-party transactions including
off-balance arrangements (nature and business purpose) — this is the European
IAS 24 counterpart.
Art 18 (large/PIE): net turnover by activity and geographical market; auditor fees split
(audit / other assurance / tax advisory / other non-audit).

Management report — Art 19: fair review of development and performance and position,
principal risks and uncertainties, financial and (where appropriate) non-financial KPIs
incl. environmental and employee matters, likely future development, R&D activity, own-share
acquisitions (Art 24(2) Dir. 2012/30/EU), existence of branches, financial risk management
objectives and policies (price, credit, liquidity, cash-flow risk). The non-financial part
is superseded in scope by the CSRD/ESRS statement (FS-07).

Consolidated accounts — Art 22–29 (control, uniform layout, full consolidation,
proportional/equity per MS options, consolidation notes, consolidated management report),
plus IFRS 10/12 where IFRS as adopted by the EU (Reg. 1606/2002) is applied by a listed
group.

Audit — Art 34: statutory auditor/audit firm opinion on whether the annual accounts give a
true and fair view and comply; opinion on the management report's consistency and on the
corporate-governance statement; signed and dated by the engagement partner.

Publication — Art 30 + ESEF (Reg. 2019/815): the annual financial report of listed issuers
must be published as a single XHTML document with the primary statements tagged in Inline
XBRL per the ESEF taxonomy.

### 4.3 US baseline

Private (non-issuer) — no prescribed form, but the ASC presentation architecture is
effectively mandatory: ASC 205-10-45 (statement of financial position, income statement,
comprehensive income, cash flows, changes in equity, notes), ASC 210 (classification),
ASC 220 (OCI), ASC 230 (cash flows, three activities, gross vs net), ASC 235 (accounting
policies), ASC 250 (changes/errors), ASC 260 (EPS), ASC 280 (segments), plus topic-level
disclosures: ASC 326 (CECL), 330 (inventory: major classes, measurement basis, write-downs),
350/360 (intangibles, PP&E, depreciation methods, impairment), 410/420/450 (contingencies),
606 (revenue disaggregation, contract balances, remaining performance obligations),
718 (share-based payment), 740 (income taxes: rate reconciliation, DTAs/DTLs, uncertain
positions), 805 (business combinations), 815/820 (derivatives, fair value hierarchy),
842 (leases: maturity analysis, weighted-average term and discount rate), 850 (related
parties).

Issuers (SEC registrants) — Reg S-X governs the documents:
- **§ 210.5-02 Balance sheets** — asset/liability captions, >5% rule, allowance accounts
  shown separately, inventories stated with basis of valuation, PPE at cost with
  accumulated depreciation.
- **§ 210.5-03 Statements of comprehensive income** — net sales/gross revenue, cost of
  goods sold, SG&A, other income, interest, income taxes, discontinued operations, EPS.
- **§ 210.5-04 What schedules are to be filed** — valuation/reserves, accumulated
  depreciation and amortisation, guaranteed debt, etc.
- Reg S-K Item 303 (MD&A), Articles 3 (general), 8 (financial statements for acquisitions),
  11 (pro forma); Reg S-T for XBRL; Form 10-K/10-Q/8-K; SOX 404 internal-control assertion
  with PCAOB AS 2201 audit; financial statement schedules; audit committee report.
- Accelerated/foreign private issuers: 20-F/40-F; IFRS permitted for FPIs without
  reconciliation.

### 4.4 FS document specification (what each statement must be able to emit)

Every FS document must carry, independent of layout: reporting entity + consolidation
scope; reporting period and comparatives; currency and presentation precision; going-concern
conclusion and supporting assessment; basis of preparation (IFRS as adopted by the EU / US
GAAP / local GAAP); material accounting policies; the line items above; segment and
geography dimension; related-party dimension; and the linkage (document ID) to the GL
extract that produced it. Without that linkage the FS cannot be audited under ISA 230.

---

## 5. Layer 5: tax and regulatory filings

### 5.1 EU

**TX-EU-01 VAT return.** Art 250: the return must set out "all the data needed to calculate
the VAT which has become chargeable, the amount of VAT deductible and the net amount of VAT
payable or creditable", after deduction of any credit carried forward. Field set to store
(independent of national boxes): VAT ID; tax period; output tax by rate; zero-rated/exempt
turnover; intra-EU supplies of goods and of services; domestic reverse-charge supplies;
distance sales; intra-EU acquisitions; import VAT; domestic input VAT; input VAT on
imports; non-deductible VAT; partial-deduction coefficient (pro-rata, Art 173–175);
adjustments to prior periods (Art 90, 184–186); accepted credit notes; total due /
reclaimable; bank details. Period: monthly, bi-monthly or quarterly per MS (Art 252),
deadline ≤ 2 months after period end.

**TX-EU-02 EC Sales List / recapitulative statement.** Art 264(1), verified:
(a) the submitting taxable person's VAT ID in the MS of filing; (b) the acquirer's /
recipient's VAT ID in the other MS; (c) for Art 138(2)(c) transfers, the filing MS VAT ID and
the identification number used in the MS of destination; (d) **per customer: total value of
supplies of goods and total value of supplies of services**; (e) total value of transfers;
(f) the amounts of adjustments made under Art 90. Values are reported for the period in
which VAT became chargeable (Art 264(2)). Filing: monthly, ≤ 1 month (Art 263), quarterly
option if ≤ EUR 50 000 per quarter on goods. **ViDA removes the ESL** once the digital
reporting requirements apply (Art 271a/271b) — keep the register, retire the filing.

**TX-EU-03 Intrastat.** Reg. 2019/2152 + Impl. Reg. 2020/1197 Annex V Tables 34/35.
Per transaction/aggregation: reference period (monthly), flow (arrival/dispatch), reporting
VAT ID, **commodity code at CN 8-digit**, **partner Member State**, **country of origin**
(mandatory for dispatches; optional for arrivals per Table 34), **nature of transaction**
(code from Annex V Part C Table 1, A or A+B), mode of transport at the border (optional),
**net mass in kg**, **supplementary units** where the CN requires them, **statistical
value** (value at the time and place the goods cross the border, calculated on the basis of
the taxable amount and its equivalent and adjusted where necessary for incidental expenses
— Annex V, Section 9), invoiced value, delivery terms. Transmission T+70D for detailed
data (monthly, T+70 days).

**TX-EU-04 OSS / IOSS return.** Art 369g, verified: the VAT ID under Art 369d; per **Member
State of consumption**: total value excluding VAT, applicable VAT rates, total amount per
rate, total VAT due — split into (a) intra-Community distance sales of goods, (b) supplies
by deemed suppliers under Art 14a(2) where dispatch and transport start and end in the same
MS, (c) supplies of services; plus, where goods are dispatched from other MSs, the same
figures per MS of dispatch and the VAT identification/tax reference number allocated by that
MS; plus amendments to previous periods. IOSS (Art 369l–369m) reports the same structure for
imported consignments ≤ EUR 150.

**TX-EU-05 Import VAT / customs.** Single Administrative Document (UCC Reg. 952/2013) and
the import VAT document naming the taxable person as importer with the VAT amount or the
data to compute it — this is the *legal precondition* for deducting import VAT
(Art 178(e)). Store: MRN, customs office, procedure code, EORI, goods description, CN code,
customs value, duties, import VAT, and the posting that clears it against `2200`.

**TX-EU-06 Cross-border VAT refund.** Directive 2008/9/EC electronic refund application:
refund period, Member State of establishment, applicant VAT ID, bank details, per invoice:
supplier name/VAT ID/country, invoice date/number, taxable base, VAT amount, deduction
percentage, goods/services code, and the pro-rata. Deadline: 30 September of the following
year.

**TX-EU-07 Country-by-Country Report.** Dir. 2016/881 Annex III, verified structure:
- *Table 1 — Overview per tax jurisdiction:* revenues (unrelated, related, total), profit/
  loss before income tax, income tax paid (cash), income tax accrued (current), stated
  capital, accumulated earnings, number of employees, net book value of tangible assets
  other than cash and cash equivalents, and a "data source" column.
- *Table 2 — Constituent entities:* name, jurisdiction of incorporation/residence, tax
  identification number, and main business activity codes.
- *Table 3 — Additional information:* free-text and data-source fields.
Filed within 12 months of the end of the reporting fiscal year; XML per the OECD CbC schema.

**TX-EU-08 DAC6.** Art 8ab(14), verified: (a) identification of intermediaries and relevant
taxpayers — name, date and place of birth, tax residence, TIN, and associated enterprises;
(b) the Annex IV hallmark(s) engaged; (c) a summary of the arrangement incl. its common name
and an abstract description of the activities; (d) date of the first step; (e) the national
provisions that form the basis; (f) the value of the arrangement; (g) identification of the
Member States concerned; (h) identification of other persons likely to be affected and the
MSs they are linked to.

**TX-EU-09 DAC7 / DAC8.** DAC7 (2021/514): per seller — name, address, TIN, VAT ID,
date of birth, registry/identification number, financial account identifier, consideration
and fees/commissions/taxes withheld per quarter, number of relevant activities, property
address where relevant. DAC8 (2023/2226): crypto-asset reporting — per reporting crypto-asset
service provider, per holder: identity, address, TIN, and per crypto-asset: type, quantity,
value, transactions.

**TX-EU-10 GloBE Information Return.** Dir. 2022/2523 Art 44 + OECD GIR: group structure,
ownership, jurisdictional ETR computation (GloBE income, adjusted covered taxes, substance-
based income exclusion), top-up tax computation, safe harbour elections, transitional
relief, and the de minimis test. XML per the OECD GIR schema; first filing for fiscal years
beginning on/after 1 Jan 2024 (staged by jurisdiction).

**TX-EU-11 Audit file.** SAF-T (OECD) as implemented nationally — for example Portugal,
Poland, Romania, Austria — plus France's FEC (fichier des écritures comptables, a flat
journal file with journal code, account, aux account, date, document reference, label,
debit, credit, validation) and Germany's GoBD (immutable, machine-evaluable, DSFinV-K /
Z3 export). These are *documents you must be able to produce on demand*, not filings:
build the export once, from the ledger, transactionally.

### 5.2 United States

US federal "accounting documents" split three ways: (i) financial statements per ASC/Reg S-X
(§4.3), (ii) records required to be kept under IRC §6001 / Reg. 1.6001-1 (books and records
sufficient to establish gross income, deductions, credits — "for as long as the contents may
become material", practically until the statute of limitations closes: 3 years, 6 years for
>25% understatement, unlimited for fraud/no-return; employment-tax records 4 years under
Reg. 31.6001-1), and (iii) information returns and payroll returns.

**Identity & withholding gateways (collect before you pay):**

| Form | Title | Data elements (verified from the form) |
|---|---|---|
| W-9 (Rev. 3/2024) | Request for Taxpayer Identification Number and Certification | Line 1 name of entity/individual; line 2 business/disregarded-entity name; line 3a federal tax classification (individual/SP, C corp, S corp, partnership, trust/estate, LLC + C/S/P code, other); 3b foreign partners/owners/beneficiaries box; 4 exempt payee code, FATCA exemption code; 5 address; 6 city/state/ZIP; 7 account numbers; **Part I TIN (SSN or EIN)**; Part II certification (5 certifications) + signature/date |
| W-8BEN / W-8BEN-E | Foreign status of beneficial owner (individual / entity) | Name, country of citizenship/incorporation, permanent residence address, mailing address, **US TIN** (if any), **foreign TIN**, reference numbers, date of birth (W-8BEN), treaty claim (country, article, paragraph, withholding rate, income type, additional conditions), FATCA status code + GIIN (W-8BEN-E), certification/signature |
| W-8ECI | Income effectively connected with a US trade or business | Name, country, US TIN, ECI income type, certifications |
| W-8IMY | Intermediary / flow-through | Chapter 3/4 status codes, GIIN, withholding statement attachments |

**Information returns (payee-level):**

| Form | Purpose | Data elements |
|---|---|---|
| 1099-NEC | Nonemployee compensation ≥ $600 | Payer name/address/TIN/phone; recipient TIN; account number; **Box 1a nonemployee compensation**, **1b cash tips**, **1c Treasury Tipped Occupation Code(s)**, **1d qualified overtime compensation**, Box 2 direct-sales/resale box, Box 4 federal income tax withheld, Boxes 5–7 state tax withheld / payer's state no. / state income **(there is no Box 3 on this form)** |
| 1099-MISC | Rents, royalties, other income, gross proceeds to attorney, fish, medical/health care, substitute payments, crop insurance, excess golden parachute, nonqualified deferred comp, §409A, §1441/1442? (see form) | Boxes 1 rents, 2 royalties, 3 other income, 4 federal tax withheld, 5 fishing boat proceeds, 6 medical and health care payments, 7 direct-sales box, 8 substitute payments, 9 crop insurance proceeds, 10 gross proceeds to attorney, 11 fish purchased for resale, 12 §409A deferrals, 13 FATCA box, 14 excess golden parachute, 15 nonqualified deferred comp, 16–18 state/local |
| 1099-K | Payment-card / third-party-network payments ≥ $20 000 and 200 transactions (threshold changed by statute — verify the year's threshold) | Payer/recipient identity, TIN, **gross amount of payments**, card-not-present, number of payment transactions, merchant category code, state/local |
| 1099-INT / -DIV / -B / -R / -S / -MISC-1099-C | Interest, dividends, broker proceeds, pensions, real estate proceeds, cancellation of debt | Standard box sets: payer/recipient TIN, account number, amounts by box, federal/state withholding |
| 1096 | Annual summary transmittal for paper 1099/1098/5498 | Filer name/address/TIN/phone, form type and number of forms, **total amounts reported**, tax year, contact, signature |
| 1042 / 1042-S / 1042-T | Foreign persons' US-source income subject to chapter 3/4 withholding | 1042-S (2026 revision, verified): unique form identifier, amended/amendment no., **Box 1 income code**, 2 gross income, 3 chapter indicator, 3a exemption code, 3b tax rate, 4a exemption code, 4b tax rate, 5 withholding allowance, 6 net income, 7a federal tax withheld, 7b escrow box, 7c subsequent-year box, 7d QI/WP/WT revising box, 8 tax withheld by other agents, 9 overwithheld tax repaid, 10 total withholding credit, 11 tax paid by withholding agent, 12a–12m withholding agent block (EIN, ch. 3/4 status codes, name, **GIIN**, country code, FTIN, address), 13a–13h recipient block (name, country code, address) — then the recipient identification, account number, state/local and pooled-reporting boxes. 1042 is the annual return; 1042-T the paper transmittal |
| 8300 (IRS + FinCEN) | Cash payments over $10 000 received in a trade or business | Amends prior report / suspicious boxes; **Part I** individual: last/first/MI name, TIN, address, DOB, occupation, ID document (type/issuer/number); **Part II** person on whose behalf: name, TIN, DBA, EIN, address, occupation, alien ID; **Part III** transaction: date, total cash received, cash received in currency, cashier's checks, money orders, bank drafts, traveler's checks, foreign currency (type/country), other; **Part IV** business reporting: name, TIN, EIN, address, nature of business, account/ID number; Part V (multiple parties), signature |

**Payroll returns:**

| Form | Frequency | Data elements |
|---|---|---|
| 941 (Rev. 3/2026) | Quarterly | EIN, name/trade name/address, quarter, Part 1: number of employees, wages/tips/other compensation, federal income tax withheld, **taxable Social Security and Medicare wages and tips**, Social Security tax, Medicare tax (with Additional Medicare Tax), total tax; Part 2: deposits/schedule B; Part 3: business closed; Part 4: quarter adjustment; Part 5: signatory |
| 940 (2026) | Annual FUTA | EIN, name/address, type of return (amended/successor/no payments/final), Part 1: FUTA taxable wages, exemptions, total taxable wages, FUTA tax before adjustments, adjustments (failure to file/pay, succession), total FUTA tax, deposits, balance due/overpayment; Parts 2–3 |
| 945 | Annual | Withheld federal income tax on pensions/annuities, IRAs, gambling, fishing |
| W-2 / W-3 | Annual | W-2: employee SSN/name/address, employer EIN/name/address, control number, **Boxes 1 wages**, 2 federal income tax withheld, 3 Social Security wages, 4 SS tax, 5 Medicare wages, 6 Medicare tax, 7 SS tips, 8 allocated tips, 10 dependent care, 11 nonqualified plans, 12a–d codes, 13 statutory boxes, 14 other, 15–20 state/local. W-3: totals for every W-2 box + number of forms |
| 1095-C / 1094-C | Annual | 1095-C (verified 2026): Part I employee name/SSN/address; ALE member name/EIN/address/phone; **Part II**: offer of coverage code, employee required contribution, §4980H safe harbour code, plan start month, ZIP code — by month (All 12 or Jan–Dec); Part III: covered individuals (name, SSN, DOB, months). 1094-C: ALE member info, authoritative transmittal, ALE member certifications, monthly full-time employee counts, total employee counts, aggregated group info |

**Income tax returns:**

| Form | Data elements |
|---|---|
| 1120 (2025) | Name/address, A/B **EIN**, C date incorporated, D total assets, E initial/final/name/address change; Income 1a gross receipts, 1b returns & allowances, 1c balance, 2 COGS (Form 1125-A), 3 gross profit, 4 dividends (Sch C), 5 interest, 6 gross rents, 7 gross royalties, 8 capital gain net income (Sch D), 9 net gain from Form 4797, 10 other income, 11 total income; Deductions 12–26 (compensation, repairs, bad debts, rents, taxes, interest, charitable, depreciation (4562), depletion, advertising, pension, employee benefits, other); 27–30 taxable income before NOL/special deductions/Form 8990/DPAD; 31 total tax; 32–37 payments/credits; refundable/amount owed; Schedule K (other info), Schedule L (balance sheet per books), Schedule M-1/M-2, Schedule M-3, Form 1125-A, 1125-E, 4562, 4797, 8949, 851 (consolidated) |
| 1120-S (2025) | Name/address, A S-election date, B business code, C M-3 box, D EIN, E date incorporated, F total assets, G new election, H final/name change/address change, I number of shareholders; income/deductions per books and per return, ordinary business income, net rental income, interest, royalties, §179, capital gains, charitable, investment income, tax, credits; Schedules B (shareholders), K (income/deductions/credits/other), K-1, L, M-1/M-2/M-3, Form 1125-A/4562/8949 |
| 1065 (2025) | Name/address, A principal business activity, B principal product/service, C business code, D EIN, E date started, F total assets, G initial/final/name/address/amended, H accounting method (cash/accrual/other), I number of K-1s, J Sch C / M-3 boxes; income (gross receipts, COGS, other income), deductions (salaries, guaranteed payments, repairs, bad debts, rent, taxes, interest, depreciation, depletion, retirement plans, employee benefits, other), ordinary business income; Schedule B (other information — e.g. partnership representative, foreign partners, §704(c), §754, 7216 consent), K, K-1, L, M-1/M-2, Form 1125-A/4562/4797/8949 |
| 5472 | Reporting corporation name/address/EIN/total assets/principal business; Part II "25% foreign shareholder"/related party: name, address, reference ID number, country of citizenship/incorporation, relationship, principal business, total reportable transactions by category (Part IV: sales/purchases of stock in trade, tangible property, compensation, commissions, rents, royalties, interest, premiums, other amounts paid/received, amounts borrowed/lent, transfers of property, services) |
| 8938 | Statement of specified foreign financial assets: filer name/TIN, type of filer, specified individual info, Part I/II foreign deposit accounts & custodial accounts (institution name/address/country, account number, max value, year-end value, EIN of financial institution), Parts III/IV other foreign assets (description, date acquired), Part V/VI (foreign entity name/address/EIN, value, date acquired), summary of tax items |
| FinCEN 114 (FBAR) | Foreign financial accounts > $10 000 aggregate at any time: filer name/address/DOB/TIN, account number, institution name, address, country, account type, maximum value |
| 8804 / 8805 / 8288 / 8288-A | Partnership WHT / foreign partner's share / FIRPTA / FIRPTA statement — amounts, EIN, dates, transferor/transferee data |
| 4562 | Depreciation/amortisation: per-asset cost, placed-in-service, method, class life, prior depreciation, current depreciation, §179 and special allowance, business/investment use |
| 4797 / 8949 / Sch D | Sale of business property / capital assets — acquisition date, sale date, proceeds, basis, gain/loss, §1231 character |

**State and local:** sales/use tax returns (per state: gross sales, exempt sales, taxable sales,
tax rate by jurisdiction, tax due, credits, payment), payroll state unemployment and
withholding returns, franchise/annual reports with statement of domestic stock, property
tax returns (fixed asset filing: cost by acquisition year, depreciation schedule).

### 5.3 Cross-border document set

- **Transfer pricing file** — Master File and Local File per the OECD TFDE/Chapter V
  (organisational structure, business description, intangibles, intercompany financial
  activities, financial position, plus the local entity's comparability analysis), with a
  contemporaneous local-file for each jurisdiction. EU: Dir. 2016/881 covers the CbC
  report only; local files are national (e.g. Germany DAC6-related GAufzV, France Art 57/
  212-I, Italy Art 110(7)).
- **Treaty / withholding certificates** — residence certificate (US: Form 6166), treaty
  limitation-on-benefits statement, W-8BEN-E / national equivalents, and the WHT computation
  per payment.
- **Intercompany invoices / recaps** — same content as SD-22 (the tax authorities need the
  VAT treatment) plus the transfer-pricing reference and the IC reconciliation.

---

## 6. Layer 6: retention, immutability, and the audit file

| Requirement | What it forces in the schema | Source |
|---|---|---|
| No UPDATE/DELETE of posted entries; corrections by counter-event | append-only journal, `reverses_entry_id`, hash chain | project rules 2–3; 2013/34 Art 6 |
| Authenticity, integrity, legibility from issue to end of storage | store the original file + hash + signature/log + audit trail of access | **VAT Dir. Art 233(1)** |
| Storage period set by the Member State, in original (paper or electronic) form, electronic data retrievable by competent authority | `retention_until`, `original_format`, retrievability API | **VAT Dir. Art 247** |
| Books, records, documents available to IRS | retention driven by statute, not a fixed "7 years" | IRC §6001; **Reg. 1.6001-1(a)**; IRC 6501 |
| Employer tax records 4 years | payroll artefact retention | Reg. 31.6001-1 |
| Audit documentation within 45 days of report; minimum 7 years (PCAOB) / 5 years (ISA 230) | engagement-file object with sign-off dates | PCAOB AS 1215; ISA 230.14–A21 |
| Country-by-country file 12 months after fiscal year end | see TX-EU-07 | Dir. 2016/881 Art 8aa |
| Legal certainty for e-invoices | EN 16931-conformant copy retained | Dir. 2014/55/EU; ViDA Art 218(3) |

---

## 7. Mapping to this project's `xdoc` catalog (what exists, what is missing)

The catalog in `documents/XDOCS.md` + `xdoc-catalog.js` already covers a competent subset.
Mapping to this registry, with the gaps the ledger pipeline will not be able to answer:

### Covered (catalog type → registry ID)

| Catalog type | Registry ID | Verdict |
|---|---|---|
| `ADOC.SAL.INVOICE` | SD-22 | **Under-specified**: lacks Art 226(6) quantity/nature, 226(7) tax point, 226(8) discounts per line, ViDA 226(16)(17), VAT category codes, exemption reason. Add before EU compliance is claimed. |
| `ADOC.PUR.INVOICE` | SD-27 | Add tax point, reverse-charge/import-VAT fields, match result, WHT and 1099 flags |
| `ADOC.SAL.CREDIT_NOTE` | SD-23 | Add `corrects_invoice_id` + reason code (Art 226(16)) |
| `ADOC.PUR.DEBIT_NOTE` | SD-23 | Same |
| `ADOC.PAY.OUT` / `ADOC.PAY.IN` | SD-14 | Has `settles` (good); add value date ↔ IAS 21, discount taken, WHT withheld, bank rec link |
| `ADOC.CASH.EXPENSE` | SD-15/16 | Add substantiation (Reg. 1.274-5T) + VAT category |
| `ADOC.JRNL.ADJ` | BE-04 | Good; needs mandatory `reason_code` + `reverses_entry_id` |
| `ADOC.RECON.BANK` | GL-04 | Posts nothing (correct); needs statement-line identity + match type |
| `WRDOC.GRN` | SD-06 | Good (`Dr 1200 / Cr 2100`) |
| `WRDOC.ISSUE` / `PROD_RCV` / `SHIP` / `TRANSFER` / `ADJUST` | SD-07/08/10 | Good; `WRDOC.ADJUST` needs a reason code that distinguishes shrinkage vs scrap vs count error |
| `XDOC.PO`, `XDOC.CONTRACT`, `XDOC.OBJ.APPROVAL` | SD-03/04/21 | Good |

### Missing document types (blockers for statutory output)

1. **`ADOC.TAX.VAT_RETURN`** + period lock — without it the VAT return is an off-system
   spreadsheet and GL-06 reconciliation is impossible.
2. **`ADOC.TAX.ESL`**, **`ADOC.TAX.INTRASTAT`**, **`ADOC.TAX.OSS`** — EU filings with their
   own data sets (§5.1).
3. **Purchase-side credit note distinct from debit note** is fine as-is, but the catalog has
   no **vendor correction that does not move stock** vs **return-to-vendor** distinction
   (SD-23 vs SD-10) — the ledger effect differs.
4. **`ADOC.PAY.ROLL`** (payroll journal) + employee master — payroll is entirely absent.
5. **`ADOC.FA.*`** (capitalisation, depreciation run, disposal, impairment) — fixed assets
   are absent; `IAS 16` cannot be satisfied from the current catalogue.
6. **`ADOC.REV.CONTRACT`** (IFRS 15 contract asset/liability) — revenue is currently
   one-shot at invoice; over-time revenue and deferred revenue have no home.
7. **`ADOC.LEASE.*`** (IFRS 16 / ASC 842) — absent.
8. **`ADOC.FX.REVAL`** — the mapping table has `7100 Net Monetary Gain/Loss` but no document
   type that produces it per monetary item.
9. **`ADOC.WHT`** (withholding tax) — absent; required for US 1042 and EU WHT.
10. **`ADOC.CUSTOMS.IMPORT`** — import VAT deduction has no documentary path (Art 178(e)).
11. **`ADOC.INTERCO.*`** — intercompany invoicing/reconciliation/elimination absent.
12. **`ADOC.STOCK.VALUATION`** — no document that fixes the period-end inventory valuation
    and the write-down to NRV (IAS 2.28–33, 36).
13. **`ADOC.RECON.SUBLEDGER` / `ADOC.RECON.VAT`** — rule 4 is a rule without a document.

### Field-level defects in the existing catalog worth fixing now

- `COMMON` carries `doc_date` and `currency` but **no tax point** (Art 226(7)) and no
  `fiscal_period` / `posting_date` split. For VAT, the tax point — not the invoice date —
  drives the period. Add `tax_point_date` and `posting_period`.
- `currency` is required but there is no **FX rate + rate date** (IAS 21.21), so any
  multi-currency posting is unverifiable.
- No `document_hash` / `reverses_id` / `approved_by` on the envelope; the immutability rule
  (project rule 3) is therefore unenforceable at the document layer.
- `reference` is optional free text; VAT requires the *sequential unique number* and, for
  corrections, the corrected invoice number as structured fields.

---

## 8. Verification backlog (do not code as hard validation until closed)

| Item | Why it is open | How to close |
|---|---|---|
| ASC paragraph-level text (e.g. 606-10-50-5, 330-10-50-1) | Paywalled licensed standard | Read from the firm's ASC subscription; record paragraph IDs in the treatment log |
| IAS/IFRS paragraph text | Licensed | Same, via IFRS Digital |
| National VAT return box layouts (DE/FR/IT/ES/NL/PL) | National, not harmonised | Per-country spec; Art 250 is only a principle |
| National retention periods (6 vs 7 vs 10 years) | VAT Art 247 delegates to MS | Country matrix with legal citation |
| National e-invoicing mandates (IT SdI/FatturaPA, ES SII/Verifactu, FR Factur-X + PPF, PL KSeF, DE B2B receive/issue phases, BE 2026) | Move annually | Commission e-invoicing country factsheets + national portals; re-verify each January |
| US 1099-K threshold for the current tax year | Statutory changes by year | irs.gov Form 1099-K instructions for the year |
| Pillar Two GIR schema version | OECD schema versioned | OECD GIR schema page |
| ESRS set (Delegated Reg. 2023/2772 + sector standards) | Sector standards pending; Omnibus simplification in progress | EFRAG/Commission updates |
| CSRD wave timing after "stop the clock" (Dir. 2025/794) and any 2026 Omnibus adoption | Legislatively moving | Re-check Directive 2013/34 Art 19a/29a consolidated text |
| FinCEN BOI | Final rule 2026-08-11 exempts US companies | Re-check before storing BOI data (do not build a BOI module for US entities) |
| State-level sales/use tax nexus and forms | 50 regimes | Per-state matrix; economic-nexus thresholds |

---

## 9. Summary — the irreducible minimum document set

If the system can only vouch for a small set, these are the twelve that a US/EU trading
entity cannot operate without, and every one of them is fully specified above:

1. Sales invoice with Art 226 content (SD-22)
2. Correction invoice with corrected-invoice reference (SD-23)
3. Purchase invoice with PO/GRN match and tax point (SD-27)
4. Goods receipt note (SD-06) — the GRNI bridge
5. Payment with explicit settlement reference (SD-14)
6. Bank statement + bank reconciliation (SD-13, GL-04)
7. General journal with reversal linkage (BE-04)
8. VAT register per line with tax point and VAT category (BE-01/02)
9. Sub-ledger ↔ GL reconciliation, continuous (GL-03)
10. Period-end valuation set: inventory (GL-07), depreciation (GL-08), FX (BE-14),
    provisions/ECL (GL-10/11)
11. Financial statements per IAS 1 / 2013/34 Annex III–VI / ASC 205 + notes (FS-01…FS-05)
12. Tax filings fed *from* the above, never re-keyed: VAT return, ESL, Intrastat, OSS
    (EU); 1099/W-2/941/1120 (US)

---

*End of registry v1.0. Owner: `cons_acc`. Any change to §7 must be reviewed against the
ledger rules 1–5 before implementation.*

---

# PART 10 — `taxdoc`: the fourth Xdoc family (implementation spec)

**Added:** v1.1 · 2026-11-27 · for the `codewriter` agent to apply.
This section closes §7 items 1–3 and adds the tax family the system is missing.
It is written to be applied mechanically; file paths, SQL and JS are exact.

## 10.1 Why a fourth family, and the invariant that makes it safe

Adoc proves a transaction, wrdoc describes a movement, Xdoc commits. A tax document is
neither: it is a **declaration made to an authority about a population that other documents
already produced**. Its numbers must equal a ledger extract, not create new economics.

So the family carries one hard invariant, and it is the only thing that keeps the chart of
accounts honest:

> **INVARIANT TAX-1 — a `taxdoc` may never touch a P&L account.**
> A taxdoc may post only to tax clearing accounts (`2200`, `2300`, `2400`, `2420`).
> It may net, reclassify and settle tax balances produced by Adoc/wrdoc events.
> It may never recognise revenue, cost, expense, or inventory.

Corollaries (enforce these in `validate()`, see §10.6):

- **TAX-2 — every taxdoc names its population.** `ledger_extract_hash` + `population_count`
  are required, so "the return equals the books" is provable, not asserted.
- **TAX-3 — a taxdoc never rewrites history.** An amended return is a *new* taxdoc with
  `supersedes_doc_id` set and **delta** amounts; it does not edit or repost the original.
- **TAX-4 — a declaration posts nothing unless it moves a tax balance.** ESL, Intrastat,
  CbCR, DAC6, GIR, SAF-T/FEC and information returns are `requires_ledger: 0`.
- **TAX-5 — inputs that are costs enter through Adoc, never through taxdoc.** Customs duty
  and import VAT on goods are `ADOC.CUSTOMS.IMPORT` (§7 item 10), because duty is
  capitalisable inventory cost (IAS 2.11) and import VAT is a receivable — that is
  transaction accounting, not a filing.

## 10.2 The family at a glance (12 types)

| # | Type | Pri | Posts | Ledger effect | Filing obligation |
|---|---|---|---|---|---|
| 1 | `TAXDOC.VAT.RETURN` | P1 | **yes** | net `2300`/`2200` → `2400` | EU VAT return, Art 250 |
| 2 | `TAXDOC.VAT.OSS` | P1 | **yes** | `2300` → `2400` | OSS/IOSS, Art 369g |
| 3 | `TAXDOC.VAT.ESL` | P1 | no | — | Recapitulative statement, Art 262–264 |
| 4 | `TAXDOC.INTRASTAT` | P1 | no | — | Reg. 2019/2152 / 2020/1197 |
| 5 | `TAXDOC.WHT.DECLARATION` | P2 | **yes** | `2000` → `2420` | national WHT, US 1042/945 |
| 6 | `TAXDOC.US.INFO_RETURN` | P1 | no | — | 1099-NEC/MISC/K, 1042-S, 1096 |
| 7 | `TAXDOC.US.PAYROLL.RETURN` | P1 | no | — | 941, 940, 945 |
| 8 | `TAXDOC.US.INCOME.RETURN` | P2 | no | — | 1120, 1120-S, 1065 |
| 9 | `TAXDOC.CBCR.FILING` | P2 | no | — | Dir. 2016/881 Annex III |
| 10 | `TAXDOC.DAC6.DISCLOSURE` | P2 | no | — | Dir. 2018/822 Art 8ab(14) |
| 11 | `TAXDOC.PILLAR2.GIR` | P3 | no | — | Dir. 2022/2523 Art 44 |
| 12 | `TAXDOC.AUDIT.FILE` | P1 | no | — | SAF-T / FEC / GoBD export |

P1 = needed for the first real filing cycle · P2 = next · P3 = when group size triggers it.

## 10.3 New chart-of-accounts rows (required — legs reference them)

Only two accounts are added now. `2430 Income tax payable` and `2440 Payroll tax payable`
are **deliberately not added yet**: their posting types (tax provision journal, payroll
journal) do not exist, and a dead account is worse than a missing one.

`seed.sql` — add inside the existing `INSERT INTO ledger.accounts` block, after `2300`:

```sql
  -- Added with the taxdoc family (migrations/004_taxdocs.sql): tax settlement
  -- control accounts. A taxdoc may touch only these plus 2200/2300 (TAX-1).
  ('2400', 'VAT Payable / (Receivable)',           4, 'liability', 'credit'),
  ('2420', 'Withholding Tax Payable',              4, 'liability', 'credit'),
```

`documents/xdoc-catalog.js` — add to `ACCOUNT_CODES`:

```js
  "2400": "VAT Payable / (Receivable)",
  "2420": "Withholding Tax Payable",
```

`tests/xdocs.test.js:64` asserts every leg code appears in `seed.sql` as `('CODE'` — these
two rows satisfy it. `2400` carries a debit balance when the return is reclaimable; that is
normal for a settlement control account and does **not** change the account type.

## 10.4 Migration `migrations/004_taxdocs.sql`

SQLite cannot alter a `CHECK`; the table must be rebuilt. Two traps specific to this
repo, both handled below:

1. `migrations/index.js` runs each file inside `pat.transaction(...)`, so
   `PRAGMA foreign_keys = OFF` inside the file is **silently ignored**. The usual SQLite
   12-step rebuild recipe therefore does not apply as written.
2. better-sqlite3 enables foreign keys by default, so `DROP TABLE xdoc_types` performs an
   implicit `DELETE FROM` that fires `ON DELETE CASCADE` on `xdoc_fields` / `xdoc_legs`.
   `documents/index.js` re-seeds system defaults afterwards, but `seed()` deliberately
   **skips** types a human edited (`is_system_default = 0` or `status != 'approved'`) — so
   a cascade would silently destroy custom types' fields and legs.

Hence: copy the children to temp tables first, restore them at the end. No PRAGMA needed,
no data loss, works inside the runner's transaction.

```sql
-- ============================================================================
-- 004_taxdocs.sql — add the `tax` family to the Xdoc catalog.
--
-- A taxdoc declares something to an authority about a population that Adoc/wrdoc
-- documents already produced. INVARIANT TAX-1: a taxdoc may only post to tax
-- clearing accounts (2200, 2300, 2400, 2420) — never to a P&L account.
--
-- The children are copied aside because dropping the parent fires ON DELETE
-- CASCADE under better-sqlite3's default foreign_keys=ON, and seed() does not
-- rebuild types a human has edited.
-- ============================================================================

CREATE TEMP TABLE _f AS SELECT * FROM xdoc_fields;
CREATE TEMP TABLE _l AS SELECT * FROM xdoc_legs;

CREATE TABLE xdoc_types_new (
  type_code          TEXT PRIMARY KEY,
  family             TEXT NOT NULL CHECK (family IN ('accounting','warehouse','operations','tax')),
  short_name         TEXT NOT NULL,
  purpose            TEXT NOT NULL,
  proves_transaction INTEGER NOT NULL DEFAULT 0,
  requires_ledger    INTEGER NOT NULL DEFAULT 1,
  numbering          TEXT,
  movement_type      TEXT,
  movement_context   TEXT,
  next_move_type     TEXT,
  next_move_trigger  TEXT CHECK (next_move_trigger IN ('automatic','awaiting_external','hil_required','none')),
  approval_gate      TEXT NOT NULL DEFAULT 'accounting' CHECK (approval_gate IN ('hil','accounting','ceo','none')),
  workflow_skill_id  TEXT,
  workflow_step      TEXT,
  standard_ref       TEXT,
  catalog_version    INTEGER NOT NULL DEFAULT 1,
  is_system_default  INTEGER NOT NULL DEFAULT 1,
  status             TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('approved','proposed','deprecated')),
  created_at         TEXT DEFAULT (datetime('now')),
  updated_at         TEXT DEFAULT (datetime('now'))
);

INSERT INTO xdoc_types_new SELECT * FROM xdoc_types;
DROP TABLE xdoc_types;
ALTER TABLE xdoc_types_new RENAME TO xdoc_types;

-- Restore children whatever the cascade did (idempotent: DELETE then copy back).
DELETE FROM xdoc_fields;
INSERT INTO xdoc_fields SELECT * FROM _f;
DELETE FROM xdoc_legs;
INSERT INTO xdoc_legs SELECT * FROM _l;

DROP TABLE _f;
DROP TABLE _l;

CREATE INDEX IF NOT EXISTS idx_xdoc_types_family ON xdoc_types(family);
```

`migrations/index.js` runs files in lexical order — 004 lands after 003. `INSERT INTO
xdoc_types_new SELECT *` relies on column order, which this rebuild preserves exactly; if
anyone later adds a column to `xdoc_types`, they must write an explicit column list instead.
Verification after migrating: `SELECT count(*) FROM xdoc_fields;` and `... xdoc_legs;` must
be unchanged from before (`xdoc_fields` currently holds 4 envelope fields × 18 types plus
type-specific fields).

## 10.5 Catalog entries — paste into `documents/xdoc-catalog.js`

Add a new section **after** the `XDOC.*` block and before the closing `];`:

```js
  // ==========================================================================
  // taxdoc — tax documents: these DECLARE to an authority a population that
  // Adoc/wrdoc already produced. INVARIANT TAX-1: legs may reference ONLY the
  // tax clearing accounts 2200 / 2300 / 2400 / 2420 — never a P&L account.
  // A declaration that moves no tax balance is requires_ledger: 0.
  // ==========================================================================
  TYPE({
    type_code: "TAXDOC.VAT.RETURN",
    family: "tax",
    short_name: "VAT return",
    purpose: "Periodic VAT declaration: nets output tax against deductible input tax and establishes the VAT payable to (or reclaimable from) the authority.",
    numbering: "VAT-{YYYY}-{MM}",
    requires_ledger: 1,
    next_move_type: "ADOC.PAY.OUT",
    next_move_trigger: "hil_required",
    approval_gate: "hil",
    standard_ref: "Dir. 2006/112/EC Art 250, 252; national VAT return",
    fields: [
      { field: "tax_jurisdiction", data_type: "string", required: 1, notes: "ISO 3166-1 alpha-2 of the filing country", standard_ref: "Art 250" },
      { field: "vat_id", data_type: "string", required: 1, notes: "Filer's VAT identification number", standard_ref: "Art 214, 250" },
      { field: "period_key", data_type: "string", required: 1, notes: "YYYY-MM for monthly/bi-monthly, YYYY-Qn for quarterly", standard_ref: "Art 252" },
      { field: "period_start", data_type: "date", required: 1 },
      { field: "period_end", data_type: "date", required: 1 },
      { field: "return_type", data_type: "enum", required: 1, enum_values: ["standard", "amended", "annual", "nil"] },
      { field: "output_tax_declared", data_type: "decimal", required: 1, notes: "Total output tax declared for the period, net of credit notes and including any prior-period adjustment; must equal the 2300 movement", standard_ref: "Art 250" },
      { field: "input_tax_deductible", data_type: "decimal", required: 1, notes: "Total deductible input tax incl. import VAT; must equal the 2200 movement", standard_ref: "Art 250, 178" },
      { field: "partial_exemption_pct", data_type: "decimal", required: 0, notes: "Pro-rata coefficient where deduction is partial", standard_ref: "Art 173-175" },
      { field: "vat_payable", data_type: "decimal", required: 0, notes: "output - input when positive", standard_ref: "Art 250" },
      { field: "vat_receivable", data_type: "decimal", required: 0, notes: "input - output when positive (credit carried forward)", standard_ref: "Art 250" },
      { field: "due_date", data_type: "date", required: 1, standard_ref: "Art 252 (<= 2 months after period end)" },
      { field: "filing_reference", data_type: "string", required: 0, notes: "Authority acknowledgement / submission id; required before status=filed" },
      { field: "supersedes_doc_id", data_type: "string", required: 0, notes: "Amended returns: the doc being corrected (post deltas only)", standard_ref: "TAX-3" },
      { field: "ledger_extract_hash", data_type: "string", required: 1, notes: "Hash of the GL extract the figures came from", standard_ref: "TAX-2" },
      { field: "population_count", data_type: "integer", required: 1, notes: "Number of Adoc/wrdoc events in the extract", standard_ref: "TAX-2" },
    ],
    legs: [
      { leg_no: 1, side: "debit", account_code: "2300", amount_expr: "output_tax_declared" },
      { leg_no: 2, side: "credit", account_code: "2200", amount_expr: "input_tax_deductible" },
      { leg_no: 3, side: "credit", account_code: "2400", amount_expr: "vat_payable", condition: "vat_payable>0" },
      { leg_no: 4, side: "debit", account_code: "2400", amount_expr: "vat_receivable", condition: "vat_receivable>0" },
    ],
  }),

  TYPE({
    type_code: "TAXDOC.VAT.OSS",
    family: "tax",
    short_name: "OSS / IOSS return",
    purpose: "One-stop-shop declaration of VAT due per Member State of consumption on distance sales of goods and services.",
    numbering: "OSS-{YYYY}-{Qn}",
    requires_ledger: 1,
    next_move_type: "ADOC.PAY.OUT",
    next_move_trigger: "hil_required",
    approval_gate: "hil",
    standard_ref: "Dir. 2006/112/EC Art 369g",
    fields: [
      { field: "scheme", data_type: "enum", required: 1, enum_values: ["union", "non_union", "ioss"] },
      { field: "vat_id", data_type: "string", required: 1, notes: "Registration in the Member State of identification", standard_ref: "Art 369d" },
      { field: "member_state_of_identification", data_type: "string", required: 1 },
      { field: "period_key", data_type: "string", required: 1 },
      { field: "lines", data_type: "array", required: 1, notes: "[{member_state_of_consumption, goods_value, services_value, vat_rate, vat_due, dispatch_member_state?, dispatch_vat_id?}]", standard_ref: "Art 369g(1)-(2)" },
      { field: "total_vat_due", data_type: "decimal", required: 1 },
      { field: "output_tax_declared", data_type: "decimal", required: 1, notes: "Must equal total_vat_due; source figure inside 2300", standard_ref: "Art 369g" },
      { field: "due_date", data_type: "date", required: 1 },
      { field: "filing_reference", data_type: "string", required: 0 },
      { field: "ledger_extract_hash", data_type: "string", required: 1, standard_ref: "TAX-2" },
      { field: "population_count", data_type: "integer", required: 1 },
    ],
    legs: [
      { leg_no: 1, side: "debit", account_code: "2300", amount_expr: "output_tax_declared" },
      { leg_no: 2, side: "credit", account_code: "2400", amount_expr: "output_tax_declared" },
    ],
  }),

  TYPE({
    type_code: "TAXDOC.VAT.ESL",
    family: "tax",
    short_name: "EC Sales List / recapitulative statement",
    purpose: "Per-customer declaration of intra-Community supplies of goods and services. Retires when ViDA digital reporting applies (Art 271a/271b).",
    numbering: "ESL-{YYYY}-{MM}",
    requires_ledger: 0,
    next_move_type: null,
    next_move_trigger: "none",
    approval_gate: "hil",
    standard_ref: "Dir. 2006/112/EC Art 262-264 (abolished by Dir. (EU) 2025/516 from the DMR start date)",
    fields: [
      { field: "vat_id", data_type: "string", required: 1, notes: "Filer's VAT ID in the Member State of filing", standard_ref: "Art 264(1)(a)" },
      { field: "period_key", data_type: "string", required: 1 },
      { field: "lines", data_type: "array", required: 1, notes: "[{customer_vat_id, customer_country, goods_value, services_value, transfer_value, adjustment_amount}]", standard_ref: "Art 264(1)(b)-(f)" },
      { field: "total_goods_value", data_type: "decimal", required: 1, standard_ref: "Art 264(1)(d)" },
      { field: "total_services_value", data_type: "decimal", required: 1, standard_ref: "Art 264(1)(d)" },
      { field: "due_date", data_type: "date", required: 1, notes: "Monthly, <= 1 month after period end (quarterly option <= EUR 50 000 goods)", standard_ref: "Art 263" },
      { field: "filing_reference", data_type: "string", required: 0 },
      { field: "ledger_extract_hash", data_type: "string", required: 1, standard_ref: "TAX-2" },
      { field: "population_count", data_type: "integer", required: 1 },
    ],
    legs: [],
  }),

  TYPE({
    type_code: "TAXDOC.INTRASTAT",
    family: "tax",
    short_name: "Intrastat declaration",
    purpose: "Statistical declaration of intra-EU dispatches and arrivals of goods by commodity and partner Member State.",
    numbering: "INTRA-{YYYY}-{MM}",
    requires_ledger: 0,
    next_move_type: null,
    next_move_trigger: "none",
    approval_gate: "hil",
    standard_ref: "Reg. (EU) 2019/2152; Impl. Reg. (EU) 2020/1197 Annex V Tables 34-35",
    fields: [
      { field: "flow", data_type: "enum", required: 1, enum_values: ["arrivals", "dispatches"] },
      { field: "period_key", data_type: "string", required: 1 },
      { field: "vat_id", data_type: "string", required: 1, notes: "Reporting entity identifier", standard_ref: "2020/1197 Annex V" },
      { field: "lines", data_type: "array", required: 1, notes: "[{commodity_code (CN8), partner_member_state, country_of_origin, nature_of_transaction, mode_of_transport?, net_mass_kg, supplementary_units?, statistical_value, invoice_value, delivery_terms}]", standard_ref: "Annex V Table 34 breakdowns" },
      { field: "total_statistical_value", data_type: "decimal", required: 1 },
      { field: "due_date", data_type: "date", required: 1, notes: "National calendar; data transmitted to Eurostat T+70D", standard_ref: "Annex V Table 34" },
      { field: "filing_reference", data_type: "string", required: 0 },
      { field: "ledger_extract_hash", data_type: "string", required: 1, standard_ref: "TAX-2" },
      { field: "population_count", data_type: "integer", required: 1 },
    ],
    legs: [],
  }),

  TYPE({
    type_code: "TAXDOC.WHT.DECLARATION",
    family: "tax",
    short_name: "Withholding tax declaration",
    purpose: "Reclassifies tax withheld from a payment out of trade payables into the withholding-tax liability, and declares it to the authority.",
    numbering: "WHT-{YYYY}-{MM}",
    requires_ledger: 1,
    next_move_type: "ADOC.PAY.OUT",
    next_move_trigger: "hil_required",
    approval_gate: "hil",
    standard_ref: "IRC 1441/1446 (US); national WHT regimes; Dir. 2011/96/EU and treaty rates",
    fields: [
      { field: "tax_jurisdiction", data_type: "string", required: 1 },
      { field: "tax_id", data_type: "string", required: 1, notes: "Withholding agent's tax identification number" },
      { field: "regime", data_type: "enum", required: 1, enum_values: ["domestic", "treaty", "eu_parent_subsidiary", "eu_interest_royalty", "us_chapter3", "us_chapter4"] },
      { field: "period_key", data_type: "string", required: 1 },
      { field: "wht_base", data_type: "decimal", required: 1, notes: "Gross amount subject to withholding" },
      { field: "wht_rate", data_type: "decimal", required: 1, notes: "Percentage, e.g. 15.00" },
      { field: "wht_amount", data_type: "decimal", required: 1 },
      { field: "beneficiary_count", data_type: "integer", required: 1 },
      { field: "due_date", data_type: "date", required: 1 },
      { field: "filing_reference", data_type: "string", required: 0 },
      { field: "ledger_extract_hash", data_type: "string", required: 1, standard_ref: "TAX-2" },
      { field: "population_count", data_type: "integer", required: 1 },
    ],
    legs: [
      { leg_no: 1, side: "debit", account_code: "2000", amount_expr: "wht_amount" },
      { leg_no: 2, side: "credit", account_code: "2420", amount_expr: "wht_amount" },
    ],
  }),

  TYPE({
    type_code: "TAXDOC.US.INFO_RETURN",
    family: "tax",
    short_name: "US information return",
    purpose: "One form per recipient: 1099-NEC/MISC/K/INT/DIV/B/R/S or 1042-S, with its federal and state amounts.",
    numbering: "IR-{YYYY}-{seq}",
    requires_ledger: 0,
    next_move_type: null,
    next_move_trigger: "none",
    approval_gate: "hil",
    standard_ref: "IRC 6041, 6041A, 6050W, 6042, 6045, 1441; IRS forms W-9/W-8, 1096",
    fields: [
      { field: "form_code", data_type: "enum", required: 1, enum_values: ["1099_NEC", "1099_MISC", "1099_K", "1099_INT", "1099_DIV", "1099_B", "1099_R", "1099_S", "1042_S"] },
      { field: "tax_year", data_type: "integer", required: 1 },
      { field: "payer_name", data_type: "string", required: 1 },
      { field: "payer_tin", data_type: "string", required: 1, notes: "EIN" },
      { field: "recipient_name", data_type: "string", required: 1 },
      { field: "recipient_tin", data_type: "string", required: 0, notes: "Absent => backup withholding / 24% WHT path; never silently blank" },
      { field: "recipient_country", data_type: "string", required: 0 },
      { field: "account_number", data_type: "string", required: 0 },
      { field: "reportable_amount", data_type: "decimal", required: 1, notes: "1099-NEC box 1a, 1099-MISC boxes 1-3/5-15 by type, 1099-K gross, 1042-S box 2" },
      { field: "federal_tax_withheld", data_type: "decimal", required: 0, notes: "1099-NEC box 4, 1042-S box 7a" },
      { field: "income_code", data_type: "string", required: 0, notes: "1042-S box 1" },
      { field: "chapter_indicator", data_type: "enum", required: 0, enum_values: ["3", "4"] },
      { field: "treaty_rate", data_type: "decimal", required: 0 },
      { field: "state_lines", data_type: "array", required: 0, notes: "[{state, payer_state_no, state_tax_withheld, state_income}]" },
      { field: "is_correction", data_type: "integer", required: 1, notes: "0 or 1 (corrected return)" },
      { field: "source_payment_doc_ids", data_type: "array", required: 1, notes: "The ADOC.PAY.OUT events aggregated into this form", standard_ref: "TAX-2" },
    ],
    legs: [],
  }),

  TYPE({
    type_code: "TAXDOC.US.PAYROLL.RETURN",
    family: "tax",
    short_name: "US payroll return",
    purpose: "Employer filing of withheld income tax, Social Security and Medicare (941 quarterly, 940 annual FUTA, 945 annual).",
    numbering: "941-{YYYY}-{Qn}",
    requires_ledger: 0,
    next_move_type: null,
    next_move_trigger: "none",
    approval_gate: "hil",
    standard_ref: "IRC 31, 3301, 3402; IRS Forms 941, 940, 945",
    fields: [
      { field: "form_code", data_type: "enum", required: 1, enum_values: ["941", "940", "945"] },
      { field: "tax_year", data_type: "integer", required: 1 },
      { field: "quarter", data_type: "enum", required: 0, enum_values: ["1", "2", "3", "4", "annual"] },
      { field: "ein", data_type: "string", required: 1 },
      { field: "employee_count", data_type: "integer", required: 0 },
      { field: "taxable_wages", data_type: "decimal", required: 1 },
      { field: "federal_income_tax_withheld", data_type: "decimal", required: 1 },
      { field: "ss_wages", data_type: "decimal", required: 0 },
      { field: "ss_tax", data_type: "decimal", required: 0 },
      { field: "medicare_wages", data_type: "decimal", required: 0 },
      { field: "medicare_tax", data_type: "decimal", required: 0 },
      { field: "total_tax", data_type: "decimal", required: 1 },
      { field: "deposits", data_type: "decimal", required: 1 },
      { field: "balance_due", data_type: "decimal", required: 1 },
      { field: "filing_reference", data_type: "string", required: 0 },
      { field: "ledger_extract_hash", data_type: "string", required: 1, standard_ref: "TAX-2" },
      { field: "population_count", data_type: "integer", required: 1 },
    ],
    legs: [],
  }),

  TYPE({
    type_code: "TAXDOC.US.INCOME.RETURN",
    family: "tax",
    short_name: "US income tax return",
    purpose: "1120 / 1120-S / 1065 declaration. Establishes the return position; the tax liability itself is recognised by a tax-provision journal (ADOC.JRNL.ADJ, reason tax_provision).",
    numbering: "1120-{YYYY}",
    requires_ledger: 0,
    next_move_type: null,
    next_move_trigger: "none",
    approval_gate: "hil",
    standard_ref: "IRC 6012, 6031, 6037; Reg. S-X 210.5; IRC 6001 records",
    fields: [
      { field: "form_code", data_type: "enum", required: 1, enum_values: ["1120", "1120_S", "1065"] },
      { field: "tax_year", data_type: "integer", required: 1 },
      { field: "ein", data_type: "string", required: 1 },
      { field: "accounting_method", data_type: "enum", required: 1, enum_values: ["cash", "accrual", "other"] },
      { field: "gross_receipts", data_type: "decimal", required: 1 },
      { field: "cogs", data_type: "decimal", required: 0, notes: "Form 1125-A" },
      { field: "deductions_total", data_type: "decimal", required: 1 },
      { field: "taxable_income", data_type: "decimal", required: 1 },
      { field: "total_tax", data_type: "decimal", required: 1 },
      { field: "payments_and_credits", data_type: "decimal", required: 1 },
      { field: "balance_due", data_type: "decimal", required: 1 },
      { field: "provision_journal_ref", data_type: "string", required: 0, notes: "The ADOC.JRNL.ADJ that booked current tax (IAS 12.12 / ASC 740)" },
      { field: "filed_date", data_type: "date", required: 0 },
      { field: "filing_reference", data_type: "string", required: 0 },
      { field: "ledger_extract_hash", data_type: "string", required: 1, standard_ref: "TAX-2" },
      { field: "population_count", data_type: "integer", required: 1 },
    ],
    legs: [],
  }),

  TYPE({
    type_code: "TAXDOC.CBCR.FILING",
    family: "tax",
    short_name: "Country-by-Country Report",
    purpose: "MNE group filing per tax jurisdiction. Filed within 12 months of the reporting fiscal year end.",
    numbering: "CBCR-{YYYY}",
    requires_ledger: 0,
    next_move_type: null,
    next_move_trigger: "none",
    approval_gate: "hil",
    standard_ref: "Dir. (EU) 2016/881 Annex III Tables 1-3; OECD CbC XML schema",
    fields: [
      { field: "reporting_fiscal_year", data_type: "integer", required: 1 },
      { field: "mne_group_name", data_type: "string", required: 1 },
      { field: "ultimate_parent_jurisdiction", data_type: "string", required: 1 },
      { field: "filing_role", data_type: "enum", required: 1, enum_values: ["ultimate_parent", "surrogate", "local"] },
      { field: "table1_jurisdictions", data_type: "array", required: 1, notes: "[{jurisdiction, revenues_unrelated, revenues_related, revenues_total, profit_before_tax, tax_paid_cash, tax_accrued_current, stated_capital, accumulated_earnings, employees, tangible_assets, data_source}]", standard_ref: "Annex III Table 1" },
      { field: "table2_entities", data_type: "array", required: 1, notes: "[{entity_name, jurisdiction, tax_id, main_activity_codes}]", standard_ref: "Annex III Table 2" },
      { field: "table3_additional_info", data_type: "object", required: 0, standard_ref: "Annex III Table 3" },
      { field: "xml_payload_ref", data_type: "string", required: 1, notes: "document_id of the submitted XML" },
      { field: "due_date", data_type: "date", required: 1 },
      { field: "filing_reference", data_type: "string", required: 0 },
    ],
    legs: [],
  }),

  TYPE({
    type_code: "TAXDOC.DAC6.DISCLOSURE",
    family: "tax",
    short_name: "DAC6 reportable arrangement",
    purpose: "Disclosure of a cross-border arrangement carrying an Annex IV hallmark.",
    numbering: "DAC6-{YYYY}-{seq}",
    requires_ledger: 0,
    next_move_type: null,
    next_move_trigger: "none",
    approval_gate: "hil",
    standard_ref: "Dir. (EU) 2018/822 Art 8ab(14)(a)-(h), Annex IV",
    fields: [
      { field: "arrangement_name", data_type: "string", required: 1 },
      { field: "hallmark_codes", data_type: "array", required: 1, notes: "Annex IV codes engaged (A/B/C/D/E categories)" },
      { field: "first_step_date", data_type: "date", required: 1, standard_ref: "Art 8ab(14)(d)" },
      { field: "national_provisions", data_type: "string", required: 1, standard_ref: "Art 8ab(14)(e)" },
      { field: "arrangement_value", data_type: "decimal", required: 1, standard_ref: "Art 8ab(14)(f)" },
      { field: "concerned_member_states", data_type: "array", required: 1, standard_ref: "Art 8ab(14)(g)" },
      { field: "intermediaries", data_type: "array", required: 1, notes: "[{name, birth_date, birth_place, tax_residence, tin}]", standard_ref: "Art 8ab(14)(a)" },
      { field: "relevant_taxpayers", data_type: "array", required: 1, standard_ref: "Art 8ab(14)(a)" },
      { field: "summary", data_type: "string", required: 1, notes: "Abstract description; no trade secrets", standard_ref: "Art 8ab(14)(c)" },
      { field: "filing_reference", data_type: "string", required: 0 },
    ],
    legs: [],
  }),

  TYPE({
    type_code: "TAXDOC.PILLAR2.GIR",
    family: "tax",
    short_name: "GloBE Information Return",
    purpose: "Pillar Two top-up tax computation and allocation per jurisdiction.",
    numbering: "GIR-{YYYY}",
    requires_ledger: 0,
    next_move_type: null,
    next_move_trigger: "none",
    approval_gate: "hil",
    standard_ref: "Council Dir. (EU) 2022/2523 Art 44; OECD GloBE Information Return schema",
    fields: [
      { field: "reporting_fiscal_year", data_type: "integer", required: 1 },
      { field: "group_name", data_type: "string", required: 1 },
      { field: "filing_entity", data_type: "string", required: 1 },
      { field: "jurisdiction_results", data_type: "array", required: 1, notes: "[{jurisdiction, globe_income, adjusted_covered_taxes, etr, substance_exclusion, top_up_tax}]" },
      { field: "total_top_up_tax", data_type: "decimal", required: 1 },
      { field: "safe_harbours", data_type: "array", required: 0 },
      { field: "xml_payload_ref", data_type: "string", required: 1 },
      { field: "due_date", data_type: "date", required: 1 },
      { field: "filing_reference", data_type: "string", required: 0 },
    ],
    legs: [],
  }),

  TYPE({
    type_code: "TAXDOC.AUDIT.FILE",
    family: "tax",
    short_name: "Tax audit file export",
    purpose: "Machine-readable extract of the books for an authority: SAF-T, FEC or GoBD. The document is the export, hashed, so a later audit sees exactly what was handed over.",
    numbering: "SAFT-{YYYY}-{seq}",
    requires_ledger: 0,
    next_move_type: null,
    next_move_trigger: "none",
    approval_gate: "accounting",
    standard_ref: "OECD SAF-T; FR LPF Art A47 A-1 (FEC); DE GoBD; Dir. 2006/112/EC Art 247",
    fields: [
      { field: "standard", data_type: "enum", required: 1, enum_values: ["oecd_saft", "saft_pt", "saft_pl", "saft_at", "fec_fr", "gobd_de"] },
      { field: "period_start", data_type: "date", required: 1 },
      { field: "period_end", data_type: "date", required: 1 },
      { field: "generated_at", data_type: "date", required: 1 },
      { field: "file_hash", data_type: "string", required: 1 },
      { field: "record_count", data_type: "integer", required: 1 },
      { field: "requested_by", data_type: "string", required: 0, notes: "Authority / auditor reference" },
    ],
    legs: [],
  }),
```

## 10.6 Code changes the catalog alone does not carry

Four edits outside `xdoc-catalog.js`. Without them the family is cosmetic.

**1. `documents/xdocs.js:26`** — the exported family list must include the new family:

```js
const FAMILIES = ["accounting", "warehouse", "operations", "tax"];
```

**2. `documents/xdocs.js` — `validate()`** — add the TAX-1 guard and the nil-return case.
Insert **immediately before the `return { ok: failures.length === 0, ... }` statement**, i.e.
*after* the balance `if/else` chain — not before it. The `NO_LEGS` failure is pushed inside
that chain, so a guard placed earlier cannot remove it.

```js
  // INVARIANT TAX-1: a taxdoc may only move tax clearing balances. A leg that
  // touches a P&L account is a modelling error, not a posting.
  if (type.family === "tax") {
    const TAX_ACCOUNTS = new Set(["2200", "2300", "2400", "2420"]);
    for (const leg of legs || []) {
      if (!TAX_ACCOUNTS.has(leg.account_code)) {
        failures.push({ code: "TAXDOC_PNL_LEG", message: `${leg.side} ${leg.account_code} — a taxdoc may only post to 2200/2300/2400/2420 (TAX-1)` });
      }
    }
    // A nil return legitimately posts nothing.
    if (type.type_code === "TAXDOC.VAT.RETURN" && data.return_type === "nil") {
      for (let i = failures.length - 1; i >= 0; i--) if (failures[i].code === "NO_LEGS") failures.splice(i, 1);
    }
    if (type.type_code === "TAXDOC.VAT.RETURN" && data.return_type === "amended" && !data.supersedes_doc_id) {
      failures.push({ code: "AMENDED_WITHOUT_ORIGINAL", message: "an amended return must name supersedes_doc_id and carry delta amounts (TAX-3)" });
    }
  }
```

**3. Period lock (prerequisite, small).** A taxdoc must not be filed against an open
period, otherwise the "return equals the books" invariant is unfalsifiable. This control
table belongs in **SQLite (`pat.db`)** with the rest of the Xdoc machinery — the ledger and
chart of accounts are in Postgres `ledger` schema, and `extract_hash` is the join between
the two:

```sql
CREATE TABLE IF NOT EXISTS period_locks (
  period_key   TEXT PRIMARY KEY,          -- YYYY-MM
  locked_at    TEXT DEFAULT (datetime('now')),
  locked_by    TEXT NOT NULL,
  extract_hash TEXT NOT NULL              -- hash of the ledger extract at lock time
);
```

`TAXDOC.VAT.RETURN.period_key` must exist in `period_locks` before `status = 'filed'`, and
`ledger_extract_hash` must equal `extract_hash` at that moment. If a later correction is
needed, it un-locks, posts, re-locks, and the next return is an `amended` delta.

**4. Tests — `tests/xdocs.test.js`** — the hard-coded counts change:

| Assertion | Line | New value |
|---|---|---|
| `xdocs.list().length` | 45 | **30** (18 + 12) |
| `byFamily("accounting").length` | 51 | 9 (unchanged) |
| `byFamily("warehouse").length` | 52 | 6 (unchanged) |
| `byFamily("operations").length` | 53 | 3 (unchanged) |
| add `byFamily("tax").length` | — | **12** |

New fixtures to add (same style as `invoicePayload`):

- `vatReturnPayload` — 2300 movement 1 000.00, 2200 movement 400.00, payable 600.00 →
  expects legs `debit 2300 1000.00 / credit 2200 400.00 / credit 2400 600.00`, balanced.
- a reclaimable variant → `debit 2300 400.00 / debit 2400 100.00 / credit 2200 500.00`.
- an ESL payload asserting `requires_ledger === false` and zero legs.
- a **negative test**: a taxdoc whose leg target is `4000` must fail with `TAXDOC_PNL_LEG`
  (this is the test that protects the invariant forever, so write it even if nothing else).

Also update §1 of `documents/XDOCS.md` and the header comment of `migrations/003_xdocs.sql`
to list four families — the docs are the contract other agents read.

## 10.7 Deterministic validation rules to add (no LLM, per project rule)

| Code | Rule | Blocking? |
|---|---|---|
| `TAXDOC_PNL_LEG` | legs ⊆ {2200, 2300, 2400, 2420} | yes |
| `PERIOD_NOT_LOCKED` | `period_key` present in `ledger.period_locks` | yes (on `filed`) |
| `EXTRACT_HASH_MISMATCH` | `ledger_extract_hash` ≠ current extract hash | yes |
| `AMENDED_WITHOUT_ORIGINAL` | `return_type=amended` requires `supersedes_doc_id` | yes |
| `PAYABLE_AND_RECEIVABLE` | both `vat_payable>0` and `vat_receivable>0` | yes |
| `RETURN_DOES_NOT_BALANCE` | `output_tax_declared` ≠ `input_tax_deductible` + `vat_payable` − `vat_receivable` | yes |
| `ESL_LINE_WITHOUT_VAT_ID` | an ESL line with no `customer_vat_id` | yes (Art 264(1)(b)) |
| `INTRASTAT_CN_NOT_8` | `commodity_code` not 8 digits | yes (2020/1197 Annex V) |
| `INFO_RETURN_TIN_MISSING` | 1099 without `recipient_tin` and no backup-withholding flag | warn → blocks filing, not creation |
| `TAXDOC_FX` | taxdoc currency ≠ entity functional currency | yes |

## 10.8 What NOT to build (explicitly out of scope for this change)

- **No customs module inside taxdoc.** Duty/import VAT is `ADOC.CUSTOMS.IMPORT` (IAS 2.11,
  VAT Dir. Art 178(e)), because it creates inventory cost and a receivable.
- **No BOI / beneficial-ownership document.** FinCEN's final rule of 2026-08-11 exempts US
  companies; storing BOI for US entities would be a data-protection liability with no
  legal basis.
- **No income-tax computation inside `TAXDOC.US.INCOME.RETURN`.** It records the filed
  position and links to the provision journal; the computation belongs to the tax
  workstream (ASC 740 / IAS 12), not to the document layer.
- **No national VAT-return box model.** `TAXDOC.VAT.RETURN` stores the *economic* figures
  (Art 250); boxes are a mapping table per country, added when the first country goes live.
- **No re-implementation of ESL in 2030.** `TAXDOC.VAT.ESL` stays `approved` now; when the
  ViDA digital reporting requirements start (Art 271a/271b), flip it to `deprecated` and
  let `TAXDOC.VAT.RETURN` + the DMR transmission carry the data.

## 10.9 Definition of done for the implementing agent

1. `migrations/004_taxdocs.sql` applied; `family='tax'` rows seed without error on a clean DB
   **and** on a DB that already has the 18 defaults (idempotent `seed()`).
2. `seed.sql` has `2400` and `2420`; `ACCOUNT_CODES` matches; `tests/xdocs.test.js:59`
   (every leg account exists in seed.sql) passes.
3. `xdocs.js` `FAMILIES` includes `tax`; `validate()` enforces TAX-1 and the amended/nil
   cases; the negative `TAXDOC_PNL_LEG` test exists and passes.
4. `xdocs.list({ family: "tax" }).length === 12`; total 30; all other counts unchanged.
5. `documents/tools.js` `list_xdocs` returns tax types with `family: "tax"` (it passes the
   filter through — no change needed, but verify).
6. `documents/XDOCS.md` documents four families and the TAX-1 invariant in one paragraph.
7. A `TAXDOC.VAT.RETURN` for a test period produces a balanced entry
   `Dr 2300 / Cr 2200 / Cr 2400` and its `next_move` is `ADOC.PAY.OUT` with
   trigger `hil_required`.

---

*Part 10 added 2026-11-27. Owner: `cons_acc`. TAX-1…TAX-5 are hard constraints — a change
to any of them is a chart-of-accounts decision, not an engineering one.*

---

# PART 11 — Jurisdiction annotation: US / EU / Spain (added 2026-11-27)

Parts 1–10 were written as **US ** and **EU ** only. That is accurate for the standards but it
hides a third layer: in Spain the operative text is Spanish law, and a few documents exist **only**
in Spain. This part annotates the whole registry and fills the gap. Companion:
`documents/AUDIT_FORMS_REGISTRY.md` (v1.1, which carries the same annotation for audit forms).

## 11.1 The three regimes, in one line each

* **US** — does *not* prescribe a chart of accounts, a voucher format or bookkeeping form. It
  prescribes *presentation* (ASC / Reg S-X), *records* (IRC §6001) and *information returns*
  (1099/W-2/1120). Jurisdiction tag: `US`.
* **EU** — prescribes the **invoice** (Art 226) and the **annual accounts** (2013/34/EU
  Annexes III–VI). It does **not** prescribe bookkeeping form, retention length, VAT-return
  boxes or the audit file. Jurisdiction tag: `EU`; member state transposition: `EU·ES`.
* **Spain** — applies the EU rules through **PGC** (Plan General de Contabilidad), **LAC**
  (Ley 22/2015) and the **AEAT** forms. Spain *adds* documents the EU does not require.
  Jurisdiction tag: `ES`.

## 11.2 Annotation of each part

| Part / family | Jurisdiction | Why |
|---|---|---|
| §2 `SD-01…SD-30` source documents | `SD-22/23/24/25/26/28` = `EU` (Art 226/226b/218) · `SD-27/29` = `INTL·US` · `SD-11/12` = `EU` (UCC) | only the invoice is harmonised; the rest are commercial practice |
| §3.5/3.13–3.15 registers (VAT, FX, revenue, leases) | `INTL·EU·US` | accounting standards, no filing form |
| §4.1 IFRS statements | `EU` (Reg. 1606/2002 for listed groups) · `INTL` elsewhere | IFRS is not US GAAP |
| §4.2 EU annual accounts + management report | `EU·ES` | 2013/34/EU transposed by the **PGC** and the **Código de Comercio** |
| §4.3 US statements (ASC + Reg S-X) | `US` | SEC/GAAP only |
| §5.1 EU tax filings (VAT return, ESL, Intrastat, OSS, CbCR, DAC6/7/8, GIR, SAF-T) | `EU` (ESL/Intrastat/OSS) · `EU·ES` (national returns) | content is EU, the **form** is national |
| §5.2 US tax forms (W-9/1099/941/1120/5472/FBAR) | `US` | federal only |
| `TAXDOC.*` family (Part 10) | `EU`/`US` as marked per type; Spanish versions of each are the AEAT models (§11.3) | the family models *declarations*, not jurisdictions |
| Spain accounting layer | `ES` | §11.3 |

## 11.3 Spain — the missing documents and forms

| ID | Document / form | Jurisdiction | Note |
|---|---|---|---|
| ES-ACC-01 | **Cuentas anuales** per PGC (balance, P&L, ECPN, EFE, memoria) | `ES` | RD 1514/2007 (PGC); RD 1515/2007 (PGC Pymes); the four statements map onto 2013/34 Annexes III–VI |
| ES-ACC-02 | **Cuentas anuales consolidadas** (NOFCAC) | `ES` | RD 1159/2010 |
| ES-ACC-03 | **Formulación de cuentas** by the board + **informe de gestión** | `ES` | TRLSC; the audit report must opine on consistency (LAC art 5.1.f) |
| ES-ACC-04 | **EINF** — estado de información no financiera | `EU·ES` | Ley 11/2018 → being replaced by the CSRD/ESRS statement |
| ES-ACC-05 | **IAGC / IAR** — corporate-governance and directors' remuneration reports | `ES` | CNMV for listed companies |
| ES-ACC-06 | **Legalización de libros** (diario, inventarios y cuentas anuales, actas, registro de socios) | `ES` | presented to the Registro Mercantil; no US/EU equivalent |
| ES-ACC-07 | **Depósito de cuentas** at the Registro Mercantil | `ES` | the "publication" act that Art 30 of 2013/34/EU requires in Spain |
| ES-ACC-08 | **Libro de facturas** / billing records under **Verifactu** (RD 1007/2023) and **TicketBAI** | `ES` | software-level record, no US/EU equivalent |
| ES-ACC-09 | **Factura / Facturae (FACe)** | `EU·ES` | e-invoice for the public sector; **Ley 18/2022 (Crea y Crece)** B2B mandate pending |
| ES-ACC-10 | **SII** — Suministro Inmediato de Información | `EU·ES` | real-time ledger reporting of sales/purchase books (VAT) |

### Spanish tax models (the `TAXDOC` types, in their Spanish form)

| `TAXDOC` type | Spain | Jurisdiction |
|---|---|---|
| `TAXDOC.VAT.RETURN` | **Modelo 303** (periodic) + **390** (annual summary) | `EU·ES` |
| `TAXDOC.VAT.ESL` | **Modelo 349** (recapitulativa intracomunitaria / VIES) | `EU·ES` |
| `TAXDOC.INTRASTAT` | Intrastat via **Aduanas** (separate from 349) | `EU·ES` |
| `TAXDOC.VAT.OSS` | OSS/IOSS via the Spanish OSS portal | `EU·ES` |
| `TAXDOC.WHT.DECLARATION` | **111/190** (employment, professional), **115/180** (rents), **123/193**, **216/296** (non-residents) | `EU·ES` |
| `TAXDOC.US.INCOME.RETURN` | **Modelo 200** (corporate tax) + **202** (payments on account) | `ES` |
| `TAXDOC.CBCR.FILING` | Modelo 231 (CbCR) / 232 (related parties) | `EU·ES` |
| `TAXDOC.AUDIT.FILE` | SAF-T not adopted in Spain; the SII books + **legalización** play that role | `ES` |

## 11.4 What this means before coding

1. **Do not add a `jurisdiction` column with two values.** There are three: `US`, `EU`, `ES` —
   plus `EU·ES` for "EU rule, Spanish instrument". A VAT return is `EU·ES`; a 1099 is `US`; a
   legalización de libros is `ES`.
2. **`ES` is not a subset of `EU`.** Five documents (DA 11ª statement, legalización, depósito,
   Verifactu/TicketBAI, SII) have no EU or US equivalent and will be missed by any EU-only model.
3. **The invoice is the only `EU` document with field-level law.** Everything Spanish below the
   invoice is form-level (AEAT models), and the forms change by *orden* — version them by
   exercise, not by release.
