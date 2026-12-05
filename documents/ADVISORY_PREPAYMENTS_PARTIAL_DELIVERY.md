# Advisory — customer prepayment with partial deliveries (Spain)

**Owner:** `cons_acc` · **v1.0 · 2026-12-04**
**Question:** a customer pays €1,000 in advance for 100 units; the seller delivers 40 + 30 + 30.
What is the legally correct accounting, VAT and inventory treatment, and what must Pat_IA record?
**Type:** legal/accounting research. **No code or schema was changed.**

---

## 1. Executive conclusion

1. **The jurisdiction is Spain.** `platform_settings.jurisdiction` = `ES` (set by `admin`,
   2026-12-03, basis `España`), so the operative law is the **PGC**, **Ley 37/1992 (LIVA)**,
   **RD 1619/2012**, the **Código Civil** and **EU VAT Directive** as transposed. Iran is *not*
   the configured basis and is out of scope (§10.3).
2. **The intended interpretation is substantially right, with two corrections.**
   - Right: the payment is **not revenue**; each delivery is a separate performance event; the
     remaining obligation stays open until delivered.
   - **Correction A — the VAT clock starts at the advance, not at delivery.** LIVA art 75.2:
     with an advance, VAT accrues "en el momento del cobro… por los importes efectivamente
     percibidos". The seller owes VAT on the whole €1,000 in the period of collection, before
     delivering unit 41.
   - **Correction B — the advance is not an accounts-receivable credit.** It is a **liability**
     (PGC account **438 Anticipos de clientes**), released delivery by delivery against revenue.
     A prepayment credited to receivables is a reporting error, not a presentation choice.
3. **Two clocks, not one.** VAT: advance (art 75.2). Revenue and inventory: **transfer of control**
   (PGC NRV 14ª), normally delivery. Cash: on receipt. The three must be recorded as three
   separate facts.
4. **The contract decides "delivery" for revenue.** Spanish law perfects the sale by consent
   (CC 1450) but transfers ownership on *tradición* (CC 609, 1095, 1462); accounting follows
   **control**, which the Incoterm/acceptance clause can move. Dispatch ≠ delivery ≠ acceptance.
5. **Each partial delivery is a separate revenue event but not a new VAT event.** The advance
   invoice carries the tax; deliveries release 438 and recognise revenue; they must **not**
   charge VAT a second time.
6. **Pat_IA cannot represent this today.** `ADOC.PAY.IN` posts `Dr 1002 / Cr 1100` (receivables)
   and there is no customer-advance account in the chart; `2410 Contract Liabilities` exists but
   is labelled *deferred revenue*, which is the PGC **485** concept, not **438**. See §9.

---

## 2. Assumptions

| # | Assumption | Why it matters |
|---|---|---|
| A1 | Spanish-resident seller, PGC (RD 1514/2007), not applying the special cash-basis VAT regime | changes the VAT clock (○ art 163 undecies LIVA not applied) |
| A2 | B2B customer, ordinary VAT at **21%** | the task says "excluding separately applicable taxes"; VAT is shown separately |
| A3 | One contract, one performance obligation per unit, no installation/acceptance clause unless stated | if acceptance is substantive, control transfers later (§6) |
| A4 | **Cost €6.00/unit** (60% margin) — an assumption, shown only to make the inventory leg explicit | the task gives no cost |
| A5 | The contract does not make the advance a *señal/arras* (earnest money) | arras have their own regime; a payment "a cuenta" is an advance, not arras |
| A6 | No retention of title, no consignment | either would defer control (§8) |

---

## 3. Legal basis — exact citations

### 3.1 VAT: the tax point is the advance

**Ley 37/1992 del IVA, art 75** ✔ (BOE consolidated, last amended in force 01/07/2021):

- **art 75.Uno.1º** — tax accrues on supplies of goods "cuando tenga lugar su **puesta a
  disposición** del adquirente".
- **art 75.Dos** — *"No obstante lo dispuesto en el apartado anterior, en las operaciones sujetas a
  gravamen que originen **pagos anticipados** anteriores a la realización del hecho imponible el
  impuesto se devengará **en el momento del cobro total o parcial del precio por los importes
  efectivamente percibidos**."*

