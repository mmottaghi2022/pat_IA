# Kernel tool set — what exists, what accounting requires

**Owner:** `cons_acc` · **v1.0 · snapshot 2026-12-04 at commit `6e74eb8`**
**Method:** read-only review of `kernel/registry.js`, `kernel/execute.js`, `kernel/authority.js`,
`ledger/posting.js`, `documents/xdocs.js`. **No code was changed to produce this file.**
**Purpose:** the durable answer to "which tools must this kernel expose for a compliant accounting
system, and which are missing today", each gap tied to the standard that demands it.
**Companions:** `ACCOUNTING_DOCUMENTS_REGISTRY.md` (95 documents, 6 layers) ·
`AUDIT_FORMS_REGISTRY.md` · `FX_TRANSLATION_RULES.md` · `PROMPT_FX_IMPLEMENTATION.md`.

---

## 0. How to refresh this snapshot

The inventory is derived, not hand-typed. Re-run this before trusting the numbers after a merge:

```bash
node -e '
const {TOOLS}=require("./kernel/registry");
console.log(TOOLS.length, TOOLS.filter(t=>t.mode==="write").length, TOOLS.filter(t=>t.mode!=="write").length);
const c={}; for(const t of TOOLS)(c[t.category]||=[]).push(t.name+(t.mode==="write"?"*":""));
for(const [k,v] of Object.entries(c).sort()) console.log(`[${k}] ${v.join(", ")}`);
const {CATALOG}=require("./documents/xdoc-catalog");
const f={}; for(const t of CATALOG) f[t.family]=(f[t.family]||0)+1;
console.log("catalogue", CATALOG.length, JSON.stringify(f));'
```

If the total, the write/read split, or the category list differ from §1, the gaps below must be
re-checked before use — a tool may have closed one.

---

## 1. Inventory at the snapshot

**64 tools · 36 write · 28 read · 12 categories.** `*` = write.
**Catalogue it must serve:** 95 types — 31 accounting · 8 warehouse · 12 operations · 22 tax · 22 reporting.

| Category | n | Tools |
|---|---|---|
`object` | 8 | `create_object*`, `add_spec*`, `create_relation*`, `create_item*`, `create_bom*`, `add_bom_line*`, `set_item_supplier*`, `check_stock` |
`document` | 22 | `ingest_document*`, `get_document_status`, `get_document_summary`, `get_document_artifact`, `search_document_content`, `get_financial_extraction`, `validate_financial_document*`, `list_xdoc_types`, `get_accounting_registry`, `render_financial_statement`, `mail_summary`, `mail_inbox`, `get_cost_breakdown`, `get_workstation_benchmark`, `record_production_report*`, `render_register`, `export_audit_file*`, `get_retention_status`, `close_period*`, `propose_document_action*`, `create_order*`, `record_pi*` |
`inventory` | 1 | `record_stock_movement*` |
`ledger` | 2 | `record_invoice*`, `record_payment*` |
`query` | 7 | `get_followups`, `get_messages`, `get_ledger`, `list_pending`, `search_objects`, `lookup_bom`, `lookup_skill` |
`workflow` | 7 | `execute_sourcing_plan*`, `start_workflow*`, `advance_workflow*`, `amend_workflow*`, `list_amendments`, `approve_amendment*`, `hil_approve_all*` |
`decision` | 4 | `confirm_object*`, `decide*`, `delegate*`, `record_outcome*` |
`settings` | 6 | `list_people`, `declare_person*`, `set_person_role*`, `grant_person_permission*`, `describe_jurisdiction`, `set_jurisdiction_basis*` |
`party` | 3 | `set_vendor_terms*`, `create_party*`, `search_parties` |
`secretary` | 2 | `hs_lookup`, `hs_status` |
`communication` | 1 | `send_message*` |
`task` | 1 | `create_followup*` |

### The only tools that can reach the books

| Tool | What it can post | Contract it satisfies |
|---|---|---|
`record_stock_movement` | WRDOC receipt / issue / adjustment / transfer (has `currency`, `unit_cost`, `source_ref`, `context`) | **good** — the shape a posting tool should have |
`record_production_report` | production units/minutes → cost of conversion | partial |
`record_invoice` | payable / receivable | **weak** (see K2) |
`record_payment` | cash vs invoices | **weak** (see K2) |
`record_pi` | nothing (correct: proforma) | ✔ |
`record_invoice` / `record_payment` aside, `ADOC.*` (31 types) is otherwise unreachable |

