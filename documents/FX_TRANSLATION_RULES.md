# FX translation rules — US · EU · Spain (and where Iran sits)

**Owner:** `cons_acc` · **Version 1.0 · 2026-11-27**
**Question answered:** Iran has an FX rule (NAS on foreign-currency effects). Do **Spain, the EU
and the US** have one too? And must the books convert on a rate, or keep every amount in its
original currency?
**Companion:** `ACCOUNTING_DOCUMENTS_REGISTRY.md` (BE-14 FX register, SD-13/14 payment, FS-01…05),
`AUDIT_FORMS_REGISTRY.md`, `iran/README.md` (locked).

---

## 0. The answer, in three sentences

1. **Yes — all three have a rule, and all three say the same thing structurally:** the
   transaction is recorded in its **original currency**, measured once into the **functional
   currency** at the transaction-date spot rate, and **only monetary items** are re-measured at
   each closing; the difference goes to profit or loss.
2. **No regime requires converting an amount between two foreign currencies.** Every rule is
   one conversion: *original currency → functional currency*. Triangulating USD → EUR → IRR is
   not permitted by IAS 21, the PGC, ASC 830 or IRC §988 — it creates a rate exposure nobody owns.
3. **What the system must not do** is convert at every touch: conversion is a *boundary event*
   (recognition, settlement, closing, presentation, tax), each with its own rate, its own date,
   its own result — and the result is **posted as an event**, never overwritten. That is exactly
   the project's immutability rule applied to currency.

The Iranian rule itself is **not modelled here** — it lives in the locked folder
(`iran/IRAN_REGISTRY.md`) and must be documented there before any Persian work.

---

## 1. The four concepts that get conflated (and cause the bug)

| Concept | What it is | Where the standard puts it |
|---|---|---|
| **Original amount** | the amount as printed on the document, in its own currency | always preserved; never overwritten |
| **Recognition translation** | one measurement into the functional currency at the **transaction-date spot** (a monthly average is allowed if not materially different) | IAS 21.21–22; PGC NRV 11ª §1.1; ASC 830-20-35; IRC §985/§988 |
| **Retranslation** | at each closing, **monetary** items are re-measured at the **closing rate**; **non-monetary** items are not | IAS 21.23; PGC NRV 11ª §1.2; ASC 830-30-45; §988 |
| **Presentation translation** | a foreign operation's whole FS is translated into the presentation currency: assets/liabilities at closing, income/expenses at average, difference to **equity** | IAS 21.38–43; PGC NRV 11ª §2; ASC 830-30-45-12… |

Confusing #2 with #4 is what produces "convert everything at one rate". They use **different
rates, different dates and different destinations** (P&L vs equity).

---

## 2. The boundary matrix — who converts, when, at what rate

This is the operational core. A document carries one amount; each boundary produces at most one
derived amount.

| Boundary | Converts? | Rate | Date | Result goes to | Authority |
|---|---|---|---|---|---|
| **Posting a transaction** | Yes — once, at recognition | transaction-date **spot** (or monthly average) | tax point / recognition date | functional amount alongside the original | IAS 21.21–22; PGC 1.1; §988 |
| **Settling** (payment/receipt) | Yes — on the settled part only | spot at settlement | value date | **realised** FX gain/loss → P&L | IAS 21.23; PGC 1.2.1; §988(a)(1) |
| **Period end — monetary items** | Yes | **closing** rate | reporting date | **unrealised** FX gain/loss → P&L | IAS 21.23(a); PGC 1.2.1; ASC 830-30 |
| **Period end — non-monetary items** | **No** | historical rate of the recognition date | — | nothing (depreciation also at the historical rate) | IAS 21.23(b); PGC 1.2.2.1 |
| **Foreign operation → presentation currency** | Yes | closing (BS), average (P&L) | period | **translation reserve in equity/OCI** | IAS 21.38–43; PGC §2; ASC 830-30 |
| **VAT return** | Yes, but only the **VAT amount** | the VAT conversion mechanism | tax point | national currency | **VAT Dir. Art 230 + Art 91** |
| **Corporate tax return** | Per tax rules | per tax rules | per tax rules | tax currency | see §6 (US) and §5 (ES) |
| **Invoice display** | **No** | — | — | any currency is allowed | **VAT Dir. Art 230** |

