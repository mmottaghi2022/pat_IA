# Iran — availability of the accounting & audit frameworks

> **🔒 LOCKED NAMESPACE — research only, not implementable.**
> This file lives in `documents/iran/` and is **not** part of the current US / EU / Spain
> registries. It does not modify any document type, field, ledger leg, account code, validator or
> test. The Persian (Farsi) version of the documents will be produced **later**, right-to-left and
> on the Jalali calendar — see `README.md` in this folder for the binding rules.
> Read the lock file first: `documents/iran/README.md`.

**Owner:** `cons_acc` · **Version 1.0 · 2026-11-27**
**Question answered:** of everything in `ACCOUNTING_DOCUMENTS_REGISTRY.md` and
`AUDIT_FORMS_REGISTRY.md`, **what exists in Iran, what replaces it, and what simply has no
Iranian counterpart.**
**Companion files:** `../ACCOUNTING_DOCUMENTS_REGISTRY.md`, `../AUDIT_FORMS_REGISTRY.md`, `../test_doc/`.
**Lock:** `README.md` (this folder) — rules for RTL, calendar, and the no-collision namespace.

---

## 0. Method, and what was actually reachable

| Source | Result |
|---|---|
| `ifrs.org` jurisdiction profile — Iran | ✔ **200** — full profile read (last updated **15 Dec 2016**) |
| `audit.org.ir` (Audit Organisation of Iran, AOI) | ✔ **200** — standards register read |
| `iacpa.ir` (Iranian Association of Certified Public Accountants) | ✔ **200** |
| `iica.ir` (Iranian Institute of Chartered Accountants) | ✔ **200** |
| `tax.gov.ir` + `intamedia.ir` (INTA, tax administration) | ✔ **200** — e-services list read |
| `seo.ir` (Securities & Exchange Organisation) · `codal.ir` (disclosure system) | ✔ **200** |
| `qavanin.ir` / `rc.majlis.ir` (statute portals) | reachable, not used for article text |
| `wipolex` (WIPO Lex) | ✘ 403 |
| `pwc.com` | ✘ 403 |

Marker convention: **✔** = read from the source today · **○** = article/topic level, not verified.

---

## 1. The answer in one table

| Framework | Available in Iran? | How |
|---|---|---|
| **IFRS Accounting Standards** | **Yes — mandatory for a defined population** ✔ | listed companies, banks, insurance and other financial institutions, from Iranian year **1395** (FY beginning **20 March 2016**), *with two optional modifications* ○. Consolidated FS: IFRS. **Separate/statutory FS: Iranian NAS** (because they are the tax filing basis) ✔ |
| **IFRS for SMEs** | **No** — Iranian NAS required for SMEs; IFRS for SMEs "under consideration" (2016) ✔ | |
| **Iranian National Accounting Standards (NAS / استانداردهای حسابداری ایران)** | **Yes** — the statutory GAAP ✔ | adopted by the **Audit Organisation of Iran (AOI)**, recognised by law as the standards-setter |
| **ISA (auditing standards)** | **Yes — adopted in substance, numbered like the IAASB suite** ✔ | AOI register shows 2410, 3400, 4400, 4410 and drafts of **800 / 805** (ISA numbers) |
| **ISQM / quality management** | Yes — AOI quality-control standards (NIGC-equivalent) ○ | |
| **IESBA Code of Ethics** | Yes — AOI "آیین رفتار حرفهای" + IACPA code ○ | |
| **US GAAP (ASC) / Reg S-X** | **No** | no SEC registrants; not a permitted domestic framework |
| **PCAOB forms / SEC filings** | **No** | no equivalent; CODAL is the disclosure channel |
| **EU Accounting Directive / Reg. 537/2014 / Spanish LAC** | **No** | Iran is not an EU/EEA member; no transposition |
| **EU tax machinery** (ESL, Intrastat, OSS, SAF-T) | **No** | Iran has its own VAT regime and its own e-invoicing system |
| **EU CSRD / ESRS** | **No**, but **not zero** | AOI publishes its own **sustainability disclosure standards** (استانداردهای افشای پایداری) ✔ |
| **Iranian tax law & returns** | **Yes** — the operative layer | Direct Taxes Act + VAT Act, administered by **INTA** |

