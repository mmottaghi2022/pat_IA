# M16 — Spanish customer advances and partial sales fulfilment: gap analysis

**Type:** investigation and specification. **No product code, schema, migration, account mapping, test or
configuration was changed.** Nothing committed or pushed. No worker activated.

Sources: `documents/ADVISORY_PREPAYMENTS_PARTIAL_DELIVERY.md` (406 lines, read in full), the repository, and the live
stores (`pat.db`, PostgreSQL `core`).

---

## 1. Executive conclusion

1. **Jurisdiction is verified as Spain** — but not where the advisory says. The setting lives in the SQLite store
   `./pat.db` (repo root), not `var/pat.db` (0 bytes) and not PostgreSQL. Row: `platform_settings.key='jurisdiction'`,
   `version=53`, `updated_by=admin`, `updated_at=2026-12-03 16:15:14`, basis `ES`, label `España`, PGC modelled.
   History shows v52 = `EU`, v53 = `ES`, reason *"Restoring the Spanish basis after the browser check"*.
2. **The advisory's two corrections are confirmed against the code, not just accepted.**
   - **G1 confirmed:** `ledger/posting.js` `payment_incoming` posts `Dr <cashAccount> / Cr 1100`. The advisory's
     `Dr 1002 / Cr 1100` is exact: `cashAccount` defaults to `1002`.
   - **G2/G3 confirmed:** the chart has **no 438, no 477, no 485, no 700, no 610, no 300, no 2160** anywhere in the
     repository (grep: zero hits for those codes outside prose). `2410` exists in `seed.sql` as *"Contract Liabilities
     (deferred revenue)"* — an IFRS 15 label carrying the PGC **485** meaning, mapped to nothing.
3. **A third defect the advisory does not name, and it is worse than G1:** revenue is recognised **at invoice**
   (`ledger/posting.js:549` `sales_invoice` → `Dr 1100 / Cr 4000`), while COGS is recognised **at shipment**
   (`documents/xdoc-catalog.js:574` `WRDOC.SHIP` → `Dr 5000 / Cr 1220`). Two different triggers for one delivery.
   PGC NRV 14ª requires **one** control-based event.
4. **The €1,000 advance cannot be recorded correctly today.** A prepayment credited to `1100` is a negative
   receivable; VAT is never accrued on collection (there is no advance VAT path at all); and there is no release
   mechanism to move `438 → 700`.
5. **M15 must be fixed first.** `apply_scoped` (`crates/patia-accounting/src/posting.rs`) returns success without
   `tx.commit()`. Any advance/delivery workflow built on it today would persist **nothing** while reporting success —
   proven in M15 by `platform.operation` 0→0 and `core.stock_movements` 1→1 across two "successful" posts.
6. **G1–G6 are independently confirmed**, with one correction to the advisory (G3's premise is imprecise: `2410` is
   not *wrongly used* for advances — it is **never used at all**; grep finds it only in `seed.sql`, the catalogue
   metadata and one register view).

---

## 2. Jurisdiction verification

| Item | Value | Evidence |
|---|---|---|
| Store | SQLite `./pat.db` (root) | `settings/jurisdiction.js:57` uses `db(pat).prepare("SELECT … FROM platform_settings …")`; `server.js:50` opens `patDbPath` |
| Basis | `ES` | `pat.db` → `platform_settings.value.basis = "ES"` |
| Version / actor / date | 53 / `admin` / `2026-12-03 16:15:14` | same row |
| Prior value | `EU` (v52) | `platform_settings_history` |
| Iran | separate locked namespace (`documents/iran/`) | not referenced by any ES path; no Iranian rule found in the ES posting code |

**Discrepancies with the advisory (both minor, both documented rather than assumed):**

- The advisory calls the store `platform_settings` without naming the engine. It is **SQLite**, not PostgreSQL.
  PostgreSQL `core` has **no** `platform_settings` relation (`to_regclass('public.platform_settings')` → empty).
- The advisory does not mention that `var/pat.db` is a **0-byte file**. An auditor looking there would conclude the
  jurisdiction is unset. The live store is `./pat.db`.
- Neither discrepancy changes the legal conclusion: the operative basis is **ES / PGC**.

---

## 3. Complete legal-source audit

### 3.1 Verified citations (✔) — count and classification

The advisory's header claims **17 verified**. §3 of the advisory contains **18 distinct ✔ citations**; I list the 18
and record that the declared count does not reconcile, rather than adjusting the report silently.