---

## 2. Findings (evidence in the snapshot)

**K1 — the catalogue is nameable, not postable.** `list_xdoc_types` and
`get_accounting_registry` describe **95** document types; `propose_document_action` can *propose*
one ("records a proposal only — never writes to the ledger"). Apart from stock movements, invoice
and payment, **no `ADOC`/`TAXDOC` type can be posted**. No `post_xdoc`, no `post_journal_entry`,
no `reverse_event`.
*Erratum to the 2026-12-03 chat summary: "only 3 tools touch the ledger" is now **4**
(`record_stock_movement` landed in `6e74eb8`). The substance is unchanged: ADOC/TAXDOC remain
unpostable.*

**K2 — the two money posters contradict the contracts we wrote.**
`record_invoice` requires only `direction, party_name, total_amount` (+ optional `source_ref,
linked_order_id, linked_movement_ids, due_date`): **no `currency`, no tax amount, no tax point, no
`fx_rate`**. `record_payment` has `amount, method, cash_account_code, linked_invoice_ids` — **no
`fx_rate`**. `ledger/posting.js:69` defaults the line currency to `USD`. So these two bypass
§3.1 of the accounting registry (Art 226 content), Part 10 (`TAXDOC`), and the FX boundary model
(no `amount_func`). They are the weakest tools in the system and the only ones that write money
outside the catalogue.

**K3 — the FX model has no kernel tool.** `ledger.fx_rates`, `posting.postBoundary`, the three
`fx_*` column rules and `GET /api/fx/rates` exist; **zero** kernel tools read a rate, record a
rate, or post a boundary. A model cannot use what it cannot call.

**K4 — reporting stops at the four primary statements and four registers.**
`render_financial_statement` = `FS-01…FS-04` (balance sheet, P&L, equity, cash flow) with
`presentation_basis ∈ {management, ifrs, eu_2013_34, us_gaap}`. `render_register` =
`VAT.SALES, VAT.PURCHASE, AR.AGING, AP.AGING` only. No notes, no management report, no segments,
no consolidation, no tax return.

---

## 3. The standard tool set

Format: **tool — mode — standard — why**. P0 = blocks a close or a filing; P1 = required for a
compliant year-end; P2 = group/regulatory scale.

### A. Books, postings, integrity
| Tool | Mode | Standard | Why |
|---|---|---|---|
| `post_journal_entry` | W | double entry; IAS 1; ASC 205 | accruals, depreciation, reclass, provisions, corrections have no path |
| `post_xdoc` | W | 95-type catalogue; IAS 2/15/16/21/37; Art 226 | every catalogue type except invoice/payment/stock |
| `reverse_event` | W | immutability (project rule 3); ISA 230 | corrections otherwise require rewriting history |
| `verify_chain` | R | hash chain; ISA 230 | integrity is asserted, not checkable |
| `verify_subledger` | R | project rule 4; AR/AP/inventory/GRNI/FA/VAT = control | drift is undetectable today |
| `get_event` / `get_entries` | R | audit trail | balances are visible, evidence is not |
| `as_of_trial_balance` | R | reproducibility; ISA 230 | no way to prove what the books said |
| `get_period_status` | R | close control; IAS 10 | `close_period` writes, nothing reads |
| **P0** | | `post_journal_entry`, `post_xdoc`, `reverse_event`, `verify_subledger`, `get_period_status` | |

### B. Master data and policy
| Tool | Mode | Standard | Why |
|---|---|---|---|
| `list_accounts` / `upsert_account` (gated) | R/W | 2013/34 Annex III–IV; PGC | the chart lives only in `seed.sql`; no way to add `3950` or a VAT account |
| `list_tax_codes` / `upsert_tax_code` | R/W | Art 226(8)–(10); VAT categories | rates exist in a table, invisible to the kernel |
| `get_fx_rate` / `record_fx_rate` | R/W | **IAS 21.21; ASC 830; PGC NRV 11ª** | the rate store is unreachable |
| `set_fx_policy` | W | IAS 21; FX-1 | functional/presentation/rate-source is env-only |
| `get_party_tax_profile` / `upsert_party_tax` | R/W | Art 226(3)(4); W-9/W-8; IRC 1441 | VAT ID / TIN / treaty rate not tool-visible |
| `get_tax_calendar` | R | Art 250/252; IRC due dates | no deadline engine |
| **P0** | | `get_fx_rate`, `record_fx_rate`, `post_fx_boundary`, `upsert_account` (gated), `get_party_tax_profile` | |

