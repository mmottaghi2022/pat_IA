# Milestone — Accounting Documents Registry

Source of truth: `documents/ACCOUNTING_DOCUMENTS_REGISTRY.md` (v1.1, owner `cons_acc`).
That registry defines ~100 documents across six layers (SD evidence, BE prime entry,
GL ledger/control, FS statements, TX filings, RT retention) with field-level legal basis.

This milestone is how we get from the 18 placeholder Xdocs to a book that can actually
produce and receive statutory documents — without re-keying anything.

**Cardinal rule carried from the registry:** a Layer-5 filing must be *derivable* from
Layer 2–3 records. Any tax figure that cannot be traced to a `BE-*`/`GL-*` record is a
defect, not a workaround.

---

## M1 — `taxdoc` family (implemented in this change)

**Why first:** the registry's §7 lists the VAT return as blocker #1 — without it the return
is an off-system spreadsheet and GL-06 reconciliation is impossible.

| Deliverable | Detail |
|---|---|
| Fourth family | `family: 'tax'` added to the catalog CHECK via `migrations/004_taxdocs.sql` |
| 12 types | VAT return, OSS, ESL, Intrastat, WHT, US info return, US payroll, US income, CbCR, DAC6, Pillar Two GIR, audit file |
| TAX-1…TAX-5 invariants | A taxdoc may never touch a P&L account (only 2200/2300/2400/2420); it names its population; it never rewrites history; a declaration that moves no tax balance posts nothing; duty/import VAT enters via `ADOC.CUSTOMS.IMPORT`, not taxdoc |
| Period lock | `period_locks` in `pat.db`: a return can only be filed against a locked period whose `extract_hash` matches |
| Deterministic rules | `TAXDOC_PNL_LEG`, `PERIOD_NOT_LOCKED`, `EXTRACT_HASH_MISMATCH`, `AMENDED_WITHOUT_ORIGINAL`, `PAYABLE_AND_RECEIVABLE`, `RETURN_DOES_NOT_BALANCE`, `ESL_LINE_WITHOUT_VAT_ID`, `INTRASTAT_CN_NOT_8`, `INFO_RETURN_TIN_MISSING`, `TAXDOC_FX` |
| Chart of accounts | `2400 VAT Payable/(Receivable)`, `2420 Withholding Tax Payable` |

**Exit criteria (from §10.9):** 004 applies cleanly on a fresh DB *and* an existing one;
`xdocs.list({family:'tax'}).length === 12`, total 30, other counts unchanged; TAX-1 guard
plus the nil/amended cases enforced; negative `TAXDOC_PNL_LEG` test passes; docs updated.

**Deliberately not in M1:** customs, BOI, tax computation, national VAT box models,
ESL retirement under ViDA (§10.8).

---

## M2 — Fix the field-level defects in the existing 18  ✅ done

The registry §7 is blunt about these, and they are cheap now / expensive later:

* `COMMON` has `doc_date` but **no `tax_point_date`** (VAT Dir. Art 226(7)) and no
  `posting_period` split — the tax point, not the invoice date, drives the period.
* `currency` is required but there is **no FX rate + rate date** (IAS 21.21), so a
  multi-currency posting is unverifiable.
* No `document_hash`, `reverses_id`, `approved_by` on the envelope → the immutability rule
  is unenforceable at the document layer.
* `reference` is optional free text; VAT requires the sequential unique number, and a
  correction requires the corrected invoice number **as a structured field**.
* `ADOC.SAL.INVOICE` is under-specified for Art 226: quantity/nature, discounts per line,
  VAT category codes, exemption reason, ViDA 226(16)(17).

**Exit (met):** every Xdoc inherits the envelope (asserted for all 30 types); Adoc carry
`tax_point_date` + `posting_period` + `doc_number`; a foreign-currency document without
`fx_rate` **and** `fx_rate_date` is refused (`FX_RATE_MISSING`); the tax point must fall in
the posting period; `document_hash` must be a SHA-256 digest and `computeDocumentHash()` is
canonical (key-order independent); corrections are refused without `corrects_invoice_id`;
journals are refused without `reason_code`; and `ADOC.SAL.INVOICE` now carries the Art 226 /
ViDA content fields.

**Defect found while implementing:** `TYPE()` composed `fields` before spreading the type,
so `...t` overwrote it — the whole `COMMON` envelope had been silently dropped for every
type since the catalog was created. `doc_date` and `currency` were never enforced. Fixed,
with a regression test across all 30 types.