That single sentence settles the case: **the full prepayment is fully taxed on receipt.** Partial
deliveries afterwards are not new chargeable events; they are performance, not tax points.

**art 80.Dos** ✔ — the taxable base is modified when the operation is left without effect, totally
or partially, or the price is altered after the operation date. **art 80.Tres/Cuatro** — reduction
on insolvency / bad debt (not applicable here).

**art 164.Uno.3º** ✔ — taxpayers must issue and deliver an invoice for **all** their operations.

**EU VAT Directive 2006/112/EC, art 65** ○ — the origin of art 75.2 ("where a payment is made on
account before the supply, VAT becomes chargeable on receipt of the payment and on the amount
received"). Not re-read in this session: EUR-Lex was unreachable (400). The Spanish text in
art 75.2 is verified and is the operative rule.

### 3.2 Invoicing

**RD 1619/2012** ✔ (consolidated, last amendment in force 20/04/2026):

- **art 6.1(i)** — the invoice must state "la fecha en que se hayan efectuado las operaciones que
  se documentan **o la que, en su caso, se haya recibido el pago anticipado**, siempre que se trate
  de una fecha distinta a la de expedición". *Advance invoices are therefore expressly contemplated
  by the regulation.*
- **art 6.1.a** — **rectificative invoices must be issued in their own series** (series separadas).
- **art 11.1** — invoices "deberán ser expedidas **en el momento de realizarse la operación**";
  when the recipient is a business, **before the 16th of the month following the accrual**.
- **art 15.1–15.2** — a rectificative invoice is **mandatory** when the original invoice does not
  meet arts 6/7, or when the tax was determined incorrectly, or when an art 80 LIVA circumstance
  (cancellation, price change) arises. **art 15.2, second paragraph** allows the correction to be
  made in a **later invoice to the same recipient** (deducting the returned goods) instead of a
  rectificative, provided the VAT rate is the same.
- **art 15.3** — the rectificative must be issued as soon as the taxpayer knows the facts, and
  **within four years** of accrual.

### 3.3 Accounting: the advance is a liability, revenue follows control

**PGC (RD 1514/2007)** ✔:

- **NRV 14ª "Ingresos por ventas y prestación de servicios"** — revenue is recognised "cuando se
  produzca la **transferencia del control** de los bienes o servicios comprometidos con los
  clientes", following the five-step process (contract → performance obligations → transaction
  price → allocation → recognition on satisfaction). "**Hasta que no se produzca esta
  circunstancia, los costes incurridos en la producción o fabricación del producto… se
  contabilizarán como existencias**."
- **Account 438 "Anticipos de clientes"** ✔ — *"Entregas de clientes, normalmente en efectivo, en
  concepto de «a cuenta» de suministros futuros… Figurará en el pasivo corriente del balance."*
  Movement: **(a) credited** on cash receipt against subgroup 57; **(b) charged** on the delivery of
  goods to the customer, against subgroup 70 (revenue).
- **Account 485 "Ingresos anticipados"** ✔ — *"Ingresos contabilizados en el ejercicio que se
  cierra y que corresponden al siguiente"*: a **periodification** account for revenue already
  recognised. **It is not the account for undelivered goods.**
- **NRV 10ª "Existencias"** ✔ — inventories at cost; indirect taxes only when not recoverable.

> **Consequence:** the advance of €1,000 is **438**, never revenue, and never 485. Each delivery
> posts **Dr 438 / Cr 700** for the delivered value.

### 3.4 When is the goods "delivered"? (civil/commercial law)

**Código Civil** ✔:

- **art 1450** — the sale is **perfected** by agreement on the thing and the price, "aunque ni la
  una ni la otro se hayan entregado". The contract binds from consent — the advance is therefore a
  payment against an existing obligation, not a deposit.
- **art 1462** — the thing is deemed delivered "cuando se ponga **en poder y posesión del
  comprador**".
- **art 1095** — the creditor "**no adquirirá derecho real** sobre ella hasta que le haya sido
  entregada".
- **art 609** — ownership transfers by **tradición**.

So the legal sequence is: **contract (consent) → payment (advance) → possession/tradición
(delivery) → ownership**. Revenue recognition is tied to **control** (PGC), which coincides with
delivery *unless the contract moves it* (Incoterms, retention of title, acceptance clause).