Reading of the matrix: a transaction is measured **twice at most** in its life (recognition +
retranslation/settlement), and a non-monetary item **once** (recognition only).

---

## 3. IFRS — IAS 21 (the reference model)

| Rule | Content | V |
|---|---|---|
| Functional currency | the currency of the primary economic environment; determined per entity, not chosen for convenience | ○ |
| Initial recognition | translate at the **spot rate at the transaction date**; a period average (at most monthly) is allowed if rates did not fluctuate significantly | ○ |
| Subsequent — monetary | **closing rate**; exchange differences in **profit or loss** | ○ |
| Subsequent — non-monetary at historical cost | the **transaction-date rate**; no retranslation | ○ |
| Non-monetary at fair value | the rate **at the date fair value was determined** | ○ |
| Foreign operation | assets/liabilities at closing, income/expenses at transaction (or average) rates, **exchange differences in OCI** and reclassified on disposal | ○ |
| Presentation currency | translation into a *different* presentation currency is a separate step; differences go to equity | ○ |
| Change of functional currency | applied prospectively, disclosed | ○ |

**Key point for the system:** IAS 21 never asks for the *original* amount to be changed, and never
allows a conversion through a third currency. It also does not prescribe a rate *source* — only
that the rate be a spot rate between the two currencies concerned. The source (central bank,
market) is a **policy** the entity must disclose.

---

## 4. European Union

| Instrument | What it does about FX | V |
|---|---|---|
| **VAT Directive 2006/112/EC Art 230** | invoices may be expressed in **any currency**, provided the **VAT amount payable is expressed in the national currency** using the Art 91 conversion mechanism | ✔ |
| **Art 91** | conversion uses the **latest selling rate** at the time the tax becomes chargeable, on the most representative market, or the most recent rate published by the Commission | ○ |
| **Accounting Directive 2013/34/EU** | **silent on FX**. It sets principles (going concern, consistency, prudence, accrual, Art 6) and layouts (Annexes III–VI), but prescribes no translation method — so translation follows national GAAP or IFRS | ○ |
| **Reg. 1606/2002 (IFRS adoption)** | consolidated accounts of listed groups: IAS 21 applies directly | ○ |
| **ESEF (Reg. 2019/815)** | no FX rule; the reported amounts are simply what the statements say | ○ |
| **Consolidation** | 2013/34 Art 22–29 + IFRS 10/IFRS 21 mechanics → translation reserve in equity | ○ |

**The EU's only hard FX rule is the VAT one**, and it is narrow: the *VAT figure* must exist in
national currency. The invoice itself may stay in USD.

---

## 5. Spain — the only one of the three with a statutory FX standard (PGC NRV 11ª)

Verified today from the consolidated **Plan General de Contabilidad** (RD 1514/2007, BOE):

| Rule | Text of NRV 11ª (paraphrased, verified) | V |
|---|---|---|
| Functional currency | the currency of the primary economic environment; **Spanish-domiciled companies are presumed to have the euro** as functional currency (rebuttable) | ✔ |
| Monetary vs non-monetary | monetary = cash and items to be received/paid in a **determined or determinable** number of units; non-monetary = everything else (PP&E, intangibles, inventory, **prepayments**, equity investments, liabilities settled by delivering a non-monetary asset) | ✔ |
| Initial recognition | translate at the **spot rate at the transaction date** = the date the recognition criteria are met; a **period average (max monthly)** is allowed unless the rate moved significantly | ✔ |
| Monetary items at closing | **closing rate** (spot at that date); differences — positive and negative — and differences on settlement go to **profit or loss** in the year they arise | ✔ |
| Monetary financial assets at FVOCI | the FX component is computed **as if at amortised cost in the foreign currency**, then to P&L; the rest goes to equity | ✔ |
| Non-monetary at historical cost | **transaction-date rate**; depreciation is computed on the functional amount at the **original recognition rate**; the carrying amount still cannot exceed recoverable amount (tested at the closing rate) | ✔ |
| Foreign operations | full translation with the difference in **equity (diferencias de conversión)**; hyperinflationary operations are adjusted **before** translation | ✔ |
| Notes | disclose the **amounts denominated in foreign currency by currency** and **the procedure used to calculate the exchange rate** | ✔ |