## M3 — The missing statutory types (blockers)  ✅ done

1. `ADOC.CUSTOMS.IMPORT` — import VAT receivable + capitalisable duty (IAS 2.11)
2. `ADOC.PAY.ROLL` + employee master (payroll is entirely absent today)
3. `ADOC.FA.*` — capitalisation, depreciation run, disposal, impairment (IAS 16)
4. `ADOC.REV.CONTRACT` — IFRS 15 contract asset/liability roll-forward
5. `ADOC.LEASE.*` — IFRS 16 / ASC 842
6. `ADOC.FX.REVAL` — per monetary item, producing 7100
7. `ADOC.WHT` — withholding (pairs with `TAXDOC.WHT.DECLARATION`)
8. `ADOC.INTERCO.*` — intercompany invoice/recharge/elimination
9. `ADOC.STOCK.VALUATION` — period-end valuation + NRV write-down
10. `ADOC.RECON.SUBLEDGER` / `ADOC.RECON.VAT` — gives project rule 4 a document

## M4 — Registry as data  ✅ done

Parse §2's master index into `registry_documents` (id, name, layer, legal basis,
retention, mapped xdoc_type, coverage status). Today "which documents are missing" is prose
in §7; after M4 it is a query, and coverage gaps are visible in the dashboard instead of
discovered during an audit.

## M5 — Layer 4: financial statements  ✅ done

> Layer-2 registers (BE-01/02/09/10) landed before M6, as the seam fix both M5 and the
> coverage map called for. See "Layer-2 registers" at the end of this document.

`FS-*` generation from the GL: statement of financial position, P&L/OCI, equity, cash flow,
notes. Each line traces to the accounts and events that produced it (IAS 1 / 2013/34
Annex III–VI / ASC 205–235).

## M6 — Layer 6: retention and audit trail  ✅ done

Immutability enforcement at the document layer, retention schedule per `RT-*`, period
freeze, machine-readable audit export (SAF-T / FEC / GoBD) — the `TAXDOC.AUDIT.FILE` type
already records that an export happened and what its hash was.

---

## Ordering rule

M1 → M2 → M3 in that order. M3 items each need their own approval because several create
new accounts (payroll tax payable, income tax payable, deferred tax), and a dead account is
worse than a missing one — the registry is explicit about that.

M4 can run in parallel with M3 at any time (it is metadata only). M5 is the first phase that
depends on M3 being materially complete, because a balance sheet is a claim about the
completeness of everything before it.


---

## M3 result

14 new Adoc types (2 landed just before the phase, 12 in it), catalog now **44 types**:
23 accounting · 6 warehouse · 3 operations · 12 tax.

| Added | Posts | Notes |
|---|---|---|
`ADOC.CUSTOMS.IMPORT` | Dr 1200 duty / Dr 2200 import VAT / Cr 2000 + Cr 2300 (postponed) or Cr 2000 duty+VAT (paid at import) | duty capitalised (IAS 2.11); the goods themselves still enter via the purchase invoice, so inventory is never double-counted |
`ADOC.FX.REVAL` | Dr/Cr the monetary account / Cr/Dr 7100 | one document per monetary item per period, so 7100 has a population instead of a lump |
`ADOC.PAY.ROLL` | Dr 6200 gross + employer / Cr 2150 net, Cr 2430 tax, Cr 2440 social | `PAYROLL_DOES_NOT_BALANCE` |
`ADOC.FA.CAPITALISE` | Dr 1500 / Cr 1002 or 2000 | |
`ADOC.FA.DEPRECIATION` | Dr 6100 / Cr 1590 | |
`ADOC.FA.DISPOSAL` | Dr 1590 + proceeds / Cr 1500 + gain or loss | `FA_DISPOSAL_DOES_NOT_BALANCE` |
`ADOC.REV.CONTRACT` | defer / recognise / contract_asset | IFRS 15.105-109 |
`ADOC.LEASE.RECOGNITION` | Dr 1610 / Cr 2050 | `LEASE_DOES_NOT_BALANCE` |
`ADOC.LEASE.PAYMENT` | Dr 2050 + Dr 6300 / Cr 1002 | `LEASE_PAYMENT_DOES_NOT_SPLIT` |
`ADOC.WHT` | Dr 2000 / Cr 2420 | → `TAXDOC.WHT.DECLARATION` |
`ADOC.INTERCO.INVOICE` | outgoing and incoming directions | separate population for eliminations |
`ADOC.STOCK.VALUATION` | Dr 5100 / Cr 1200 or 1220 | IAS 2.28-33 |
`ADOC.RECON.SUBLEDGER` | none | `SUBLEDGER_NOT_RECONCILED` — rule 4 now has a document |
`ADOC.RECON.VAT` | none | `VAT_RECON_MISMATCH` — makes the VAT return checkable |