| # | Citation | Class | Operative content |
|---|---|---|---|
| 1 | LIVA art 75.Uno.1º | **explicit legal requirement** | tax accrues on *puesta a disposición* |
| 2 | LIVA art 75.Dos | **explicit legal requirement** | advance → tax accrues on collection, on amounts actually received |
| 3 | LIVA art 80.Dos | **explicit legal requirement** | base modified when operation left without effect or price altered |
| 4 | LIVA art 80.Tres / 80.Cuatro | **explicit legal requirement** | insolvency / bad-debt reductions |
| 5 | LIVA art 164.Uno.3º | **explicit legal requirement** | invoice for all operations |
| 6 | RD 1619/2012 art 6.1(i) | **explicit legal requirement** | invoice must state the **advance receipt date** |
| 7 | RD 1619/2012 art 6.1.a | **explicit legal requirement** | rectificative invoices in their own series |
| 8 | RD 1619/2012 art 11.1 | **explicit legal requirement** | issue at the moment of the operation; B2B by the 16th of the following month |
| 9 | RD 1619/2012 art 15.1–15.2 | **explicit legal requirement** | rectificative mandatory; §15.2 ¶2 permits correction in a later invoice (same recipient, same rate) |
| 10 | RD 1619/2012 art 15.3 | **explicit legal requirement** | rectify as soon as known, within 4 years |
| 11 | PGC NRV 14ª | **accounting-standard requirement** | revenue on **transfer of control**; costs stay in inventories until then |
| 12 | PGC account 438 | **accounting-standard requirement** | *Anticipos de clientes*, current liability |
| 13 | PGC account 485 | **accounting-standard requirement** | *Ingresos anticipados* — periodification, not undelivered goods |
| 14 | PGC NRV 10ª | **accounting-standard requirement** | inventories at cost |
| 15 | Código Civil art 1450 | **explicit legal requirement** | sale perfected by consent |
| 16 | Código Civil art 1462 | **explicit legal requirement** | delivered when in the buyer's power and possession |
| 17 | Código Civil art 1095 | **explicit legal requirement** | no real right until delivery |
| 18 | Código Civil art 609 | **explicit legal requirement** | ownership by *tradición* |

### 3.2 Unverified citations (○) — 6, matching the declared count

| # | Citation | Why unverified | Status in this audit |
|---|---|---|---|
| 1 | EU VAT Directive 2006/112/EC art 65 | EUR-Lex unreachable (400) at research time | **origin only**; the Spanish art 75.2 is the operative rule and is verified |
| 2 | LIVA art 99 (deduction conditions) | not re-read | **buyer-side only**; does not affect the seller's treatment |
| 3 | RD 596/2016 (SII) | not re-read | operational reporting obligation, not a booking rule |
| 4 | RD 1007/2023 (Verifactu) | not re-read | operational reporting obligation |
| 5 | LIVA art 163 undecies (cash-basis regime) | not re-read | excluded by assumption A1 |
| 6 | €2M turnover threshold for that regime | not re-read | same |

**No unverified citation is promoted anywhere in this report.** Everything in §5 (correct entries) rests on LIVA
art 75.2, PGC NRV 14ª and PGC 438 — all verified.

### 3.3 Classification retained throughout

- **Explicit legal requirement:** LIVA 75.2, 80.Dos, 164.1.3º; RD 1619 arts 6.1(i), 6.1.a, 11.1, 15.1–15.3; CC 1450,
  1462, 1095, 609.
- **Accounting-standard requirement:** PGC NRV 14ª, NRV 10ª, accounts 438 and 485.
- **Professional interpretation:** which Incoterm moves *control*; whether an acceptance clause is substantive;
  whether delivery notes plus the advance invoice suffice (the advisory itself flags this as unresolved).
- **Recommended operational practice:** pattern (B) — final invoice deducting the advance — described as *"safer audit
  position"*, not as law.
- **Unresolved legal questions:** the advisory's §10.1 items 1–4 and §10.2 item 5. Reproduced in §11 below.

### 3.4 The seven worked scenarios

§4.2 of the advisory: (1) full prepayment; (2) delivery 40; (3) delivery 30; (4) delivery 30; (5) cancellation with
refund; (6) refund of the unused advance; (7) price/quantity discrepancy — with 7(a) price reduction, 7(b) short
delivery, 7(c) excess delivery. All seven are required behaviour; none is implemented.

