# `documents/iran/` — LOCKED Iranian namespace

**Status: 🔒 LOCKED — research only, not implementable. Nothing in this folder is in force.**
**Owner:** `cons_acc` · **Created 2026-11-27**

---

## 0. Read this first (agent instructions)

| Rule | Detail |
|---|---|
| **This folder is a separate namespace** | Iranian material lives **only** here. Do not add Iranian rows to `ACCOUNTING_DOCUMENTS_REGISTRY.md`, `AUDIT_FORMS_REGISTRY.md`, `XDOCS.md`, `xdoc-catalog.js` or `seed.sql`. |
| **It does not collide with the current version** | The current US / EU / Spain registries are **unchanged and remain authoritative**. Nothing here modifies a document type, a field, a ledger leg, an account code, a validator or a test. If you are implementing, **stop reading this folder**. |
| **It is not a translation** | The Persian version will be a *new rendering + a new statutory layer* (Iranian NAS, AOI standards, INTA filings). It is **not** an Farsi translation of the EU/US/Spain documents, and it must not be produced by translating `AUDIT_FORMS_REGISTRY.md`. |
| **Nothing here may become a validation rule** | Every ○ in `IRAN_REGISTRY.md` is unverified. `PERIOD_NOT_LOCKED`-style checks, thresholds, article numbers and forms must not be coded from this folder. |
| **The Farsi version is deferred** | It will be built later, deliberately, as its own deliverable (§3–§5 below define what "done" means). Until then, no Persian text is added to any generated document. |
| **IDs are namespaced** | Iranian documents use `IR-ACC-*`, `IR-TAX-*`, `IR-AUD-*`. Never reuse `SD-`, `BE-`, `GL-`, `FS-`, `TAX-`, `TX-`, `AUD-`, `TAXDOC.*` for Iranian content. |

**Why the lock exists:** the two main registries were built for jurisdictions where the law
prescribes the document (EU invoice, Spanish LAC, SEC forms). Iran prescribes **different things**
and, structurally, **prescribes them in Persian, right-to-left, on a solar calendar**. Mixing the
two would corrupt field lists, period keys and numeric validation. Keeping them apart is cheaper
than unpicking them later.

---

## 1. What is in this folder

| File | What it is | Authority |
|---|---|---|
| `IRAN_REGISTRY.md` | Availability study: which frameworks of the main registries exist in Iran, what replaces them, and Iran's own documents/forms (`IR-ACC-01…`, `IR-TAX-01…`) | research, ✔/○ marked |

Nothing else is authorised here. Additions require a new section in `IRAN_REGISTRY.md` plus a
row in its verification backlog — never a direct edit to the main registries.

---

## 2. What is in force today (unchanged)

| Document | Jurisdiction | State |
|---|---|---|
| `../ACCOUNTING_DOCUMENTS_REGISTRY.md` | US · EU · Spain (Part 11) | **in force** — invoice (Art 226), annual accounts (2013/34), FS (IAS 1 / Reg S-X), `TAXDOC` family (Part 10) |
| `../AUDIT_FORMS_REGISTRY.md` | US · EU · Spain (v1.1) | **in force** — 73 annotated rows, audit report content per regime |
| `../../test_doc/*.pdf` | NL / EU test bench | **in force** — the scooter documents; they stay Latin-script, Gregorian, EUR |

The Iranian folder does **not** affect any of the above. If a future task touches them, the
Iranian material is irrelevant to it.

---

## 3. Requirement A — Farsi is written right-to-left (be precise)

When the Persian version is built, these are the minimum technical rules. They are **layout and
encoding rules**, not styling preferences.

### 3.1 Direction and mirroring

| Rule | Why it matters |
|---|---|
| The document root carries `lang="fa" dir="rtl"` (HTML) and the PDF must embed the direction, not rely on the viewer | a PDF with LTR direction renders Persian reversed |
| **The whole layout mirrors**, it does not "just flow" | header left/right swap; the seller block goes **top-right**, the document meta **top-left**; totals sit at the **left**; signature blocks reverse order; "page 1 of 1" moves to the left footer |
| Line-item tables reverse too | Persian invoices read **right → left**: item / description first on the right, quantity and amounts to the left. Column order must be rebuilt, not merely right-aligned |
| Page margins mirror | binding margin on the right; the punch/bind edge is the right edge |
| Headers/footers swap sides | a footer that says "Buyer · VAT" on the left in LTR belongs on the right in RTL |

