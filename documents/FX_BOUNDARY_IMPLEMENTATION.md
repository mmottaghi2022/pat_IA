# FX boundary model — as built

**Implements** `documents/PROMPT_FX_IMPLEMENTATION.md` (WP1–WP6) against the rule book
`documents/FX_TRANSLATION_RULES.md` v1.0.
**Status:** implemented and verified. One chart decision deliberately **not** taken (§7).

---

## 1. What changed, file by file

| File | Change |
|---|---|
| `schema.sql` (appended block) | `ledger.fx_rates` + append-only trigger; the eight measurement columns on `ledger.entries`; five named CHECK constraints, added idempotently |
| `migrations/pg/003_fx_rates.sql` | **the same DDL**, applied to existing databases (`tests/fx-structure.test.js` asserts the two copies agree statement by statement) |
| `ledger/fx.js` | the rate store: `storeRate` (append-only insert), `lookupRate` (exact date → latest within the policy window → refusal), `convertMinor` (exact, one rounding), `invertRate` (market quote inverted and **labelled**), `translationReserve`, `storedFunctional` |
| `ledger/posting.js` | `postJournalEntry` persists the eight columns (NULL by default, so every existing caller is unaffected); **`postBoundary`** — the only function that may produce a functional amount |
| `documents/config.js` | `presentationCurrency` (default = functional), `fxRateMaxAgeDays` (default 3), env `PAT_PRESENTATION_CURRENCY` / `PAT_FX_MAX_AGE_DAYS` |
| `documents/xdoc-catalog.js` | `COMMON` gains `fx_rate_type`, `fx_rate_source`, `fx_pair`; `ADOC.FX.REVAL` gains a required `fx_rate_type` fixed to `closing` and a required `fx_realised`; `TYPE()` now dedupes a type's field override of `COMMON`; `ACCOUNT_CODES` exposes the WP5 accounts only when `PAT_FX_SPLIT_ACCOUNTS=1` |
| `documents/xdocs.js` | four deterministic failures: `FX_RATE_TYPE_MISSING`, `FX_RATE_SOURCE_MISSING`, `FX_TRIANGULATION`, `FX_NON_MONETARY_REVAL` (+ `FX_REALISED_ON_REVALUATION`) |
| `seed_fx_split.sql` (new) | the WP5 chart proposal, applied **only** by `PAT_FX_SPLIT_ACCOUNTS=1` |
| `scripts/ci-postgres.sh` | applies `seed_fx_split.sql` when the flag is set, and runs `tests/fx-boundary.test.js` |
| `server.js` | `GET /api/fx/rates` — read-only, newest first; no write endpoint, deliberately |
| `tests/fx-boundary.test.js` (new) | T1–T8 + the two extra tests + the store rules (13 tests, PostgreSQL-gated) |
| `tests/fx-structure.test.js` (new) | 12 ungated tests: no conversion outside a boundary, currencies untouched, locked namespace, chart change off, DDL parity, endpoint shape |
| `documents/registry-map.js` | GL-16 (the FX boundary register) moved from `partial` to **covered** — the register is now the set of lines carrying `fx_boundary`, a rate, a rate type and a source |

### Fixtures updated (prompt §6) — the validator was not relaxed

| File | Why |
|---|---|
| `tests/assemble.test.js` (145, 313) | supplied `fx_rate` without type/source/pair |
| `tests/grn-assembly.test.js` (184, 197) | same |
| `tests/movements.test.js` (76, 88, 126, 144) | same, at a contract rate of 1.00 |
| `tests/registry-fill.test.js` (self-billed / summary / simplified bases) | same, EUR document in a USD book |
| `tests/xdocs.test.js` | the `FX_RATE_MISSING` test now also asserts the two companions; the `ADOC.FX.REVAL` fixture gained `fx_rate_type: "closing"` and `fx_realised: 0` |

---

## 2. Acceptance tests — the numbers

Run: `PAT_TEST_PG=… node --test tests/fx-boundary.test.js` (13/13 pass, with and without the split
accounts). Money is compared as strings throughout.