---

## 4. Current implementation trace

### 4.1 Customer payment — `ADOC.PAY.IN`

| Item | Finding | Evidence |
|---|---|---|
| Handler | `payment_incoming` branch | `ledger/posting.js:624` (`eventType: "payment_incoming"`) |
| Posting | `Dr <cashAccount> / Cr 1100` | `ledger/posting.js:632` — `{ account_code: "1100", debit: 0, credit: amount }` |
| Cash account selection | `cashAccount`, default `1002` | `documents/xdoc-catalog.js:338`, `:362`; `seed.sql:113` |
| Customer subledger | tag `customer: op.party_id` on both legs | `ledger/posting.js:631-632` |
| Advance vs receivable | **no classification at all** — always `1100` | same lines |
| VAT | **none**; no `477`/`2300` leg and no advance-VAT path | no code ships a tax leg for payments |
| Idempotency | ledger-level `uq_events(source_ref, event_type)`; M15 operation identity is the new layer | `schema.sql` events uniqueness; M15 |

**Advisory G1 verified exactly.** A prepayment becomes a **credit balance in Trade Receivables** — a negative
receivable, which is a reporting error under PGC (the correct account is a liability, 438).

**Additional finding (not in the advisory):** the default cash account `1002` is literally
*"Bank Account — Checking (USD)"* (`seed.sql:113`), while `1004` is *"Bank Account — EUR"* (`seed.sql`). A Spanish
entity receiving EUR into `1002` books the cash in a USD-named account. The catalogue even conditions on
`bank_account_code=1002` (`documents/xdoc-catalog.js:338`). This is a chart-naming/policy defect adjacent to G1.

### 4.2 Customer advances — 438 / 2160

| Search | Result |
|---|---|
| `438` in code/SQL | **zero** product hits |
| `2160` in code/SQL | **zero** product hits |
| `485` in code/SQL | **zero** product hits |
| `Anticipos` | **zero** product hits (only unrelated prose uses of the word "advance") |
| Advance liability mapping | **absent** |
| Party balance classification | single `1100` receivable; no advance/liability split |
| Advance balance reconciliation | **no register, no report, no query** |

**Conclusion: genuinely absent, not represented by another mechanism.** The only nearby concept is `2410`
(§4.3), which is not used by any posting.

### 4.3 `2410` — what it actually is

| Item | Finding | Evidence |
|---|---|---|
| Definition | `2410 Contract Liabilities (deferred revenue)`, level 4, **liability**, credit | `seed.sql:40` |
| Mirrored in catalogue | `"2410": "Contract Liabilities (deferred revenue)"` | `documents/xdoc-catalog.js:85` |
| Any posting? | **No.** Only as `gl_contract_liability_account` metadata and two conditional legs in an IFRS-15 register template (`scenario=defer` / `scenario=recognise`) | `documents/xdoc-catalog.js:1662-1663`, `:2304` |
| Live deployment | **not deployed** — PostgreSQL `core` has no `2410` (accounts present among the queried set: `1002`, `1100`, `4000`, `5000` only) | `psql -d core` on `ledger.accounts` |
| PGC meaning | the **485** concept (revenue already recognised, belonging to a later period) | PGC 485 definition |
| Correct home for undelivered advances | **438** | PGC 438 |

**Correction to the advisory's G3 wording:** the advisory says `2410` "is incorrectly being used for PGC 438". It is
not used at all. The defect is *semantic* (label conflates 485 with a contract liability) plus *dormant* (never
posted, never deployed), not *misapplied*. The distinction matters: an unused account is cheaper to fix than a wrong
posting, and no historical data needs reclassification.

### 4.4 Sales, shipment and revenue

| Item | Finding | Evidence |
|---|---|---|
| Shipment handler | `WRDOC.SHIP` — goods issue to customer, "Triggers revenue recognition and COGS" | `documents/xdoc-catalog.js:574` |
| Shipment legs | `Dr 5000 COGS — Finished Goods / Cr 1220 Finished Goods Inventory` | `documents/xdoc-catalog.js:590-593` |
| Movement | `movement_type: "issue"`, `movement_context: "sales"` | `documents/xdoc-catalog.js:579-580` |
| Next move | `ADOC.SAL.INVOICE`, trigger `automatic` | `documents/xdoc-catalog.js:581-582` |
| Invoice legs | `Dr 1100 gross / Cr 4000 net / Cr 2300 tax` | `documents/xdoc-catalog.js:368+`; `ledger/posting.js:549-558` |
| Revenue recognised at | **invoice issuance** (`sales_invoice`) | `ledger/posting.js:549` |
| COGS recognised at | **shipment** (`WRDOC.SHIP`) | catalogue legs above |
| Advance release | **none** — no `Dr 438 / Cr 700` exists anywhere | zero hits |
| Delivery / acceptance state | `shipped_date` only; **no accepted quantity, no acceptance date, no control-transfer date** | `documents/xdoc-catalog.js:574-586` fields |