### 3.5 What is *not* law

- "Revenue is recognised when the invoice is issued" — **false** (PGC NRV 14ª: control).
- "The advance is deferred revenue" — **false** for goods not delivered (438, not 485).
- "Each partial delivery is a new VAT charge" — **false when the price was prepaid** (art 75.2).
- "The customer's credit is an AR balance" — **false**: it is a liability (438).

---

## 4. Accounting treatment and journal entries

### 4.1 The four clocks

| Event | Cash | VAT (477) | Revenue (700) | Inventory (300) | Advance (438) |
|---|---|---|---|---|---|
| Contract signed | — | — | — | — | — |
| **Advance received €1,210** | +1,210 | **+210** | — | — | **+1,000** |
| **Delivery 40 units** | — | — | +400 | −240 (cost) | **−400** |
| **Delivery 30 units** | — | — | +300 | −180 | **−300** |
| **Delivery 30 units** | — | — | +300 | −180 | **−300** |
| Total | 1,210 | 210 | 1,000 | −600 | **0** |

### 4.2 Entries (PGC accounts, trading company, permanent inventory)

**1. Full prepayment received €1,000 + 21% VAT**
```
Dr 572 Bancos                          1,210.00
    Cr 438 Anticipos de clientes                 1,000.00
    Cr 477 H.P. IVA repercutido                    210.00
```
*VAT accrues here (LIVA art 75.2). Revenue: zero.*

**2. First delivery — 40 units (€400)**
```
Dr 438 Anticipos de clientes             400.00
    Cr 700 Ventas de mercaderías                   400.00
Dr 610 Variación de existencias          240.00      ← cost, 40 × €6.00
    Cr 300 Existencias                             240.00
```
*No VAT entry: it was accrued on the advance. €600 remains in 438 (60 units).*

**3. Second delivery — 30 units (€300)**
```
Dr 438 Anticipos de clientes             300.00
    Cr 700 Ventas de mercaderías                   300.00
Dr 610 Variación de existencias          180.00
    Cr 300 Existencias                             180.00
```
*438 = €300 (30 units).*

**4. Final delivery — 30 units (€300)**
```
Dr 438 Anticipos de clientes             300.00
    Cr 700 Ventas de mercaderías                   300.00
Dr 610 Variación de existencias          180.00
    Cr 300 Existencias                             180.00
```
*438 = **0**. The obligation is closed.*

**5. Cancellation of 20 outstanding units (after deliveries 1 and 2), with refund**
Rectificative invoice first (art 80.Dos LIVA; art 15 RD 1619/2012): base −€200, VAT −€42.
```
Dr 438 Anticipos de clientes             200.00
Dr 477 H.P. IVA repercutido               42.00
    Cr 572 Bancos                                  242.00
```
*438 = €300 − 200 = €100; the remaining 10 units stay open.*

**6. Refund of the unused advance (full cancellation of what is left)**
```
Dr 438 Anticipos de clientes             [saldo]
Dr 477 H.P. IVA repercutido              21% of it
    Cr 572 Bancos                        [total]
```
plus rectificative invoice. If the refund is not made but credited to a future order, 438 is **not**
released — the obligation moves to the new contract; a credit note is not a refund.

**7. Price or quantity discrepancy**

*(a) Final price reduced to €9.50 for the last 30 units (−€15):*
```
Rectificative: Dr 438 15.00 / Dr 477 3.15 / Cr 572 18.15
Delivery:      Dr 438 285.00 / Cr 700 285.00
```
*(b) Short delivery — 28 instead of 30 units:* revenue and 438 release for 28 units only
(€280); €20 remains in 438 = an undelivered obligation, not a discount.
*(c) Excess delivery — 32 instead of 30:* the extra 2 units are either a new sale (invoice +
VAT on the €20 at delivery, art 75.1 since no advance covers them) or returnable goods held on the
customer's premises (no revenue).

### 4.3 Worked table (the numbers this report is built on)