13 accounts added to `seed.sql`, each posted to by a type that now exists (the registry's
rule: a dead account is worse than a missing one). `ACCOUNT_CODES` is now asserted **equal**
to the chart of accounts in both directions, which is what caught 8 accounts missing from the
allowlist (`1500`, `6100`, `1005`, `1010`, `1020`, `1030`, `3000`, `3900`).

Tax point requiredness was inverted to an exception list: only types that are *not supplies*
escape it, so a type added later is asked for a tax point rather than silently accepted
without one.


---

## M4 result

The registry's §2 master index is now a build artifact and a table:

```
scripts/parse-registry.js  ->  documents/registry-index.json   (95 documents)
documents/registry-map.js  ->  per-document coverage opinion  (why, not just what)
migrations/005_registry.sql-> registry_documents (SQLite)
```

`npm run registry:sync` re-parses the markdown; `tests/registry.test.js` fails if the
committed JSON drifts from it, so a registry edit cannot silently diverge from what the
system believes.

### Measured coverage

| Layer | Total | Covered | Partial | Missing | N/A |
|---|---|---|---|---|---|
1 evidence & commercial | 30 | 11 | 7 | 12 | 0 |
2 books of prime entry | 15 | 3 | 5 | 6 | 1 |
3 ledger & control | 13 | 5 | 1 | 5 | 2 |
4 financial statements | 10 | 0 | 0 | 10 | 0 |
5 tax & regulatory | 24 | 11 | 3 | 10 | 0 |
6 retention & audit trail | 3 | 0 | 0 | 2 | 1 |
**Total** | **95** | **30** | **16** | **45** | **4** |

Weighted coverage **41.8%** (partial counts half; N/A excluded from the denominator).

Three findings worth naming:

1. **Layer 5 is the most complete layer (11 covered).** That is the opposite of what one
   would guess from "we started with invoices" — it is a direct result of M1's taxdoc
   family, and it means filings are better covered than the registers that feed them.
2. **Layer 2 (prime entry) is the weak seam.** Sales/purchase daybooks, AR/AP sub-ledgers
   and aging are all missing, so tax filings currently have no per-line register behind
   them. This is the "return equals the books" risk the registry warns about, and it is
   now a countable number (6 missing) rather than a paragraph.
3. **Layer 4 is 0/10**, which is expected (M5) — and `dependencies(4)` now reports how
   many upstream gaps a balance sheet would inherit, so M5 can be scoped against fact.

`not_applicable` is used sparingly and always with a reason: the general ledger and trial
balance (the system *is* them), the cash book (derived), immutability (a property, not a
filing). Marking a real gap as N/A would be the one way to fake this metric.


---

## M5 result

Five statement types (family `reporting`), a renderer, and the articulation rules.

| Type | Derived from | Posts | Coverage |
|---|---|---|---|
`FS-01` statement of financial position | trial balance | no | covered |
`FS-02` statement of profit or loss | trial balance | no | covered |
`FS-03` changes in equity | opening + result + movements | no | partial — closing entries are not a document |
`FS-04` statement of cash flows | P&L + movement sections | no | partial — sections are supplied, not auto-derived |
`FS-05` notes | authored | no | partial — disclosures are not generated |

### What the renderer refuses to do

* **Balance by adjustment.** If assets ≠ liabilities + equity it reports the difference.
  It does add one honest line: the *unclosed period result* goes into equity, because
  before the year is closed the P&L accounts still carry it — without that, no interim
  balance sheet balances, and "plug it" is the wrong fix.
* **Invent figures.** With no trial balance supplied and no core DB, the tool returns
  `NO_TRIAL_BALANCE` rather than an empty statement.
* **Claim statutory completeness.** Every statement records `open_gaps` (the registry ids
  still missing) and `trial_balance_hash`. A statutory basis (`ifrs` / `eu_2013_34` /
  `us_gaap`) with gaps is refused (`STATUTORY_STATEMENT_WITH_GAPS`), and a statutory basis
  without a comparative is refused (`COMPARATIVE_MISSING`, IAS 1.38). A `management` basis
  is allowed — it just has to say what it is.