**Answer to "which event recognises revenue": invoicing.** Not delivery, not control, not payment. The catalogue
*claims* the shipment "triggers revenue recognition", but the shipment's own legs contain no revenue account — the
claim is a comment, not a posting. Meanwhile COGS *is* posted at shipment. So today one delivery produces COGS in
period N and revenue in period N+k, decided by when an invoice is keyed.

---

## 5. Correct accounting entries (Spain, PGC)

€1,000 net, 21% VAT, €1,210 prepaid, 100 units @ €10 net, cost €6/unit. Distinguishing VAT-inclusive and
VAT-exclusive amounts explicitly.

| # | Event | Debit | Credit |
|---|---|---|---|
| 1 | Advance €1,210 (cash = 1,000 + 210 VAT) | `572 Bancos` 1,210.00 | `438 Anticipos de clientes` 1,000.00 · `477 H.P. IVA repercutido` 210.00 |
| 2 | Delivery 40 (€400 net; VAT already accrued) | `438` 400.00 · `610 Variación de existencias` 240.00 | `700 Ventas de mercaderías` 400.00 · `300 Existencias` 240.00 |
| 3 | Delivery 30 (€300 net) | `438` 300.00 · `610` 180.00 | `700` 300.00 · `300` 180.00 |
| 4 | Delivery 30 (€300 net) | `438` 300.00 · `610` 180.00 | `700` 300.00 · `300` 180.00 |
| | **Totals** | cash 1,210 · 438 net 0 · COGS 600 | 477 210 · revenue 1,000 · inventory 600 |

Balance checks that must hold at every step:

- `438` after events 1–4: 1,000 → 600 → 300 → **0**.
- `477` moves **once**, at event 1, for 210.00 — **no VAT leg on any delivery**.
- Revenue is **0** after event 1 and **1,000** after event 4.
- `300` decreases by cost, never by price; `610` is the offsetting expense.
- Cash 1,210 is received once and never again.

Cancellation (advisory §4.2.5, 20 units): rectificative first, then `Dr 438 200 / Dr 477 42 / Cr 572 242`.

**Mapping consequence for the code:** the current chart is IFRS-shaped (`4000` revenue, `5000` COGS, `1220`
finished goods, `2300` output VAT, `1100` receivable). A Spanish statutory presentation needs PGC codes (`700`,
`610`, `300`, `477`, `438`, `430`, `572`). Either the chart gains PGC accounts with an explicit IFRS↔PGC mapping
layer, or the Spanish entity cannot file. **This report does not choose between them**; it records that the mapping
must be explicit and documented (advisory §10.2 item 5).

---

## 6. G1–G6 gap analysis

### G1 — a prepayment becomes a receivable credit

| Field | Content |
|---|---|
| Requirement | PGC 438: a customer advance is a **current liability**; crediting receivables is a reporting error, not a presentation choice |
| Existing | `payment_incoming` always `Dr cash / Cr 1100` |
| Evidence | `ledger/posting.js:624-633` |
| Consequence | negative receivables, understated liabilities, no obligation tracked; VAT on the advance never accrued |
| Required capability | classify an incoming customer payment as *advance* vs *settlement*; post to 438 when it precedes performance |
| Existing tests | `tests/register-views.test.js`, `tests/statements.test.js` exercise `1100` balances; **none assert advance classification** |
| Missing tests | prepayment of 1,210 → `1100` unchanged, `438` credited 1,000, `477` credited 210 |

### G2 — no advance account

| Field | Content |
|---|---|
| Requirement | PGC 438 must exist as a liability account |
| Existing | no `438`, no `2160`, no `485` anywhere |
| Evidence | zero grep hits; `seed.sql` chart; live `core.ledger.accounts` |
| Consequence | the liability has nowhere to live; any "fix" without the account would still be wrong |
| Required capability | PGC account set with 438 (and 485 kept distinct) |
| Existing tests | none |
| Missing tests | chart assertion: 438 exists, type liability, normal balance credit; 485 exists separately |