| # | Event | Units | Price | VAT 21% | Cash | 438 balance | Revenue | COGS |
|---|---|---|---|---|---|---|---|---|
| 1 | Advance | 100 | 1,000.00 | 210.00 | 1,210.00 | 1,000.00 | 0 | 0 |
| 2 | Delivery | 40 | 400.00 | — | — | 600.00 | 400.00 | 240.00 |
| 3 | Delivery | 30 | 300.00 | — | — | 300.00 | 300.00 | 180.00 |
| 4 | Delivery | 30 | 300.00 | — | — | **0** | 300.00 | 180.00 |
| | **Total** | 100 | **1,000.00** | **210.00** | 1,210.00 | 0 | **1,000.00** | **600.00** |

---

## 5. VAT and invoicing — what is mandatory vs practice

| Question | Answer | Basis |
|---|---|---|
Does VAT accrue on receipt of the advance? | **Yes, on the amount received** | LIVA art 75.Dos ✔ |
Is VAT charged again on each delivery? | **No** — the tax accrued on the advance | same rule |
Must an invoice be issued for the advance? | **Yes** — the invoice obligation covers the operation, and the regulation expressly contemplates the advance date | LIVA art 164.Uno.3º; RD 1619 art 6.1(i), art 11.1 ✔ |
What date must the advance invoice state? | issue date + the **date the advance was received** | RD 1619 art 6.1(i) ✔ |
What documents the deliveries? | **Legally required**: a document evidencing each delivery (delivery note) and an invoice that does not duplicate the VAT. **Practice** (not statute): either (A) the advance invoice is the VAT invoice and deliveries are documented by delivery notes, or (B) a final invoice is issued that **deducts the advance** and references the advance invoice. Pattern (B) is the safer audit position when quantities or prices differ. | art 6.1(i) + the prohibition of double taxation implicit in art 75.2; *the choice is contractual/operational* |
Cancellation or price change | **Rectificative invoice mandatory** (no rectificative needed if the correction is made in a later invoice to the same customer, same rate) | LIVA art 80.Dos; RD 1619 art 15.1–15.2 ✔ |
Deadline for rectification | as soon as known, **within 4 years** of accrual | RD 1619 art 15.3 ✔ |
May the customer hold a credit while tax is already due? | **Yes.** The seller has paid output VAT on €1,000 with only 70 units delivered. That is the intended effect of art 75.2, not an anomaly. The buyer may deduct the VAT of the advance invoice if the deduction conditions are met. | art 75.2 ✔; deduction conditions ○ (LIVA art 99 not re-read) |
SII / Verifactu | the advance invoice must be registered like any other; SII submission within 4 days if the taxpayer is in SII | ○ RD 596/2016, RD 1007/2023 not re-read |

**Asymmetry to state explicitly:** after the advance, the seller's VAT return shows €210 output tax
and its balance sheet shows a €1,000 liability; its P&L shows €0 revenue. Three different numbers
for one payment. Any system that derives one from another is wrong.

---

## 6. Inventory and warehouse