### C. Sub-ledgers and reconciliations
| Tool | Mode | Standard |
|---|---|---|
`reconcile_bank` | W | IAS 7.45 |
`reconcile_subledger` | W | rule 4; ASC 310/405 |
`clear_grni` | W | IAS 2; three-way match |
`get_subledger` | R | IFRS 9; ASC 326 |
| **P0** | `reconcile_subledger` | |

### D. Measurement — the standards with no tool at all
| Tool | Standard |
|---|---|
`value_inventory` (+ NRV write-down) | **IAS 2.28–34; ASC 330-10-35** |
`run_depreciation` | **IAS 16.43–62; ASC 360** |
`test_impairment` | **IAS 36; ASC 360-10-35** |
`compute_ecl` | **IFRS 9.5.5; ASC 326-20** |
`recognise_provision` | **IAS 37; ASC 450** |
`accrue_lease` | **IFRS 16; ASC 842** |
`recognise_revenue_contract` | **IFRS 15.22–30; ASC 606** |
`compute_deferred_tax` | **IAS 12; ASC 740** |
| **P1** (P0 for a manufacturer: `value_inventory`, `run_depreciation`) | |

### E. Statements and disclosures
| Tool | Mode | Standard |
|---|---|---|
`render_financial_statement` *(exists, FS-01…04)* | R | IAS 1; 2013/34 Annex III–VI |
`render_notes` | R | **IAS 1.112–138; 2013/34 Art 16–18** |
`render_management_report` | R | 2013/34 Art 19–20; Reg S-K 303 |
`render_segment` / `render_eps` / `render_related_party` | R | IFRS 8; IAS 33; IAS 24 |
`render_consolidation` | R | IFRS 10; 2013/34 Art 22–29 |
`render_sustainability` | R | CSRD + ESRS |
`render_xbrl` | R | ESEF Reg. 2019/815; Reg S-T |
| **P0** | `render_notes` | |

### F. Tax filings — 22 `TAXDOC` types, zero tools
| Tool | Standard |
|---|---|
`compute_vat_return` / `file_vat_return` | **Art 250** |
`render_esl` | **Art 262–264** |
`render_intrastat` | Reg. 2019/2152 + 2020/1197 |
`render_oss` | **Art 369g** |
`render_cbcr` | Dir. 2016/881 Annex III |
`render_dac6` | Dir. 2018/822 Art 8ab(14) |
`render_globe_gir` | Dir. 2022/2523 Art 44 |
`render_wht_declaration` | national WHT; IRC 1441 |
`prepare_us_info_returns` | IRC 6041/6042/6045; 1099/1042-S |
`prepare_us_payroll` | IRC 3402/3301; 941/940/W-2 |
`prepare_us_income_return` | IRC 6012/6031/6037; 1120/1065/5472 |
| **P0** | `compute_vat_return`, `render_esl` | |

### G. Audit support
`build_pbc_pack` · `create_confirmation` (ISA 505) · `get_representation_data` (ISA 580 inputs) ·
`render_audit_report` (ISA 700/701/705/706; AS 3101; LAC art 5) · `grant_auditor_access`
(time-boxed, read-only; SEC § 210.2-06) · `export_audit_file` *(exists)*. **P1.**

### H. Controls
`check_segregation` (SoD; SOX 404; ISQM 1) · `place_legal_hold` (table `021_legal_hold` exists, no
tool) · `get_obligations` (which filings are due, per `describe_jurisdiction` basis). **P1.**

---

## 4. Design rules (apply to every tool above)

1. **Verbs, not nouns.** Four generic document verbs — `assemble` → `post_xdoc` → `reverse_event` →
   `query` — over the typed catalogue. **Never** 95 tools.
2. **Two-phase, always.** `propose_document_action` already refuses model-supplied amounts. Every
   new write tool must keep that: amounts come from the document, never from the prompt.
3. **Every read tool is `as_of`.** A balance without a timestamp is unreproducible (ISA 230).
4. **No tool may write `amount_func`.** Only `post_fx_boundary` may (FX-1). The structural grep in
   `tests/fx-structure.test.js:41` must be extended from `documents/` to `ledger/` and `server.js`.