### G3 — `2410` label conflates 485 with a contract liability

| Field | Content |
|---|---|
| Requirement | 485 = revenue already recognised, periodified; a contract liability for undelivered goods maps to 438 in the PGC return |
| Existing | `2410 "Contract Liabilities (deferred revenue)"`, never posted, not deployed live |
| Evidence | `seed.sql:40`; `documents/xdoc-catalog.js:85`, `:1662-1663`, `:2304`; live `core` lacks 2410 |
| Consequence | a documented mapping between IFRS presentation and PGC presentation is missing; today the label invites exactly the confusion the advisory warns about |
| Required capability | explicit `IFRS contract liability ↔ PGC 438` mapping, and `PGC 485` kept as the periodification account |
| Existing tests | `tests/register-views.test.js:136` asserts `gl_contract_liability_account: "2410"` — it **locks in** the current label |
| Missing tests | mapping test: 2410 (IFRS) ⇄ 438 (PGC) declared, and 485 present as a different account |

### G4 — no release mechanism

| Field | Content |
|---|---|
| Requirement | each delivery: `Dr 438 / Cr 700` for delivered value, released only by delivery, refund or reallocation |
| Existing | `WRDOC.SHIP` posts only `Dr 5000 / Cr 1220`; revenue arrives later at invoice |
| Evidence | `documents/xdoc-catalog.js:590-593`; `ledger/posting.js:549` |
| Consequence | 438 would never clear; revenue and COGS land in different periods; the delivery is not one atomic event |
| Required capability | a delivery event that releases 438, recognises revenue, derecognises inventory and books COGS **atomically** |
| Existing tests | `tests/movements.test.js:224` iterates `WRDOC.SHIP` for stock effects only |
| Missing tests | delivery 40 → revenue 400, 438 −400, COGS 240, inventory −240, **zero** VAT legs |

### G5 — no accepted quantity

| Field | Content |
|---|---|
| Requirement | where acceptance is substantive, control (not dispatch) moves revenue; delivered ≠ accepted ≠ rejected |
| Existing | `WRDOC.SHIP` fields: `item_id, quantity, warehouse_id, customer_name, shipped_date, unit_cost` — no accepted/rejected quantity, no acceptance date |
| Evidence | `documents/xdoc-catalog.js:574-586` |
| Consequence | acceptance-dependent contracts cannot be represented; partial rejection after receipt is unrepresentable |
| Required capability | accepted / rejected quantities and an acceptance state on the delivery |
| Existing tests | none |
| Missing tests | receive 30, accept 28 → revenue 280, `438` retains 20 as an open obligation (§4.2.7b behaviour) |

### G6 — no advance vs receivable distinction per party

| Field | Content |
|---|---|
| Requirement | the subledger must distinguish "customer holds €300 with us" (liability) from "customer owes €300" (asset) |
| Existing | one `1100` balance tagged `customer: party_id` |
| Evidence | `ledger/posting.js:631-632` |
| Consequence | netting a liability against receivables; no aged advance reconciliation |
| Required capability | per-party advance balance, separate from receivable, reconcilable to undelivered quantity × price |
| Existing tests | `tests/statements.test.js` (receivable balances only) |
| Missing tests | party statement shows advance 300 and receivable 0 simultaneously for the same customer |

**Independently confirmed:** G1, G2, G4, G5, G6 confirmed as stated. **G3 confirmed in substance, corrected in
wording** (dormant, not misused). **One additional gap not in the advisory: G7 — revenue is recognised at invoice
issuance (`ledger/posting.js:549`), not at control, so revenue and COGS sit on different events.**

---

## 7. Event and transaction lifecycle

### 7.1 Events that must remain independently identifiable

| Event | Independent? | Why |
|---|---|---|
| Customer payment received | **yes** | cash + liability + VAT event; no delivery information |
| VAT accrued on the advance | **yes** (same transaction as payment, distinct fact) | different date basis from revenue; LIVA 75.2 |
| Goods dispatched | **yes** | physical fact; may or may not be control transfer |
| Control transferred | **yes** | the revenue trigger; contract-dependent |
| Revenue recognised | **yes** | accounting fact with its own date |
| Inventory derecognised / COGS | **yes** | cost fact, must not follow price |
| Customer advance released | **yes** | the running obligation balance |
| Acceptance (when substantive) | **yes** | can move control later than delivery |
| Cancellation / refund | **yes** | rectificative + 438/477 release |
| Corrective (rectificative) invoice | **yes** | own series, own number, 4-year limit |