This is why M4 had to come first: the statement can only be honest about its inputs if the
system knows what is missing. Live, a derived balance sheet carries **59 open gaps**.

### Coverage now

95 documents · **32 covered · 19 partial · 40 missing · 4 n/a** · weighted **45.6%**
Layer 4: 2 covered / 3 partial / 5 missing (up from 0/0/10).

`dependencies(4)` still reports **23 upstream gaps** — daybooks, AR/AP sub-ledgers and
aging among them. That number is the honest caveat on every statement produced today, and
it is recorded inside each statement rather than in a footnote.


---

## Layer-2 registers (BE-01, BE-02, BE-09, BE-10)

The seam M4 exposed: Layer 5 was better covered than the registers feeding it, so a VAT
return had nothing per-line behind it and an aging did not exist at all.

| Type | Registry | Reconciles to |
|---|---|---|
`REG.VAT.SALES` | BE-01 sales daybook / VAT output register | 2300 movement |
`REG.VAT.PURCHASE` | BE-02 purchase daybook / VAT input register | 2200 movement |
`REG.AR.AGING` | BE-09 AR sub-ledger + aging | 1100 control account |
`REG.AP.AGING` | BE-10 AP sub-ledger + aging | 2000 control account |

`documents/registers.js` derives them; `render_register` returns a validated payload.

Rules: `VAT_LINE_TAX_MISMATCH` (tax ≠ base × rate per line, rounded at the minor unit —
two 33.33 lines total 13.34, not 13.33), `VAT_LINE_MISSING_TAX_POINT`,
`VAT_LINE_MISSING_CATEGORY`, `VAT_REGISTER_DOES_NOT_RECONCILE`,
`AGING_BUCKETS_MISMATCH`, `AGING_CONTROL_MISMATCH`, `AGING_TOTAL_MISMATCH`.

Aging buckets are computed from `as_of_date` − `due_date` and are inclusive at the
boundary (exactly 90 days is `d61_90`, 91 is `d90_plus`). An item with no due date is
reported as unbucketed, never silently placed in "current".

Coverage after this: **36 covered · 19 partial · 36 missing · 4 n/a · weighted 50.0%**.
Layer 2 went from 3/5/6 to **7 covered / 5 partial / 2 missing**. The two remaining
Layer-2 gaps are BE-05 (sales returns register) and BE-15 (tax register), both recorded
with reasons.


---

## M6 result

Layer 6 is not a filing; it is the property that makes every other layer admissible. Two
controls are enforced by **database triggers**, because a rule in application code is a
rule the next script bypasses:

```
documents_evidence_immutable  UPDATE of sha256 / stored_name / size_bytes /
                              original_filename / mime_type is refused
documents_no_delete           a document row can never be deleted
document_audit_no_update      the audit chain is append-only
document_audit_no_delete
```

Status, page count and converter metadata still move — those are facts *about* the
document, not the document. Verified on a real SQLite file:

```
document inserted           2f873098
sha256 update refused      document evidence is immutable…
size update refused        document evidence is immutable…
status update allowed      validated
DELETE refused             documents are evidence: they are retained, never deleted
```

**Retention** is a policy per class, seeded from the registry's §2 column and stamped when
the document's type becomes known (in the pipeline, not by a human later):

| Policy | Years | Basis |
|---|---|---|
`FIN-7Y` books, receipts, statements | 7 | VAT Dir. Art 247 (≥6y, national); IRC 6001 |
`STAT-10Y` statements and reports | 10 | Dir. 2013/34 Art 30 |
`PERM` contracts and governance | permanent | limitation periods; ASC 450 |

Where the registry gives a range ("6–10 y") the **upper end** is taken: disposing early is
unrecoverable, holding longer is not. An unknown document type falls to the longest finite
policy. A legal hold clears the expiry entirely, and expiry only makes a document
*eligible* for a recorded disposal decision — `canDispose()` always returns `allowed: false`,
because this system retains evidence.

**Audit export** (`documents/auditfile.js`): a canonical-JSON artefact containing the
document manifest, artifacts, the audit chain slice, the Xdoc catalog snapshot and the
registry coverage snapshot. Same period + same data ⇒ same bytes ⇒ same hash; the file is
written `0440` and re-verifiable from disk (`verifyAll`), so "here is exactly what we handed
over" is provable. Editing it after a `chmod` is caught by the hash — the test does exactly
that.

