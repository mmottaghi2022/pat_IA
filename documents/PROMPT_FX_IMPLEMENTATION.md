# PROMPT — implement the FX boundary model (pat_ia)

> **Hand this file to the coding agent as-is.** It is self-contained: mission, invariants, exact
> work packages, file paths, DDL, acceptance tests and definition of done.
> Author: `cons_acc`. Read order is mandatory — do not skip §1.

---

## 1. Mission and reading order

You are implementing multi-currency correctness in pat_ia. Today the system stores a
`currency` per ledger line, requires an `fx_rate` on foreign-currency documents and has an
`ADOC.FX.REVAL` type — but there is **no boundary policy**, so any conversion is ad-hoc.

Read, in this order, before writing a line of code:

1. `documents/FX_TRANSLATION_RULES.md` — the rule book (this is the specification).
2. `schema.sql` — `ledger.entries`, `ledger.check_event_balance()` (per-currency balance),
   `ledger.events` (hash chain).
3. `ledger/posting.js` — the **one** posting path (`postJournalEntry`, `apply`, `balance`,
   `trialBalance`).
4. `documents/xdocs.js` — the `fx_rate`/`fx_rate_date` requirement at lines ~1703–1712.
5. `documents/xdoc-catalog.js` — `ADOC.FX.REVAL` and `ACCOUNT_CODES`.
6. `seed.sql` — the chart of accounts.
7. `documents/iran/README.md` — **read only to know what is forbidden** (see §3, forbidden #2).

**Do not** read or act on anything inside `documents/iran/` beyond that lock. It is research.

---

## 2. Invariants — these are not negotiable

| # | Invariant | Consequence in code |
|---|---|---|
| **FX-1** | An amount is stored in its **original currency**; it is converted **original → functional only**. Never functional → foreign, never foreign → foreign. | one conversion per amount per boundary; a `fx_pair` that is not `TXN/FUNCTIONAL` is a hard failure |
| **FX-2** | Conversion happens **only at a boundary**: `recognition`, `settlement`, `closing`, `translation`, `tax`. | no conversion in extractors, assemblers, validators, or generic "helpers" |
| **FX-3** | Every conversion is an **event** carrying rate, rate date, rate type and rate source. Its output is stored next to the original and never overwrites it. | `amount_func` is nullable and append-only per event |
| **FX-4** | The ledger stays **balanced per currency** (already enforced by `check_event_balance`). Never net currencies. | do not touch that trigger |
| **FX-5** | Money is decimal strings / minor units. **No floats.** | reuse `ledger/amount.js` |
| **FX-6** | Non-monetary items are **never** retranslated; depreciation is computed at the **original recognition rate**. | a revaluation line touching an inventory/PP&E account is a defect, not a rounding |
| **FX-7** | Rates are **append-only**. A corrected rate is a new row. A historical report must reproduce the rate used, not today's rate. | no UPDATE/DELETE on the rate store |

### Rate direction — fix the ambiguity first

`fx_rate` means **units of functional currency per 1 unit of transaction currency**.

```
fx_pair     = "USD/EUR"          -- base = transaction currency, quote = functional
amount_func = round_half_up(amount_txn * fx_rate, 2)
```

So for a 1,000.00 USD invoice with 1 EUR = 1.10 USD:

```
fx_rate = 0.909091 (EUR per USD)   →   amount_func = 909.09
```

If an operator supplies a market quote in the opposite direction (`1.10`), the adapter must
**invert** it and record `fx_rate_basis = 'market_inverted'`. Never accept an unlabelled rate.
Store rates to **8 decimal places**; never round intermediates, only the final `amount_func`.

---

## 3. Scope

### 3.1 Forbidden (stop and ask instead)

1. **Do not change the chart of accounts silently.** §WP5 proposes new accounts; create the DDL
   but gate the seeding behind the approval flag described there.
2. **Do not add IRR, Persian labels, Jalali fields or any Iranian content.** `SUPPORTED_CURRENCIES`
   stays as-is. The Iranian layer is locked in `documents/iran/`.
3. **Do not add a conversion helper that takes (amount, rate) and is callable from anywhere.** The
   only way to produce `amount_func` is a boundary event.
4. **Do not modify `ledger.check_event_balance()`** or any immutability trigger.
5. **Do not restructure `ADOC.FX.REVAL`** — extend it.
6. **Do not "clean up" existing tests.** Update the ones listed in §6; leave every other assertion alone.

### WP1 — Rate store (Postgres)

New migration `migrations/pg/003_fx_rates.sql` **and** the same DDL appended to `schema.sql` with
`IF NOT EXISTS` (setup.sh and `scripts/conformance.js` build fresh databases from `schema.sql`).

**No SQLite migration is needed:** the rate store and the entry columns live in Postgres only.
The SQLite side changes through the *catalog data* (`xdoc_fields`), which `seed()` re-installs —
do not create `migrations/024_*.sql` for this.

```sql
CREATE TABLE IF NOT EXISTS ledger.fx_rates (
  rate_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  base         CHAR(3) NOT NULL,              -- transaction currency
  quote        CHAR(3) NOT NULL,              -- functional currency
  rate         NUMERIC(18,8) NOT NULL CHECK (rate > 0),   -- quote per 1 base
  rate_date    DATE NOT NULL,
  rate_type    TEXT NOT NULL CHECK (rate_type IN ('spot','closing','average')),
  source       TEXT NOT NULL CHECK (source IN ('ecb','cbi','bank','contract','manual')),
  published_at TIMESTAMPTZ,
  fetched_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by   TEXT NOT NULL,
  CHECK (base <> quote)
);
CREATE INDEX IF NOT EXISTS idx_fx_rates_lookup ON ledger.fx_rates (base, quote, rate_type, rate_date DESC);
-- append-only
CREATE OR REPLACE RULE fx_rates_no_update AS ON UPDATE TO ledger.fx_rates DO INSTEAD NOTHING;
CREATE OR REPLACE RULE fx_rates_no_delete AS ON DELETE TO ledger.fx_rates DO INSTEAD NOTHING;
```

Lookup rule (one function, `ledger/fx.js`): exact `(base, quote, rate_type, rate_date)`; if absent,
take the **latest rate on or before** `rate_date` **only if** the entity policy allows a stale rate
(`fx_rate_max_age_days`, default 3); otherwise fail with `FX_RATE_NOT_AVAILABLE`. Never interpolate.

### WP2 — Ledger line gains measurement columns

```sql
ALTER TABLE ledger.entries ADD COLUMN IF NOT EXISTS amount_func  NUMERIC(18,2);
ALTER TABLE ledger.entries ADD COLUMN IF NOT EXISTS fx_rate      NUMERIC(18,8);
ALTER TABLE ledger.entries ADD COLUMN IF NOT EXISTS fx_rate_date DATE;
ALTER TABLE ledger.entries ADD COLUMN IF NOT EXISTS fx_rate_type TEXT
  CHECK (fx_rate_type IS NULL OR fx_rate_type IN ('spot','closing','average'));
ALTER TABLE ledger.entries ADD COLUMN IF NOT EXISTS fx_rate_source TEXT;
ALTER TABLE ledger.entries ADD COLUMN IF NOT EXISTS fx_boundary  TEXT
  CHECK (fx_boundary IS NULL OR fx_boundary IN ('recognition','settlement','closing','translation','tax'));
ALTER TABLE ledger.entries ADD COLUMN IF NOT EXISTS fx_realised  BOOLEAN;
ALTER TABLE ledger.entries ADD COLUMN IF NOT EXISTS fx_pair      TEXT;   -- 'USD/EUR'
```

Database rules (as a `CHECK`, not a trigger, so they cannot be bypassed):

* `fx_pair` must equal `currency || '/' || <functional>` — the functional currency is per-event, so
  enforce it in `ledger/posting.js` **and** add a `CHECK (fx_pair IS NULL OR fx_pair LIKE currency || '/%')`.
* `fx_rate_type IS NOT NULL` whenever `fx_rate IS NOT NULL`.
* `fx_boundary IS NOT NULL` whenever `amount_func IS NOT NULL`.
* `amount_func` must be NULL when `currency = <functional>` and `fx_rate` must then be NULL too.
* **No UPDATE** on `ledger.entries` already holds (immutability); keep it.

`ledger/posting.js`: extend the entry insert to persist the seven new columns; default them to
`NULL` so **existing callers are unaffected**. Add `postBoundary({boundary, rateType, rateDate,
source, pair})` that (a) resolves the rate from `ledger/fx.js`, (b) computes `amount_func` in minor
units, (c) writes the lines — and refuses if `pair !== txn + '/' + functional`.

### WP3 — Xdoc catalog: make the boundary explicit

In `documents/xdoc-catalog.js`:

* `COMMON` already has `fx_rate` + `fx_rate_date` — **add** `fx_rate_type` (enum `spot|closing|average`,
  required 0), `fx_rate_source` (enum `ecb|cbi|bank|contract|manual`, required 0) and `fx_pair`
  (string, required 0). Required only when `currency != functional` (same rule as `fx_rate`).
* `ADOC.FX.REVAL`: add `fx_rate_type` (required, forced `closing`), `fx_realised` (integer, forced 0),
  and post to the new split accounts (WP5) instead of `7100` — **only after WP5 is approved**;
  until then keep `7100` and leave a `TODO(cons_acc): split realised/unrealised`.
* No new document types. The boundary events reuse existing types (`ADOC.*` for recognition and
  settlement, `ADOC.FX.REVAL` for closing).

In `documents/xdocs.js` (around the existing `FX_RATE_MISSING` block at ~1703) add three
deterministic failures — no LLM, no heuristics:

| Code | Rule |
|---|---|
| `FX_RATE_TYPE_MISSING` | `fx_rate` present but `fx_rate_type` absent |
| `FX_RATE_SOURCE_MISSING` | `fx_rate` present but `fx_rate_source` absent |
| `FX_TRIANGULATION` | `fx_pair` present and not `<currency>/<functional>` (e.g. `USD/IRR` in a EUR book) |
| `FX_NON_MONETARY_REVAL` | an `ADOC.FX.REVAL` whose `monetary_account_code` is an inventory (`1200/1210/1220`), PP&E (`1500`+) or intangible account |

### WP4 — Functional / presentation currency config

`documents/config.js`: today `functionalCurrency` defaults to `USD` (line ~52). Add
`presentationCurrency` (default = functional) and `fxRateMaxAgeDays` (default 3). Keep the env
names consistent with the existing `PAT_*` convention (`PAT_PRESENTATION_CURRENCY`,
`PAT_FX_MAX_AGE_DAYS`). No behaviour change when they are unset.

### WP5 — Accounts (gated — needs sign-off before seeding)

Propose, do not seed:

```sql
-- equity
('3950', 'Foreign Currency Translation Reserve', 4, 'equity', 'credit'),
-- P&L, split realised / unrealised
('7110', 'FX Gain — Realised',   4, 'revenue', 'credit'),
('7120', 'FX Loss — Realised',   4, 'expense', 'debit'),
('7130', 'FX Gain — Unrealised', 4, 'revenue', 'credit'),
('7140', 'FX Loss — Unrealised', 4, 'expense', 'debit'),
```

They must be added to **both** `seed.sql` and `ACCOUNT_CODES` in `documents/xdoc-catalog.js`
(`tests/xdocs.test.js:59` asserts every leg account appears in `seed.sql`). Gate the seeding behind
`PAT_FX_SPLIT_ACCOUNTS=1` and report in your final note that it was **not** enabled by default —
`7100 Net Monetary Gain/Loss` remains the fallback until a human approves the chart change.

### WP6 — Reproducible reports

Any report that shows a functional amount must show the rate and its date next to it, taken from the
stored entry, never re-fetched. Add a `GET /api/fx/rates?...` read-only endpoint over
`ledger.fx_rates` (newest first) — read only; no write endpoint (rates are seeded by an operator
script or a bank/ECB import that you do **not** build in this task).

---

## 4. Explicitly out of scope

* No FX hedging, no forwards, no net-investment-hedge accounting (IFRS 9 / ASC 815).
* No ECB/CBI rate import job. Seed rates manually in tests.
* No changes to the extractor (`documents/extract.js`) or the assembly (`documents/assemble.js`)
  beyond adding the three catalogue fields — **the extractor must never convert**.
* No Iranian/Farsi/Jalali work. No IRR in `SUPPORTED_CURRENCIES`.
* No multi-entity functional currencies (one functional currency per deployment, as today).

---

## 5. Acceptance tests (write these exactly)

Add `tests/fx-boundary.test.js`. Money assertions compare **strings**.

| # | Given | Expect |
|---|---|---|
| T1 | functional EUR; USD invoice 1,000.00; spot 0.909091 (EUR per USD) | entry stores `amount_txn=1000.00`, `amount_func=909.09`, `fx_rate=0.909091`, `fx_rate_type=spot`, `fx_boundary=recognition`; **no P&L line** |
| T2 | the same receivable, closing rate 0.869565 | `ADOC.FX.REVAL` posts **39.52** unrealised loss; invoice entry unchanged |
| T3 | settlement at 0.892857 | realised **23.29** gain vs carrying; total effect vs recognition = **16.23** loss |
| T4 | USD inventory 1,000.00 bought at 0.909091, closing rate 0.869565 | **no** revaluation line; inventory stays 909.09; depreciation at the original rate |
| T5 | foreign operation, functional BRL, presentation EUR | difference lands in **3950** (equity), not in P&L |
| T6 | USD invoice, EUR VAT return | VAT converted at the Art 91 rate for the tax point, independent of the book rate |
| T7 | caller passes `fx_pair = "USD/IRR"` in a EUR book | rejected `FX_TRIANGULATION`; nothing posted |
| T8 | run the same 2026 report after a 2027 rate is added | byte-identical output (rate history, not current rate) |

Also: a test that a revaluation whose `monetary_account_code` is `1200` fails with
`FX_NON_MONETARY_REVAL` (FX-6), and that `amount_func` is rejected when `currency = functional`.

---

## 6. Existing tests you must update (and nothing else)

These use `fx_rate` today and will need the new required companions
(`fx_rate_type`, `fx_rate_source`, `fx_pair`):

| File | Lines |
|---|---|
| `tests/xdocs.test.js` | 530, 560–562 (the `FX_RATE_MISSING` expectations) |
| `tests/assemble.test.js` | 90, 145, 313 |
| `tests/movements.test.js` | 76, 88, 126, 144 |
| `tests/pg-posting-contract.test.js` | wherever an entry is inserted directly |

If a fixture supplies `fx_rate` without `fx_pair`, **do not** relax the validator to keep the test
green — update the fixture. State in your report which fixtures you changed and why.

---

## 7. Definition of done

```bash
npm test                        # all suites
scripts/ci-postgres.sh          # schema.sql applied to a fresh DB, posting contract
scripts/conformance.js          # invariants, including per-currency balance
```

Checklist:

- [ ] `ledger.fx_rates` exists, append-only (UPDATE/DELETE rules in place), indexed, with a lookup test.
- [ ] `ledger.entries` has the 7 new nullable columns + the CHECKs; a fresh `schema.sql` build passes.
- [ ] `ledger/posting.js` persists them; `postBoundary()` refuses a non-`TXN/FUNCTIONAL` pair.
- [ ] Catalog has `fx_rate_type`, `fx_rate_source`, `fx_pair`; `ADOC.FX.REVAL` unchanged in behaviour
      (still 7100) with a `TODO(cons_acc)` marker.
- [ ] Four new validator codes fire deterministically with evidence, and appear in the failure list.
- [ ] T1–T8 + the two extra tests pass; numbers match to the cent.
- [ ] No conversion anywhere in `documents/extract.js` / `documents/assemble.js` (grep and prove it).
- [ ] `SUPPORTED_CURRENCIES` unchanged; nothing from `documents/iran/` referenced.
- [ ] Chart change **not** enabled by default (`PAT_FX_SPLIT_ACCOUNTS` unset).

---

## 8. Report back with

1. What you changed, file by file, with the migration names.
2. The acceptance-test output (T1–T8) — numbers, not prose.
3. Anything you had to relax or reinterpret, and why (if you relaxed an invariant, say so loudly).
4. Which chart/account decision you did **not** take, and what you need from `cons_acc` to take it.
5. One line: `fx: <what now works> — <what still needs a human decision>`.

**If you cannot satisfy FX-1…FX-7 without changing something outside this scope, stop and report.
A half-implemented boundary policy is worse than none: it converts at capture and calls it FX.**