| Stage | Legal position | Accounting | Warehouse |
|---|---|---|---|
**Goods reserved / allocated** | no transfer | inventory unchanged | reservation (no movement) |
**Dispatched (carrier collects)** | depends on the Incoterm: **EXW/FCA/FOB** → control passes at handover → revenue; **DAP/DDP/CPT/CIP** → seller still bears risk → **no revenue**, goods in transit stay in the seller's inventory | 300 (in transit subaccount) if DAP | stock out of the warehouse but **not** out of the books |
**Delivered / possession (CC 1462)** | ownership and possession pass | revenue + inventory derecognition | stock leaves the ledger *and* the books |
**Received but not accepted** | if acceptance is a **substantive** contractual condition (installation, testing, sign-off), control has not passed | no revenue; goods remain an asset (or a contract asset only if the standard's criteria are met) | delivered but not accepted — a distinct status |
**Rejected / returned** | control returns | reverse revenue (art 80.Dos + rectificative); restock at cost | return receipt |

**Rule:** the warehouse quantity and the accounting quantity are **not** the same number. Under DAP,
goods can be physically out of the warehouse while still owned; under EXW they can be physically
inside the customer's gate while the sale is complete. The system must be able to hold both facts.

---

## 7. The customer's remaining advance

- It is **438 Anticipos de clientes** — a **current liability**, not a receivable credit, not
  deferred revenue, not equity.
- Its balance must always equal **undelivered units × unit price** (plus any unrefunded VAT).
  After delivery 2: 30 × €10 = €300 ✔.
- It is released **only** by delivery (credit 70x), refund (credit 57x), or reallocation to another
  contract — never by an ageing write-off.
- **Test to run at any date:** `438 balance = Σ(open order quantities × price) − Σ(refunds
  pending)`. A difference is either an undelivered obligation or an error; it is never a rounding.

---

## 8. Exceptions, risks and where the contract decides

| # | Situation | What changes |
|---|---|---|
1 | **Partial prepayment then deliveries** | same mechanics; the advance invoice covers only the amount received; each delivery releases only the prepaid portion, and the unpaid delivered portion becomes a receivable (430) |
2 | **Delivery before payment** | no advance → VAT accrues at **puesta a disposición** (art 75.1), not at collection; revenue at delivery; receivable 430; the customer's debt is a *receivable*, not a credit |
3 | **Dispatched, not received** (DAP) | no revenue; inventory remains; VAT accrues at dispatch only if the supply is legally made at dispatch (Incoterm-dependent) |
4 | **Received, not accepted** | revenue deferred if acceptance is substantive; otherwise revenue at delivery with a provision for returns if expected |
5 | **Short delivery** | revenue only for what was delivered; 438 keeps the undelivered amount |
6 | **Excess delivery** | the excess is a new supply (VAT at delivery) or returnable goods — decide per contract |
7 | **Cancellation + refund** | art 80.Dos + rectificative invoice; 438 and 477 released; 4-year limit |
8 | **Partial return after delivery** | reverse revenue for the returned units; rectificative (or deduct in the next invoice, same rate, art 15.2); restock |
9 | **Retention of title** | ownership deferred, but **control** may still pass at delivery for accounting purposes; disclose the term |
10 | **VAT rate change between advance and delivery** | the advance was taxed at the rate in force at collection (art 90 LIVA); the delivery does not re-tax; a price change triggers a rectificative |
11 | **Cash-basis VAT regime** (turnover ≤ €2M ○) | VAT follows collection, which for a prepayment coincides with this analysis; for delivery-before-payment it defers the tax point |
12 | **Customer default / bad debt** | art 80.Cuatro LIVA allows a base reduction after one year under conditions; it does **not** allow releasing 438 — the obligation is still owed |

**Explicit dependency on contract terms:** the moments of *delivery*, *control*, *risk*, and
*acceptance* are contractual. The law supplies defaults (CC 1462, 1450); the parties may move them
(Incoterms, acceptance clauses, retention of title). Every one of those moves changes the revenue
date, and only the VAT advance rule (art 75.2) is immune to it.

---

## 9. What Pat_IA must record (business requirements — no schema, no code)

### 9.1 Records that must be separate

| # | Record | Why it cannot be merged |
|---|---|---|
R1 | **Customer payment / advance** | it is cash + a liability + a VAT event; nothing about delivery |
R2 | **Sales order / contractual obligation** | the source of the remaining obligation and of the price |
R3 | **Delivery event** | the revenue trigger and the inventory trigger — per dispatch, with its own document |
R4 | **Delivered quantity** (cumulative) | the measure that releases 438 |
R5 | **Accepted quantity** (optional, contract-dependent) | where acceptance is substantive, it — not delivery — moves control |
R6 | **Inventory movement** | physical fact; may precede or lag the revenue event |
R7 | **Revenue recognition** | accounting fact tied to control, with its own date |
R8 | **Tax liability** | VAT accrues on the **advance**, not on the delivery — a different date and amount basis |
R9 | **Remaining advance / outstanding obligation** | the running balance that must equal undelivered × price |

### 9.2 Gaps in the current model (observed, not changed)

| Gap | Evidence | Consequence |
|---|---|---|
**G1** | `ADOC.PAY.IN` posts `Dr 1002 / Cr 1100` only | a prepayment becomes a **credit balance in Trade Receivables** — the exact confusion the standards forbid |
**G2** | No customer-advance account in the chart (`1100`, `2410`, no `438`/`2160`) | the liability has nowhere to live |
**G3** | `2410` is labelled *Contract Liabilities (deferred revenue)* | PGC **485** semantics; advances are **438** (or an IFRS "contract liability" that maps to 438 for the statutory return) — the two need an explicit mapping, not a shared label |
**G4** | No release mechanism | nothing posts `Dr 438 / Cr 700` per delivery; `WRDOC.SHIP` moves stock but does not release an advance |
**G5** | No accepted-quantity field | acceptance-dependent contracts cannot be represented |
**G6** | No "advance" vs "receivable" distinction on the party | the sub-ledger cannot show "customer has €300 with us" vs "customer owes us €300" |

### 9.3 Which events must be idempotent, and which must cascade

| Event | Idempotency key | Cascades to |
|---|---|---|
Payment/advance | bank reference + amount + value date | 438 + 477 + cash |
Delivery note | delivery-note number + order line | inventory movement → revenue → 438 release (one atomic event) |
Invoice (advance / final) | invoice number + series | VAT register; **never** revenue |
Rectificative | rectified-invoice number + reason | base + VAT adjustment; 438/refund |
Cancellation | order + cancelled quantity | 438 release + rectificative |
Acceptance (when substantive) | delivery note + acceptance date | revenue (deferred until then) |

**Hard rule for the design:** the delivery event is the **only** trigger that releases the advance
and recognises revenue; it must be idempotent (re-sending the same delivery note must not
double-post), and it must be atomic across warehouse, revenue and advance. The payment event must
**never** touch revenue; the invoice event must **never** touch revenue.

---

## 10. Unresolved legal questions

### 10.1 For a Spanish accountant/lawyer
1. Whether the agreed pattern must issue a **separate final invoice** at each delivery when the
   advance invoice already identifies the goods and the price — or whether delivery notes plus the
   advance invoice suffice. (Both are seen in practice; the regulation does not settle it
   explicitly.)
2. How to document **partial deliveries whose quantities differ from the advance invoice** without
   a rectificative per delivery (art 15.2 second paragraph may cover it only when the rate is the
   same and the customer is the same).
3. Whether the **acceptance clause** in the specific contract is "substantive" (moves control) or
   merely a quality check.
4. Treatment of the advance if the customer becomes insolvent before delivery (art 80.Tres vs
   art 80.Cuatro; the 438 is a liability that survives).

### 10.2 For the auditors
5. Whether presenting 438 as "contract liability" in the IFRS consolidation and as "anticipos de
   clientes" in the PGC annual accounts requires a reconciliation note (it does in practice; the
   mapping must be documented).