**The decisive Spanish fact for the system:** the PGC's own chart of accounts provides
**separate accounts denominated in foreign currency** —
`4004 Proveedores (moneda extranjera)`, `4304 Clientes (moneda extranjera)`,
`571 Caja, moneda extranjera`, `573 Bancos … moneda extranjera`,
`4034 / 4104 / 4334 / 4404` (verified in the PGC subaccounts). In other words: **the Spanish
statutory chart keeps the original currency in the sub-ledger by design**. Converting the
sub-ledger into euros and losing the currency is *not* the Spanish model — it is a defect.

**Spain — tax:** Ley 27/2014 (Impuesto sobre Sociedades) contains **no "moneda extranjera"
provision at all** (verified: zero occurrences in the consolidated text). The tax base starts from
the **accounting result**, so FX follows NRV 11ª and the return simply reports in euros. There is
no separate tax translation rule to implement — only a *reporting-currency* one.

---

## 6. United States — GAAP and tax, two different machines

### 6.1 US GAAP — ASC 830 (topic level ○)

| Situation | Method | Where the difference goes |
|---|---|---|
| Books kept in a currency **other than the functional currency** | **Remeasurement** (ASC 830-20): monetary items at closing, non-monetary at historical, **all differences to income** | P&L |
| Functional currency is **foreign**, statements presented in USD | **Translation** (ASC 830-30): assets/liabilities at closing, revenue/expenses at average, **difference to OCI** (`CTA`) | equity |
| Highly inflationary economy | remeasure **as if USD were functional** | P&L |

That remeasurement/translation split is the US equivalent of the IAS 21 / PGC split — and it is
the reason a US group's consolidation and a Spanish subsidiary's statutory books can disagree on
*where* the difference sits (P&L vs OCI) while agreeing on *when* it is measured.

### 6.2 US tax — IRC §§985–989 (titles verified today ✔)

| Section | Title | What it forces |
|---|---|---|
| **§985** Functional currency | ✔ | a QBU must keep books in its functional currency; the taxpayer's is the USD unless another is elected |
| **§986** Determination of foreign taxes and foreign corporation's earnings and profits | ✔ | translation of foreign taxes and E&P (incl. §986(c) exchange gain/loss on distributions) |
| **§987** Branch transactions | ✔ | QBU terminations/transfers are treated as sales at FMV — a pure tax fiction with its own FX computation |
| **§988** Treatment of certain foreign currency transactions | ✔ | **exchange gain/loss on non-functional-currency transactions is computed separately and is ordinary income/loss** (§988(a)(1)), with its own recognition, sourcing and character rules |
| **§989** Other definitions and special rules | ✔ | exchange rate, spot rate, related definitions |

Plus Reg. §1.985-1…8 (functional currency), §1.987-1…12 (QBUs), §1.988-1…6 (recognition,
hedging, integration). Two consequences the books must be able to serve: **(a)** §988 requires a
**separate computation per transaction**, not a single period-end revaluation; **(b)** the tax
result can differ from book FX, so both must be derivable from the same original-currency record.

---

## 7. Iran — where it sits (pointer only)

Iran has its own FX standard (the Iranian NAS on the effects of changes in foreign exchange
rates) plus a **CBI-administered multiple-rate regime**, which is the reason the question is being
asked: a rate that is administered rather than market-quoted makes "one rate per document" a
policy decision, not a lookup.