**Bottom line:** Iran is an **IFRS-for-listed + national-GAAP-for-tax** jurisdiction. The audit
side follows the ISA family. Nothing from the US/SEC/PCAOB or EU/Spain layers is binding — but
the *document shapes* are familiar, because ISA-numbered standards produce ISA-shaped working
papers and reports.

---

## 2. Accounting layer

| Item | Status | Detail |
|---|---|---|
| Standards-setter | ✔ | **AOI** is recognised by law as the body that adopts accounting standards. IICA and IACPA are professional associations, not setters |
| Who must use IFRS | ✔ | all **listed** companies (TSE ≈ 320 issuers, Iran Fara Bourse ≈ 120), **banks, insurance companies, other financial institutions** — listed or not |
| From when | ✔ | Iranian year **1395** = FY beginning 20 March 2016 (large listed + financial institutions); other listed permitted 1395, required 1396 |
| Separate FS | ✔ | must follow **Iranian NAS** — explicitly because separate FS are "used to report information to the tax authority" |
| SMEs | ✔ | Iranian NAS; IFRS for SMEs *under consideration* (2016) |
| The "two optional modifications" | ○ | flagged on the IFRS profile but not described there; verify with the AOI IFRS portal (`portal.audit.org.ir/new/wfrmIFRS.aspx`) |
| Profile currency | ⚠ | IFRS Foundation profile **last updated 15 Dec 2016** — nine years stale. Treat every statement above as "as at 2016 unless reconfirmed by AOI/SEO" |
| Numbering trap | ✔ | Iranian NAS numbering does **not** follow IFRS numbering. Example: **Iranian standard No. 44 = leases** (IICA course listing) — i.e. IFRS 16's subject. Any IFRS↔NAS mapping must be built standard by standard, never by number |

**Consequence for an ERP:** one chart of accounts, **two reporting bases** — IFRS for the group /
listed layer and Iranian NAS for the statutory single-entity layer that feeds the tax return.
Modelling this as "one ledger, two FS layouts" is correct; modelling it as "one FS, two notes"
is not.

---

## 3. Audit layer

| Item | Status | Detail |
|---|---|---|
| Audit standards | ✔ | AOI register: **2410** (review of interim FS), **3400** (assurance on prospective information), **4400 / 4410** (agreed-upon procedures / compilation of financial information), **4400 revised 1403** (= 2024/25). Draft **800 / 805** out for consultation |
| What that means | ✔ | the numbering is the **IAASB numbering** — so working papers, the engagement file and the report structure match `AUDIT_FORMS_REGISTRY.md` §2–§5 |
| Who may sign | ○ | statutory audits are signed by **حسابدار رسمی** (certified public accountant, IACPA member) or an **official audit firm** (IACPA publishes the registers: *فهرست حسابداران رسمی*, *فهرست موسسات رسمی*) ✔ (the registers exist) |
| Inspector vs auditor | ○ | Iranian company law also has the **بازرس** (inspector) alongside the independent auditor — two different documents; do not collapse them |
| Report filed where | ○ | listed issuers: with the FS on **CODAL**; tax: with the annual return |
| Public oversight | ○ | AOI + IACPA disciplinary boards (هیأت عالی انتظامی / هیأت بدوی انتظامی) ✔ (bodies visible on iacpa.ir) |
| Sustainability assurance | ○ | AOI issues sustainability **disclosure** standards; the assurance standard for them was not verified |

---

## 4. Iran's own documents and forms — the equivalents

### 4.1 Books and statutory records