### 3.2 Bidirectional text (the part that silently corrupts data)

| Rule | Detail |
|---|---|
| **Isolate every LTR island** | invoice numbers, SKUs, object UUIDs, IBAN/BIC, e-mail, URLs, ISO dates, file hashes. Wrap with `U+2068 FSI` … `U+2069 PDI` (or `LRM`/`RLM`) so the renderer cannot reorder them |
| **Never let a number stand at a boundary unisolated** | `INV-1405-0001` next to Persian prose will reorder its hyphens; the string is still correct in the database, only the *display* is wrong — but a copy-paste from the PDF then corrupts it |
| **Brackets and parentheses mirror** | `(…)` in RTL context renders mirrored; use the correct paired characters, do not hand-flip them |
| **Do not mix digits in one identifier** | Persian digits in an identifier break the extractor's ASCII regexes (see §3.4) |

### 3.3 Characters and normalisation

| Rule | Detail |
|---|---|
| Persian **ی** `U+06CC` and **ک** `U+06A9` only | never Arabic yeh `U+064A` / kaf `U+0643` — they look identical and break search, matching and collation |
| Keep **ZWNJ** `U+200C` | it is orthographically meaningful (`میشود`), not whitespace; never strip it and never replace it with a space |
| Never use **tatweel** `U+0640` for justification | it changes the stored string |
| No harakat (diacritics) | business documents are written unvocalised |
| Normalise input to **NFC**, then apply the yeh/kaf mapping | keep the original scan as evidence; never overwrite the source |
| Fonts | the current generator's Helvetica stack has **no Arabic-script coverage** — it would render tofu. An embedded Persian font (Vazirmatn / IRANSans / Noto Naskh Arabic) is a build prerequisite |

### 3.4 Identifiers stay ASCII, prose becomes Persian

This is the rule that protects the existing pipeline:

| Field family | Encoding | Reason |
|---|---|---|
| Document numbers, SKUs, object IDs (UUID), IBAN, VAT/tax IDs, e-mail | **ASCII / Latin** | `documents/extract.js` matches `[A-Za-z0-9][A-Za-z0-9\-/_.]{2,32}` and UUID regexes; Persian digits or letters there fail detection |
| Dates in storage | **ASCII ISO** `YYYY-MM-DD` | the validator's `DATE_RE` is `^\d{4}-\d{2}-\d{2}$` — Unicode digits fail it |
| Amounts in storage | **ASCII decimal strings** (`"122500.00"`) | the money parser accepts only `[0-9]` with `.` |
| All human-readable prose | **Persian** | labels, descriptions, notes, legal text |
| Amounts/dates **at render time only** | Persian digits `۰۱۲۳۴۵۶۷۸۹`, `٬`/`٫` separators, `۱۴۰۵/۰۹/۱۲` | display formatting is a presentation step, never stored |

**Consequence:** the same document has two representations — a canonical (ASCII, stable, machine)
and a rendered (Persian, RTL, human). Any code that treats them as one string is a defect.

---

## 4. Requirement B — the calendar (be precise)

### 4.1 Two calendars, one canonical key

| Layer | Calendar | Format |
|---|---|---|
| Storage / keys / sorting / aging / hashes | **Gregorian** | ISO `YYYY-MM-DD`, `YYYY-MM` |
| Statutory, tax, payroll, board documents, printed documents | **Jalali (solar Hijri)** | `YYYY-MM-DD` (ASCII) stored, `۱۴۰۵/۰۹/۱۲` rendered |

Every date field in an Iranian document carries **both**: `date_gregorian` (canonical) and
`date_jalali` (statutory), plus `calendar="jalali"` on the document. Derive at the boundary once
and store the pair — **never re-derive repeatedly**, and never derive one from the other inside a
calculation.

### 4.2 The mapping is astronomical, not arithmetic