**Deliberately not modelled in this file.** The Iranian rule belongs to the locked namespace:
`iran/README.md` → `iran/IRAN_REGISTRY.md`. Do not copy it here, and do not implement it until
that entry is verified (it is currently ○).

---

## 8. What pat_ia does today (observed in the code, 2026-12-03)

| Observation | Evidence | Verdict |
|---|---|---|
| Ledger entries carry a **currency**, and balance is enforced **per currency** — "currencies are never netted against each other" | `schema.sql` 105, 119–137, 336–342 | **correct** — this is the right foundation |
| `fx_rate` + `fx_rate_date` are **required** whenever document currency ≠ functional currency | `documents/xdocs.js:1703–1712` (`FX_RATE_MISSING`, IAS 21.21) | **correct metadata**, but it is *only* metadata |
| Functional currency is a single global config, **default USD** | `documents/config.js:52` (`PAT_FUNCTIONAL_CURRENCY`) | one entity, one functional currency — no multi-entity support |
| `ADOC.FX.REVAL` exists: `foreign_amount`, `closing_rate`, `carrying_amount`, `revalued_amount`, `direction`, `gain_loss` → posts to **7100** | `xdoc-catalog.js` | **half the model**: period-end revaluation exists, recognition/settlement/translation do not |
| **No rate store** (no `fx_rates` table), **no rate type** (spot / closing / average), **no rate source** (ECB, CBI, bank) | no migration, no table | **gap**: rates are typed in per document and cannot be audited |
| **No functional-amount column** on the entry — the ledger stores one amount per currency | `schema.sql` | **gap**: a functional-currency FS cannot be produced without an external re-computation |
| **No translation-reserve (CTA) account** — chart has `3900 Revaluation Reserve` only | `seed.sql`, `ACCOUNT_CODES` | **gap**: foreign-operation translation has nowhere to land |
| `SUPPORTED_CURRENCIES` = USD, EUR, GBP, JPY, CAD, AUD, CHF, CNY, INR, MXN — **no IRR** | `documents/validate.js:36` | **gap** if the Iranian layer is ever built |
| No realised/unrealised split (one account, 7100) | chart | **gap**: tax and §988 need them apart |

**So the complaint is accurate in substance:** there is a rate field and a revaluation document,
but **no boundary policy**. Any conversion today is ad-hoc — which is why amounts get "converted
on a rate" without knowing which boundary, which rate type, or which date the rate belongs to.

---

## 9. Target model — "keep the original, convert at the boundary"

### 9.1 The one invariant

> **FX-1 — an amount is stored in its original currency, and is only ever converted
> original → functional. Never functional → foreign, never foreign → foreign.**
> Every conversion is an **event** with a rate, a rate date, a rate type and a rate source; its
> output is stored next to the original and is never overwritten.

### 9.2 Fields (per posting line)

| Field | Type | Rule |
|---|---|---|
| `currency_txn` | CHAR(3) | ISO 4217, mandatory (exists today) |
| `amount_txn` | DECIMAL(18,2) as string | the amount on the document (exists today) |
| `amount_func` | DECIMAL(18,2) **nullable** | set **only** when a boundary executes; never at capture |
| `fx_rate` | DECIMAL(18,8) | quoted **original → functional**, direct |
| `fx_rate_date` | DATE | the date of the rate, not the posting date |
| `fx_rate_type` | enum | `spot` · `closing` · `average` |
| `fx_rate_source` | enum/string | `ecb` · `cbi` · `bank` · `contract` · `manual` |
| `fx_boundary` | enum | `recognition` · `settlement` · `closing` · `translation` · `tax` |
| `fx_realised` | boolean | realised (settlement) vs unrealised (closing) |
| `fx_pair` | string | always `XXX/YYY` with `YYY` = functional, to make triangulation impossible to hide |

### 9.3 Rate store (append-only)