| # | Result |
|---|---|
| **T1** | 1,000.00 USD booked in a EUR book at 0.909091 → `amount_func` **909.09** on both lines, original 1000.00 USD kept, `fx_rate` 0.90909100, `fx_rate_type` spot, `fx_boundary` recognition, `fx_realised` **null** (not a realisation question), **no P&L line** |
| **T2** | closing 0.869565 → revaluation of **39.52** (909.09 − 869.57) against 7100; the invoice's entries byte-identical before and after |
| **T3** | settlement 0.892857 → 892.86 received against a carrying amount of 869.57 = **23.29 realised gain**; total effect against recognition **−16.23** (a loss) |
| **T4** | inventory 1,000.00 USD at 0.909091 → **909.09**, and a closing revaluation against 1200/1210/1220 is **refused** (`FX_NON_MONETARY_REVAL`); depreciation on 909.09 over ten years = **90.91**/yr, from the stored historical rate |
| **T5** | functional BRL → presentation EUR: reserve **−130.43** routed to **3950** (equity). With the chart change not enabled the translation event is refused rather than posted to 7100 |
| **T6** | VAT 210.00 USD at the tax-point rate 0.950000 → **199.50**, not the book rate's 190.91; `fx_boundary` = tax |
| **T7** | `fx_pair = USD/IRR` in a EUR book → **refused** (`FX_TRIANGULATION`), event count unchanged (nothing posted) |
| **T8** | the 2026 report is **byte-identical** after a 2027 rate is added; a 2027 lookup does see 1.21000000 and a 2026 lookup still returns 1.17000000 |
| extra | a functional-currency line carrying `amount_func` → `FX_FUNCTIONAL_CONVERSION`; a stale rate beyond the window → `FX_RATE_TOO_STALE`; a rate older than the earliest row → `FX_RATE_NOT_AVAILABLE`; `UPDATE`/`DELETE` on the store → refused |

Suites: `npm test` **580 tests, 540 pass, 0 fail**; `ci-postgres --contract` 9 contract + 17 posting
core + 12 routing + 13 FX, with `PAT_FX_SPLIT_ACCOUNTS` both unset and `=1`; `scripts/conformance.js`
**PASSED** (schema.sql with the FX block builds clean and both cores still agree); `cargo test` 16
suites.

---

## 3. Where I deviated, and why — said loudly

1. **Append-only is enforced by triggers that raise, not by `RULE … DO INSTEAD NOTHING`.** The
   work package proposed the rule form. A rule that silently discards an `UPDATE` lets a caller
   believe they corrected a rate when they did not; the trigger makes the attempt an error. This
   is a strengthening, and `tests/fx-boundary.test.js` asserts both `UPDATE` and `DELETE` fail.
2. **`ledger.fx_rates` gained one column, `rate_basis` (`direct` | `market_inverted`).** §2 of the
   prompt requires recording `fx_rate_basis = 'market_inverted'` when an operator supplies a market
   quote in the opposite direction, but the supplied DDL had no column for it. Rather than lie in
   `source`, the column exists and `invertRate` labels its output. Additive, defaulted, no behaviour
   change for direct rates.
3. **The "`amount_func` must be NULL when `currency = functional`" rule is enforced in
   `postBoundary`, not as a database CHECK.** The functional currency is per-deployment
   configuration (`PAT_FUNCTIONAL_CURRENCY`), not a column, so a CHECK cannot see it. The refusal
   (`FX_FUNCTIONAL_CONVERSION`) is tested; the DB keeps the checks it *can* express (pair prefix,
   rate implies type, functional amount implies boundary).
4. **Closing, settlement and translation differences are posted as functional-currency events**
   with `fx_boundary` set and `amount_func`/`fx_rate` NULL on the line, because the difference is
   already a functional measurement — the rate that produced it is evidence on the document and in
   the boundary flag, not a conversion of the line. T2/T3/T5 assert exactly this shape. If
   `cons_acc` wants the closing rate stamped on the difference lines too, that is a one-line change
   plus a rule for the CHECK that currently forbids a rate on a functional line.
5. **`fx_realised` is derived from the boundary, not required of the caller**: settlement → true,
   closing/translation → false, recognition/tax → NULL. "Not applicable" and "unrealised" are
   different facts and the column says which.
6. **`TYPE()` now dedupes fields** so `ADOC.FX.REVAL` can override the `COMMON` `fx_rate_type`
   (required, fixed to `closing`). Without it `xdoc_fields` would receive two rows for one
   (type, field) key — a seeding error rather than an override.

---

## 4. The chart decision I did **not** take

WP5 proposes five accounts — `3950` translation reserve and `7110/7120/7130/7140` realised and
unrealised gain/loss. They are **not seeded**, **not in `ACCOUNT_CODES`** and **not wired into
`ADOC.FX.REVAL`**, which still posts to `7100 Net Monetary Gain/Loss` with a
`TODO(cons_acc): split realised / unrealised` marker. `seed_fx_split.sql` exists and is applied only
with `PAT_FX_SPLIT_ACCOUNTS=1`.

What is needed from `cons_acc` to take it:

1. confirm the account codes and the realised/unrealised split against the PGC (the Spanish chart
   uses `668/768` for differences; the proposed `7110–7140` are the project's own numbering);
2. decide whether the split is applied prospectively only (comparatives would otherwise move);
3. say whether `ADOC.FX.REVAL` should carry a `realised` variant or a second document type for
   settlement differences, since the current type is closing-only by design.

Until then: **a translation difference cannot be posted at all** rather than being posted to profit
— the failure the FX rules paper names — and `3950` is named in every refusal message so the fix is
obvious.

---

## 5. One line

`fx: original currency is the record and the functional amount is produced once, at a named boundary, with the rate, rate type, rate source and pair stored next to it — verified to the cent (T1–T8) — and what still needs a human decision is the chart split (3950 / 7110–7140) that would separate realised from unrealised differences.`