**Can occur together:** payment + VAT on advance + cash (one transaction, event 1). Delivery + revenue + advance
release + inventory + COGS (one transaction per delivery, events 4–6, when control passes at delivery).
Dispatch alone (DAP) = inventory movement with **no** revenue.

**Must never be merged:** payment and revenue; invoice and revenue; dispatch and control when the contract says
otherwise; VAT on the advance and VAT on a delivery (there is only one).

**Incoterm note:** EXW/FCA/FOB vs DAP/DDP/CPT shift risk and control, but an Incoterm is a contractual default, not
a legal determination of ownership. The advisory's rule (§6) is adopted: the warehouse quantity and the accounting
quantity are **not the same number**, and the system must be able to hold both facts.

### 7.2 Atomicity boundaries

| Operation | Must commit together | Must not be split |
|---|---|---|
| Record advance | cash (572) + 438 + 477 | a committed cash line with no liability, or VAT with no cash |
| Record delivery | inventory movement + revenue (700) + 438 release + COGS (610/300) | revenue without advance release; movement without revenue |
| Cancellation | rectificative linkage + 438 release + 477 adjustment + refund | refund without the tax adjustment |
| Acceptance | acceptance state + revenue (when substantive) | partial acceptance with full revenue |

---

## 8. Idempotency requirements

**M15 dependency (not modified here).** `apply_scoped` (`crates/patia-accounting/src/posting.rs`) opens a
transaction, claims an operation identity, dispatches, updates the result, and **returns `Ok` without committing** —
the transaction is rolled back by `Transaction::drop`. Measured: `platform.operation` 0→0, `core.stock_movements`
1→1 across two calls that both returned `Ok(replayed:false)`.

Consequences for this milestone:

1. **Every atomicity boundary in §7.2 is void until M15's commit defect is fixed.** An advance workflow would report
   success and persist nothing — the exact failure mode M15 was created to prevent, inverted.
2. **Independent identities required** (per M15 D1/D2: tenant + organisation scoped; a missing key is refused
   `SOURCE_REFERENCE_REQUIRED`; no synthetic keys):
   - **Advance**: bank reference + amount + value date → 438 + 477 + cash.
   - **Delivery**: delivery-note number + order line (+ `source_operation_id` for partials of one line).
   - **Invoice** (advance or final): invoice number + series — must **never** touch revenue.
   - **Rectificative**: rectified-invoice number + reason.
   - **Cancellation**: order + cancelled quantity.
   - **Acceptance**: delivery note + acceptance date.
3. **A delivery retry must not double-post**; a **second genuine partial delivery on the same line must post** —
   which is exactly why `source_operation_id` exists and why the two partials must not collide (proven in M15 by
   distinct keys `stock:receipt:RCPT-D-1:…` vs `…:RCPT-D-2:…`).
4. **Cross-event idempotency is not cascade**: releasing 438 at delivery must not create a second identity for the
   advance; the release is a leg of the delivery identity, not a new operation.

---

## 9. Missing integration tests (exact)

| # | Test | Assertion |
|---|---|---|
| T1 | `advance_payment_posts_liability_not_receivable` | prepayment 1,210 → `1100` unchanged, `438` +1,000, `477` +210, `572` +1,210 |
| T2 | `advance_vat_accrues_once_and_only_on_collection` | after all deliveries, `477` total = 210; no VAT leg on any delivery event |
| T3 | `each_delivery_releases_the_advance_and_recognises_revenue` | 40/30/30 → 438 = 600/300/0; revenue 400/300/300; total 1,000 |
| T4 | `delivery_books_cost_not_price` | COGS 240/180/180; `300` decreases by cost; valuation never uses selling price |
| T5 | `delivery_is_atomic_across_inventory_revenue_and_advance` | a failure injected in any leg leaves **zero** rows in all four tables |
| T6 | `payment_must_not_recognise_revenue` | revenue = 0 after the advance |
| T7 | `invoice_must_not_recognise_revenue_when_an_advance_exists` | invoicing in advance mode posts no `4000`/`700` |
| T8 | `duplicate_advance_is_a_replay_not_a_second_liability` | same key twice → 438 unchanged, `replayed:true` |
| T9 | `second_genuine_delivery_on_one_line_is_accepted` | distinct `source_operation_id` → second movement + second revenue |
| T10 | `short_delivery_leaves_the_balance_as_an_obligation` | 28 instead of 30 → revenue 280, 438 retains 20, **not** a discount |
| T11 | `cancellation_releases_438_and_477_with_a_rectificative` | 20 units → 438 −200, 477 −42, cash −242, rectificative linked |
| T12 | `party_statement_separates_advance_from_receivable` | same customer shows advance 300 and receivable 0 |
| T13 | `chart_declares_pgc_advance_account_and_ifrs_mapping` | 438 present as liability; 485 distinct; 2410⇄438 mapping declared |