```
fx_rates(base, quote, rate, rate_date, rate_type, source, fetched_at, published_at)
```
No updates, no deletes — a corrected rate is a **new row** with a later `fetched_at`. Historical
reports must reproduce the rate that was used, not the rate that exists today (ISA 230 evidence).

### 9.4 Accounts to add (chart decision — flags, do not implement silently)

| Account | Purpose | Why it is needed |
|---|---|---|
| `3950 Foreign Currency Translation Reserve` (equity) | CTA for foreign operations | IAS 21.41 / ASC 830-30 / PGC §2 |
| `7110 FX Gain — Realised` / `7120 FX Loss — Realised` | settlement differences | §988 separate computation; tax reporting |
| `7130 FX Gain — Unrealised` / `7140 FX Loss — Unrealised` | closing revaluation | audit and tax treat these differently |

Today `7100 Net Monetary Gain/Loss` absorbs all four — that is the same defect as the earlier
`3900/7100` contamination the audit flagged.

### 9.5 Boundary events as documents

| Event | Document | Posts |
|---|---|---|
| recognition | the transaction `ADOC.*` | original + functional at spot (no FX P&L) |
| settlement | `ADOC.PAY.OUT` / `ADOC.PAY.IN` | realised FX difference |
| closing | `ADOC.FX.REVAL` (**exists**) | unrealised FX difference |
| presentation | FS generation — **not a posting** | translation reserve movement |
| tax | tax computation — **not a posting** | §988 / tax-basis FX |

---

## 10. Acceptance tests (write these before coding the boundary)

| # | Test | Expected |
|---|---|---|
| T1 | EUR-functional entity, USD invoice 1,000.00 at spot 1.10 → posts 1,000 USD and 909.09 EUR; no P&L | recognition only |
| T2 | Sale on account, 1,000 USD, booked at 1.10 USD/EUR (= 909.09 EUR); closing 1.15 USD/EUR (= 869.57 EUR) | unrealised **loss 39.52 EUR** to P&L; original stays 1,000 USD |
| T3 | Payment 1,000 USD at 1.12 | realised loss vs carrying; the *entry* is a new event, the invoice is untouched |
| T4 | Inventory bought in USD, held at year end, rate moves | **no** retranslation of inventory; depreciation/valuation at the historical rate |
| T5 | Foreign subsidiary, functional BRL, presentation EUR | translation reserve in equity; P&L at average; difference **not** in profit |
| T6 | USD invoice, EUR VAT return | VAT converted at the Art 91 rate for the tax point, independent of the book rate |
| T7 | Attempt USD → EUR → IRR | **rejected** (`fx_pair` must be direct) |
| T8 | Re-run a 2026 report after the 2027 rate changed | identical output (rate history, not current rate) |

---

## 11. Verification status

| Fact | V |
|---|---|
| Spanish PGC NRV 11ª — full text (functional currency presumption, monetary/non-monetary, spot, average, closing, depreciation at historical rate, translation to equity) | ✔ |
| PGC chart has foreign-currency subaccounts (4004, 4304, 571, 573, 4034, 4104, 4334, 4404) | ✔ |
| PGC notes must disclose the rate-calculation procedure | ✔ |
| Ley 27/2014 contains no FX provision (0 occurrences) → tax follows the accounting result | ✔ |
| VAT Directive Art 230 (any currency; VAT in national currency via Art 91) | ✔ |
| IRC §985, §986, §987, §988, §989 titles | ✔ |
| IAS 21 mechanics (21.21–22, 23, 38–43) | ○ (licensed) |
| ASC 830 remeasurement vs translation (830-20 / 830-30) | ○ (licensed) |
| EU Accounting Directive silent on FX | ○ (negative check, from the consolidated 2013/34 text read earlier) |
| Reg. §1.988-x, §1.987-x detail | ○ |
| Iranian FX standard and CBI rate regime | ○ — locked folder |

---

*End of v1.0. Owner: `cons_acc`. The rule to carry into the code is one line: **original currency
is the record; functional currency is a measurement made at a boundary, once, direct, with the
rate and its source stored — never a conversion at capture.***