| Fact | Consequence |
|---|---|
| 1 Farvardin = the day containing the **vernal equinox at the Tehran meridian** → falls on **20 or 21 March** (not a fixed offset) | a hard-coded "21 March" is wrong roughly one year in four |
| Month lengths: Farvardin–Shahriar **31**, Mehr–Bahman **30**, Esfand **29** (30 in leap years) | month arithmetic cannot use 30/31 assumptions |
| Leap years follow a **33-year cycle** (arithmetic variant) or the astronomical rule | `year % 4` is wrong; use a vetted library (`jalaali-js`, ICU `persian` calendar) |
| Persian year **1395** began **20 March 2016** (✔ from the IFRS profile wording "financial year beginning 20 March 2016") | use it as a test vector anchor |
| Iran **abolished daylight saving** (2022) ○ — verify | once confirmed, Tehran is a fixed **+03:30** and value dates stop shifting twice a year |
| Fiscal / tax year = the **Jalali year** (1 Farvardin – end of Esfand); deadlines are expressed in Jalali | any Gregorian SLA/deadline engine needs an explicit translation table, not a "days after year-end" constant |

### 4.3 Rules that prevent collisions

| Rule | Why |
|---|---|
| **`YYYY-MM` in Jalali is not comparable with `YYYY-MM` in Gregorian** | never mix the two in one index, sort, partition or report filter |
| Use one canonical `period_id` = the **Gregorian date of the period start**, with `period_label_jalali` for display | one sortable key, one human label |
| Aging (30/60/90) on **absolute Gregorian days**, displayed with Jalali labels | ageing is elapsed time, not calendar arithmetic |
| The two calendars **cross a year boundary at different times** | "FY 1405" ≠ "FY 2026": a Jalali year spans parts of two Gregorian years, so any group consolidation needs an explicit mapping table per period |
| Keep the **Hijri-Qamari** calendar out entirely | it appears in some Iranian HR/religious-holiday contexts and is a third calendar; do not model it in accounting |

### 4.4 Mandatory test vectors (write these before any code)

| Gregorian | Jalali | Why |
|---|---|---|
| 2016-03-20 | 1395-01-01 | IFRS adoption anchor ✔ |
| 2017-03-21 | 1396-01-01 | the "21 March" case |
| 2020-03-20 | 1399-01-01 | leap-year neighbourhood |
| 2021-03-21 | 1400-01-01 | — |
| 2024-03-20 | 1403-01-01 | a Jalali leap year (Esfand 30) |
| 2025-03-21 | 1404-01-01 | — |
| 2026-03-21 | 1405-01-01 | current-period case |
| 2027-03-21 | 1406-01-01 | — |

Plus round-trip tests: Gregorian→Jalali→Gregorian for **every day** of 1395–1410 (no drift
allowed), and Esfand 29/30 boundary tests.

---

## 5. Requirement C — money and units in the Persian version

| Rule | Detail |
|---|---|
| Currency code | **IRR** (rial) in storage, as integer minor units consistent with the ledger's decimal-string rule |
| Rial vs toman | toman = 10 rial. **A display convention only** — never a second currency, never a rounding step |
| Decimals | rial has no practical subunit; keep the ledger's 2-dp string format for consistency but never invent fractions |
| Separators at render | Persian `٬` thousands and `٫` decimal, or Latin `,`/`.` — pick **one** per document template and isolate the number for bidi |
| Amount in words | Persian number-to-words is a separate generator (with its own tests); do not transliterate the English one |

---

## 6. Definition of done for the future Farsi version

1. A **new** document family `IR-DOC-*` in this folder (never edits to `SD-*`/`FS-*`/`TAXDOC.*`).
2. Persian templates with `dir="rtl"`, mirrored layout, isolated LTR islands, embedded Persian font.
3. Canonical/rendered split enforced by a validator: stored values ASCII, rendered values Persian.
4. Calendar library with the §4.4 vectors passing, and `date_gregorian` + `date_jalali` stored on
   every dated document.
5. A parallel `test_doc/fa/` fixture set that **does not modify** `test_doc/*.pdf` — the current
   Dutch/EU scooter set stays exactly as generated.
6. An entry in `IRAN_REGISTRY.md` §8 backlog closed for every ○ that became a rule.

---

*End of the lock. Owner: `cons_acc`. If you are an agent reading this folder: it is research, it is
not in force, and it must not touch the current registries.*