---

## 10. Proposed future implementation milestones

| Milestone | Content | Depends on |
|---|---|---|
| **M16.0** | Fix the M15 commit defect and green the M15 matrix | — (blocking) |
| **M16.1** | PGC chart: add 438, 477, 485, 700, 610, 300, 572, 430; declare the IFRS↔PGC mapping explicitly; stop labelling 2410 as the advance home | M16.0 |
| **M16.2** | Payment classification (advance vs settlement) and advance posting `Dr 572 / Cr 438 + 477`; VAT on the advance, once | M16.1 |
| **M16.3** | Delivery event releases 438 and recognises revenue **atomically with** inventory/COGS; no VAT leg | M16.2 |
| **M16.4** | Accepted / rejected quantities and acceptance state; revenue follows control per contract terms | M16.3 |
| **M16.5** | Rectificative invoices, cancellation/refund, 4-year linkage; short and excess delivery handling | M16.3 |
| **M16.6** | Party advance statement and the reconciliation `438 = Σ(undelivered qty × price) − Σ(pending refunds)` | M16.2 |

Sequencing is deliberate: **no advance accounting before the transaction defect is fixed** — otherwise the milestone
would ship a workflow that silently persists nothing.

---

## 11. Legal uncertainties requiring a Spanish asesor fiscal / qualified accountant

Adopted verbatim from the advisory (not resolved by this audit):

1. Whether a **separate final invoice per delivery** is required when the advance invoice already identifies goods and
   price, or whether delivery notes plus the advance invoice suffice.
2. How to document **partial deliveries whose quantities differ from the advance invoice** without a rectificative per
   delivery (RD 1619 art 15.2 ¶2 may cover it only when rate and recipient are unchanged).
3. Whether the **acceptance clause** in a specific contract is substantive (moves control) or a quality check.
4. Treatment of the advance if the customer becomes **insolvent before delivery** (LIVA art 80.Tres vs 80.Cuatro; the
   438 liability survives).
5. Whether presenting 438 as "contract liability" in an IFRS consolidation while the PGC annual accounts show
   *anticipos de clientes* requires a documented reconciliation note (in practice, yes).

**Not decided by this report:** the IFRS-vs-PGC chart strategy (single chart with mapping vs dual chart).

---

## 12. Final acceptance criteria

M16 is accepted only when **all** hold, demonstrated by tests against real PostgreSQL:

1. An advance of 1,210 posts `572` +1,210, `438` +1,000, `477` +210, and **`1100` does not move**.
2. Revenue after the advance is **0**; after deliveries 40/30/30 it is 400/300/300 and totals **1,000**.
3. `438` runs 1,000 → 600 → 300 → **0** with no manual adjustment.
4. `477` is credited **once**, for 210, at collection; no delivery posts VAT.
5. COGS is 240/180/180 (cost, not price); inventory falls by 600 in total.
6. A delivery is atomic: an injected failure in any leg leaves zero rows across movement, revenue, advance and COGS.
7. A duplicate advance and a duplicate delivery both replay (`replayed:true`, counts unchanged); a second **genuine**
   partial delivery on one line posts a second movement and second revenue.
8. Short delivery leaves the undelivered amount in `438` as an obligation, not as a discount.
9. A party statement shows advance and receivable as separate balances.
10. The chart declares the PGC accounts and the IFRS↔PGC mapping explicitly, with `485` distinct from a contract
    liability.
11. **M15's own matrix is green** — the exactly-once guarantee is demonstrated before any advance workflow is layered
    on it.

---

*Investigation only. No product code, schema, migration, mapping, test or configuration was modified; nothing was
committed or pushed; no worker was activated.*