Tools: `export_audit_file`, `get_retention_status`.

Coverage: **36 covered · 20 partial · 35 missing · 4 n/a · weighted 50.5%**.
Layer 6: RT-01 N/A (immutability is a property), **RT-03 partial** (hashed export + enforced
retention exist; WORM storage and multi-decade format migration do not), RT-02 missing
(audit working papers belong to the auditor).

### The milestone is complete

M1 taxdoc · M2 envelope · M3 statutory gaps · M4 registry-as-data · M5 statements ·
Layer-2 registers · M6 retention. 205 tests, 0 failures.

What remains is not milestone work but the registry's **35 missing documents** — each with a
recorded reason, queryable via `get_accounting_registry`, and each needing a decision before
it is built (several require new accounts, and a dead account is worse than a missing one).


---

## Post-milestone: BE-05, BE-15, GL-10, GL-11

The last cheap gaps, plus the two provisions that make a balance sheet a claim rather than
an arithmetic exercise.

| Type | Registry | Posts | Rule |
|---|---|---|---|
`REG.SALES.RETURNS` | BE-05 sales returns register | no | `RETURNS_WITHOUT_ORIGINAL` — a credit note must name the invoice it returns (Art 219) |
`REG.TAX` | BE-15 tax register (current + deferred) | no | `CURRENT_TAX_MISMATCH`, `TOTAL_TAX_MISMATCH`, `ETR_MISMATCH` |
`ADOC.ECL.PROVISION` | GL-10 ECL | Dr 6400 / Cr 1130 (or reverse) | `ECL_ALLOWANCE_DOES_NOT_ROLL` |
`ADOC.PROVISION` | GL-11 provisions | Dr 6500 / Cr 2450, utilisation Dr 2450 / Cr 1002 | `PROVISION_DOES_NOT_ROLL` |

Four accounts added, each posted to by a type that exists: `1130` Allowance for Expected
Credit Losses (contra-asset), `6400` Impairment Loss, `2450` Provisions, `6500` Warranty &
Restructuring Expense.

Two decisions worth recording:

* **A loss year gets no ETR assertion.** `total_tax / profit_before_tax` is meaningless when
  profit is zero or negative, so the check is skipped rather than failed — a validation rule
  that fires on a legitimate loss year would be worse than no rule.
* **Provision utilisation pays cash, it does not hit the P&L twice.** `utilised` posts
  Dr 2450 / Cr 1002 rather than Dr 6500, which is the mistake that double-counts an expense
  and leaves the provision untouched.

**Layer 2 is now closed: 9 covered / 5 partial / 0 missing.**
Coverage overall: **40 covered · 20 partial · 31 missing · 4 n/a · weighted 54.9%**.
Layer 3: 7 covered / 1 partial / 3 missing (GL-09 impairment, GL-12 consolidation,
GL-13 closing checklist).


---

## Post-milestone: GL-09 impairment and GL-13 period close

| Type | Registry | Posts | Rule |
|---|---|---|---|
`ADOC.IMPAIRMENT` | GL-09 impairment test file | Dr 6600 / Cr 1690 (or reverse) | `IMPAIRMENT_DOES_NOT_ARISE`, `GOODWILL_REVERSAL_PROHIBITED`, `REVERSAL_EXCEEDS_PRIOR_IMPAIRMENT` |
`XDOC.PERIOD.CLOSE` | GL-13 closing checklist + approval matrix | no | `CLOSE_WITH_OPEN_ITEMS`, `CLOSE_WITHOUT_TRIAL_BALANCE`, `CLOSE_WAIVED_WITHOUT_APPROVAL`, `CLOSE_ITEM_COUNT_MISMATCH` |

Two accounts: `1690` Accumulated Impairment — PPE (contra-asset), `6600` Impairment Loss —
Non-current Assets.

Three decisions worth recording:

* **The write-down amount is checked against the shortfall**, not merely posted. An
  impairment that does not equal carrying − recoverable is refused, and so is an
  "impairment" of an asset worth more than its carrying amount.
* **Goodwill reversals are refused outright** (IAS 36.124). This is the only rule in the
  catalog that encodes a legal prohibition rather than a consistency check.
* **Closing is a control, not a status change.** `close_period` validates the checklist,
  refuses while anything is open, requires a named approver for every waiver, and then
  **locks the period against the trial-balance hash**. That lock is what makes
  `TAXDOC.VAT.RETURN` checkable: a return can only be filed against the books as they were
  at close, and re-closing against a different extract is refused (`PERIOD_ALREADY_LOCKED`)
  rather than silently re-locked.