5. **One document type per write.** A tool that can post "anything" is a tool that can post nothing
   verifiable.
6. **Every write returns evidence**: `document_id`, `event_id`, `hash`.

---

## 5. P0 payload sketches (so a future agent does not invent them)

| Tool | required | refuses |
|---|---|---|
`post_xdoc` | `xdoc_type`, `assembly_id`, `approved_by` | a payload not produced by assembly; a type whose `requires_ledger` is unmet |
`post_journal_entry` | `posting_period`, `entry_date`, `description`, `lines[]`, `created_by` | unbalanced per currency; a line on a non-leaf account; a closed period |
`reverse_event` | `event_id`, `reason`, `created_by` | reversing an already-reversed event; a reason shorter than N chars |
`verify_subledger` | `ledger ∈ {AR,AP,INVENTORY,GRNI,FA,VAT}`, `as_of` | a control account with no sub-ledger mapping |
`get_fx_rate` | `base`, `quote`, `rate_type`, `rate_date` | a pair where neither side is the functional currency; interpolating |
`record_fx_rate` | `base`, `quote`, `rate`, `rate_date`, `rate_type`, `source`, `created_by` | UPDATE/DELETE of an existing rate (append only) |
`post_fx_boundary` | `boundary`, `rate_type`, `rate_date`, `pair`, `entries[]` | `FX_TRIANGULATION`, `FX_NON_MONETARY_REVAL`, `FX_FUNCTIONAL_CONVERSION`, stale rate |
`compute_vat_return` | `period_key`, `jurisdiction`, `vat_id` | a period not locked; a return that does not reconcile to `2300/2200` |
`render_notes` | `framework ∈ {ifrs,eu_2013_34,us_gaap}`, `trial_balance`, `period` | a statement set whose disclosures reference accounts not in the TB |
`get_period_status` | `period_key` | — |

---

## 6. Sequence

| Tier | Tools | Cumulative effect |
|---|---|---|
**P0** (10) | `post_journal_entry`, `post_xdoc`, `reverse_event`, `verify_subledger`, `get_period_status`, `get_fx_rate`, `record_fx_rate`, `post_fx_boundary`, `compute_vat_return`, `render_notes` | the books can be closed, corrected and filed at all |
**P1** (14) | reconciliations, measurement (inventory, depreciation, ECL, provisions, leases, revenue, deferred tax), `render_esl`, `render_management_report`, `build_pbc_pack`, `create_confirmation`, `check_segregation`, `place_legal_hold` | a compliant year-end |
**P2** | consolidation, XBRL/ESEF, sustainability, CbCR/DAC6/GIR, US payroll and information returns | group and multi-regime scale |

> The 2026-12-03 chat summary counted P0 as 9 with the rate pair as one item; here it is **10
> tools**, which is the number to plan with.

---

## 7. Non-goals (deliberate)

* **No tool per filing regime.** `describe_jurisdiction` / `set_jurisdiction_basis` already route
  the basis; the tools stay regime-neutral and take `jurisdiction` as an argument.
* **No open `upsert_account` for the model.** Chart changes are a governance act — gate them the
  same way `PAT_FX_SPLIT_ACCOUNTS` gates the FX split.
* **No generic "convert currency" tool.** FX-1 forbids it.
* **No "fix the difference" tool.** A plug is exactly what the standards require you to disclose.
* **No Iranian/Persian/Jalali tools.** That layer is locked in `documents/iran/`.

---

## 8. Open questions this review cannot settle

| # | Question | Owner |
|---|---|---|
1 | Should `record_invoice`/`record_payment` be **replaced** by `post_xdoc` (and deprecated), or upgraded to carry `currency`, `tax_point_date`, `fx_rate`? | architect + `cons_acc` |
2 | Does `record_stock_movement` post through `post_xdoc`, or bypass the catalogue? (it delegates to the Rust core — the two paths must agree on `amount_func`) | architect |
3 | Is `render_financial_statement` fed by the kernel or by the caller's trial balance? (today: `trial_balance` is a required argument — the caller supplies the numbers, which weakens the evidence chain) | architect |
4 | Which P0 tool first — `post_journal_entry` or `post_xdoc`? (`post_journal_entry` unblocks corrections immediately) | architect |

---

*End of snapshot v1.0. Owner: `cons_acc`. Refreshed by §0, not by editing the tables above. If the
tool count differs from §1, re-run the review before using the gap list.*