### 10.3 Iran (out of scope by jurisdiction, recorded for completeness)
The configured basis is **ES**. Iran is a **locked namespace** (`documents/iran/`): IFRS for
listed/banks/insurers, Iranian NAS for statutory single-entity, CBI-administered rates, and its own
VAT/direct-tax regime. It must not be mixed into this analysis, and no Iranian rule may be applied
to a Spanish entity. If the jurisdiction is ever changed to Iran, this report must be rewritten from
`documents/iran/IRAN_REGISTRY.md` §9 (FX) onwards — not adapted.

---

## 11. Distinctions that must survive into the design

| Not this | But this |
|---|---|
Customer advance | **liability to deliver** (438), not revenue, not AR credit |
Cash received | **not** revenue recognised |
Accounts-receivable credit balance | **customer advance** (438) — opposite sides of the balance sheet |
Deferred revenue (485) | revenue **already recognised** but belonging to a later period — the opposite case |
Physical dispatch | **legal delivery / transfer of control** only under the Incoterm |
Inventory quantity | **monetary customer credit** — two different ledgers |
Invoice issued | **not** a revenue event (VAT document) |
Partial delivery | **separate revenue event**, **not** a separate VAT event when prepaid |

---

*End of advisory v1.0. Owner: `cons_acc`. Verified against BOE consolidated texts (LIVA, RD
1619/2012, PGC, Código Civil) on 2026-12-04 — see ✔ markers. The ○ markers are the EU Directive
art 65, SII/Verifactu and the cash-basis regime, which could not be re-read (EUR-Lex unreachable).
Nothing here was implemented.*