Coverage: **42 covered · 20 partial · 29 missing · 4 n/a · weighted 57.1%**.
Layer 3 is now 9 covered / 1 partial / 1 missing — only GL-12 (consolidation) remains, and
it is genuinely a different project: it needs a group structure the system does not model.


---

## Post-milestone: TX-US-01 and TX-US-13

The two filings that are **inputs to other filings** — a 1099 is only as good as the W-9
behind it, and a treaty rate is only claimable with a residency certificate.

| Type | Registry | Posts | Rules |
|---|---|---|---|
`TAXDOC.PAYEE.STATUS` | TX-US-01 W-9 / W-8 series | no | `BACKUP_WITHHOLDING_NOT_FLAGGED`, `CHAPTER_NOT_DETERMINED`, `TREATY_RATE_WITHOUT_COUNTRY`, `TREATY_RATE_ABOVE_STATUTORY`, `CERTIFICATE_EXPIRES_BEFORE_ISSUE` |
`XDOC.TAX.RESIDENCY` | TX-US-13 Form 6166 | no | `RESIDENCY_WINDOW_INVALID`, `RESIDENCY_ISSUED_AFTER_VALIDITY` |

The rule that matters most: **a W-9 without a TIN is not invalid — it is a payee who must
suffer backup withholding.** Refusing it outright would push the payee record nowhere;
accepting it silently as "no withholding" would under-withhold. So the document is refused
unless `backup_withholding: "yes"`, which forces the decision into the record.

A rule I got wrong and fixed while testing: I first rejected a 6166 whose `issued_date` was
after `valid_from`. That is normal — a certificate covering calendar 2026 is issued during
2026. The incoherent case is issuing after the window has **closed**, which is what the rule
now checks. Worth recording, because it is the same failure mode as any over-eager validation:
it would have blocked the ordinary case while looking rigorous.

Coverage: **44 covered · 20 partial · 27 missing · 4 n/a · weighted 59.3%**.
Layer 5: 13 covered / 3 partial / 8 missing.
Catalog: 61 types across five families.


---

## Second real-document round: the purchase bench

`test_doc/purchase_test_doc/` — three purchase documents (PO → GRN → supplier invoice,
232,200.00 EUR, reverse charge) found the same class of defect as the first round, one layer
deeper: the vocabulary had no slots for the documents' own declared types.

| Document | Declared | Was classified as | Now |
|---|---|---|---|
`PO-2026-0151` | `purchase_order` | invoice (0.44) — a commitment looked like a payable | `XDOC.PO`, posts nothing |
`GRN-2026-0088` | `goods_receipt` | packing_list (0.50) | `WRDOC.GRN`, Dr 1200 / Cr 2100 |
`SINV-2026-0417` | `supplier_invoice` | invoice (0.88) — right answer, wrong reason | `ADOC.PUR.INVOICE` |

Migration 009 widens the taxonomy again (same rebuild choreography as 008: disarm the two
evidence triggers, park five child tables, rebuild, restore, re-arm). `REQUIRED_FIELDS` now
has entries for the three types — notably a purchase order needs a value but **not** an
invoice date, which is what previously made a PO fail as a broken invoice.

Two extraction defects surfaced, both from the same root cause — guessing from a rolling
window of lines:

* **Description drifted into addresses and delivery-note headers.** Fixed by anchoring the
  description block to the **last SKU-bearing line before the numeric row** — not the first
  (a document number like `DNOTE-88421` looks like a SKU) and not "the longest line" (which
  returned the fragment "Complete Vehicle (battery"). Column headers, `vendor part …` lines
  and part-number fragments are filtered; an all-caps line carrying a SKU is kept as content.
* **Quantities were null on receipts.** Warehouse layouts print bare counts
  (`ORDERED RECEIVED ACCEPTED` → `200 200 200 1100.00`) with no `EA` token. A bare-count
  fallback now takes the first integer before the first money column — after stripping
  UUIDs, SKUs and HS codes, because the first attempt read a UUID segment as a quantity of
  **4785**.

All three now: declared type at 0.99, both line items resolved to the object master,
`232,200.00` EUR agreed across the chain, validation PASS.

**Lesson worth keeping:** both rounds failed the same way — real documents declare their type
in a machine-readable block, and the system must either honour that declaration or have a
slot for it. Classification heuristics are the fallback, never the primary signal.