| ID | Iran | Note | V |
|---|---|---|---|
| IR-ACC-01 | **دفاتر قانونی** — daybook (روزنامه), ledger (کل), inventory book (دارایی) | kept in the statutory form, numbered/sealed (**پلمب**) before use; the tax office may **reject** books that do not comply | ○ |
| IR-ACC-02 | **صورتهای مالی** per Iranian NAS — balance sheet, P&L, equity statement, cash-flow statement, notes | statutory single-entity set | ✔ (framework) / ○ (layout) |
| IR-ACC-03 | **گزارش هیئت مدیره** (board of directors' report) | accompanies the FS | ○ |
| IR-ACC-04 | **گزارش بازرس** (inspector's report) | separate from the audit report | ○ |
| IR-ACC-05 | **گزارش حسابرس مستقل** (independent auditor's report) | ISA-shaped; filed with the FS | ✔ (standards) / ○ (form) |
| IR-ACC-06 | **CODAL disclosure** (سامانه اطلاعرسانی ناشران / کدال) | listed issuers' publication channel — Iran's EDGAR analogue; structured (XBRL) reporting ○ | ✔ (system) |
| IR-ACC-07 | **معاملات فصلی** books feeding the seasonal statement | see IR-TAX-04 | ✔ |

### 4.2 Tax returns and filings (INTA) — verified from the tax portal ✔

| ID | Iran | Equivalent in the other registries | V |
|---|---|---|---|
| IR-TAX-01 | **اظهارنامه عملکرد اشخاص حقوقی** — corporate income-tax return | US Form 1120 / ES Modelo 200 | ✔ |
| IR-TAX-02 | **اظهارنامه مالیات بر ارزش افزوده** — VAT return (VAT Act 1400/2021) | EU VAT return / ES Modelo 303 | ✔ (service exists) |
| IR-TAX-03 | **مالیات حقوق** — payroll withholding return | US 941 / ES 111–190 | ✔ |
| IR-TAX-04 | **صورت معاملات فصلی الکترونیکی** — quarterly transactions statement, **Direct Taxes Act art 169** | no US/EU equivalent — pure Iran | ✔ (portal text cites art 169) |
| IR-TAX-05 | **سامانه مودیان / صورتحساب الکترونیکی** — taxpayer system, e-invoice + cartable (کارپوشه) | EU e-invoicing (EN 16931) / ES Verifactu — different design, same idea | ✔ |
| IR-TAX-06 | **گواهی عدم بدهی** (tax clearance) and **گواهی بینالمللی عدم بدهی** | no US/EU equivalent | ✔ |
| IR-TAX-07 | **فرم تبصره ماده ۱۰۰** — small-business lump-sum return | — | ✔ |
| IR-TAX-08 | **اظهارنامه اجاره املاک** (rental income) | — | ✔ |
| IR-TAX-09 | **اظهارنامه مالیات بر درآمد مشاغل خودرو** | — | ✔ |
| IR-TAX-10 | **ثبت الکترونیکی اعتراضات و شکایات** — electronic objections against assessments | US Appeals / ES reclamación | ✔ |
| IR-TAX-11 | **اظهارنامه ارزش افزوده واردات / گمرک** — import VAT via customs | EU import VAT (SAD) | ○ |
| IR-TAX-12 | Transfer pricing / related-party file | EU CbCR-DAC / ES Modelo 232 — Iran has thin-capitalisation and related-party rules but no verified TP-document regime | ○ |

---

## 5. Mapping: what to substitute for the US/EU/Spain documents

| In the registries | In Iran |
|---|---|
`FS-01…FS-05` IFRS statements | same shapes for the **IFRS layer**; the **statutory** set follows Iranian NAS |
`FS-06` management report | **گزارش هیئت مدیره** |
`FS-07` ESRS sustainability statement | AOI **sustainability disclosure standards** (not CSRD/ESRS) |
`FS-08` audit report (LAC art 5) | **گزارش حسابرس مستقل** under AOI/ISA 700-equivalent; no DA 11ª statement, no KAM mandate verified |
`FS-09` ESEF iXBRL | CODAL structured disclosure ○ |
`FS-10` 10-K / annual report | CODAL filing + annual FS |
`TX-US-*` (1099/941/1120/5472/FBAR) | **IR-TAX-01/03/04/05** |
`TX-EU-*` (VAT return/ESL/Intrastat/OSS/SAF-T) | **IR-TAX-02/05/11** (no ESL, no Intrastat, no OSS) |
`TX-EU-07/08/10` (CbCR, DAC6, GloBE GIR) | not verified as Iranian obligations ○ |
`AUD-ENG/PLAN/EVID` (ISA-based) | **same**, because the standards are ISA-numbered ✔ |
`AUD-REP-*` (US/EU/ES variants) | AOI/ISA 700-series equivalents; the Spanish four-modality wording does not apply |
`AUD-REG-US-*` (SEC/PCAOB) · `AUD-REG-EU-*` · `AUD-ES-*` | **no equivalent** — replaced by AOI/IACPA registration, CODAL filing, INTA filings |
`TAXDOC.*` family (Part 10 of the accounting registry) | the types still work as a *model*; the Spanish/US/EU field lists do not. Iranian equivalents: IR-TAX-01…12 |

---

## 6. What does **not** exist in Iran

1. **PCAOB/SEC registration and forms** — no Form 1/2/3/4/5/AP, no 10-K/8-K/DEF 14A, no ICFR opinion regime.
2. **EU audit regulation** — no Reg. 537/2014, no EU-style transparency report obligation (IACPA/AOI registration plays part of that role) ○.
3. **EU tax machinery** — no EC Sales List, no Intrastat, no OSS/IOSS, no SAF-T export format.
4. **CSRD/ESRS, EU Taxonomy** — replaced by AOI sustainability disclosure standards.
5. **IFRS for SMEs** — not adopted.
6. **Spanish layer** — nothing (no LAC, no depósito de cuentas, no legalización, no SII, no Verifactu, no Facturae).

---

## 7. Practical consequences for the system (pat_IA)

1. **Fiscal year = Jalali year.** 1 Farvardin ≈ 20/21 March. Every period key, every tax deadline
   and every "prior year" comparison must be expressible in both calendars; the Gregorian cut
   moves by a day in leap years.
2. **Currency = IRR.** Record integer rial; the **toman** (= 10 rial) is a display convention, not
   a unit. Never store money as float (already a project rule) and never mix rial/toman silently.
3. **Two reporting bases, one ledger** — IFRS (consolidated/listed) and Iranian NAS (statutory,
   tax). The mapping is **not** 1:1 by standard number (cf. NAS 44 = leases).
4. **E-invoicing is a system integration, not a PDF.** The taxpayer system (سامانه مودیان) requires
   structured electronic invoices and a cartable; a PDF invoice is not the legal artefact there.
5. **Seasonal transactions statement (art 169) is a recurring filing** with no EU/US analogue — it
   belongs in the `TAXDOC` family as its own type, sourced from the purchase/sales registers.
6. **Statutory books and their sealing** constrain the ledger: sequential, numbered, not
   rewritable. This is compatible with the project's immutability rule — and is the strongest
   argument for it.
7. **The IFRS profile is from 2016.** Do not build a compliance rule that says "Iran requires
   IFRS for X" without re-checking AOI/SEO; nine years of regulation have passed.

---

## 8. Verification backlog

| Item | Why open | Close by |
|---|---|---|
| The "two optional modifications" to IFRS | not described in the IFRS profile | AOI IFRS portal / SEO circulars |
| Current list of Iranian NAS + IFRS mapping | standards register is JS-driven; only 44 = leases captured | AOI `codificated-standards?standardTypeCode=2` |
| AOI audit-standards list (full) | paginated register, 17 pages | AOI `standardTypeCode=1` |
| Direct Taxes Act arts 95/97/169/272 wording | statute portal reachable but not parsed | qavanin.ir / rc.majlis.ir |
| Audit obligation thresholds and who may sign | not verified | IACPA + SEO regulations |
| CODAL structured (XBRL) reporting scope | not verified | codal.ir issuer guides |
| VAT Act 1400 e-invoicing articles | portal shows the system, not the article text | INTA regulations |
| CbCR / TP filing if any | nothing found | INTA + AOI |
| Sanctions/access constraints on international standards texts | not researched | legal review, not accounting |

---



---

## 9. FX rule (RESERVED — locked)

Iran has its own standard on the effects of changes in foreign exchange rates, and a
**CBI-administered multiple-rate regime** (official / managed / market rates). That combination is
the reason the FX question exists at all: when the rate is administered rather than market-quoted,
"one rate per document" is a policy decision, not a lookup.

**Status: not documented, not verified, not implementable.** It must be researched here — in this
locked folder — before any Persian or Iranian FX work starts. The US/EU/Spain FX analysis lives
outside the lock, in `../FX_TRANSLATION_RULES.md` (§7 only points back here).

| # | Open question | Close by |
|---|---|---|
| 1 | Which Iranian NAS governs FX (number and current text)? | AOI standards register (`standardTypeCode=2`) |
| 2 | Which rate is the functional-currency rate for accounting: CBI official, CBI managed, or market? | CBI circulars + AOI guidance |
| 3 | What does the Direct Taxes Act require for translating foreign-currency transactions for tax? | INTA regulations |
| 4 | Is there a separate rate for customs / import VAT? | Customs (IRICA) |

---

*End of v1.1. Owner: `cons_acc`. The decisive facts here are two: **IFRS is mandatory for a
defined Iranian population but statutory single-entity FS follow Iranian NAS**, and **audit
standards are ISA-numbered** — everything else in these registries is replaceable.*
