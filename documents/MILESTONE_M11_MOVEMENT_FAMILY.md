# M11 — the rest of the movement family, and the enum that had to go

**Status: built.** `WRDOC.ISSUE`, `PROD_RCV`, `SHIP`, `TRANSFER` and `ADJUST` now
assemble from their own documents, with direction as the thing under test.
`documents.doc_type` is no longer an enum. 13 new tests (`tests/movements.test.js`,
`tests/document-vocabulary.test.js`), 415 total.

---

## 1. Five movements, five directions

They share the receipt's shape — one movement per line, a location and (where it
posts) a cost — and differ in **direction**, which decides the accounts. A movement
booked to the wrong pair of accounts balances perfectly and no control downstream
notices, so direction is what the tests assert:

| document | type | entry |
|---|---|---|
| material issue | `WRDOC.ISSUE` | Dr 1210 WIP / Cr 1200 inventory |
| production receipt | `WRDOC.PROD_RCV` | Dr 1220 finished goods / Cr 1210 |
| shipping note | `WRDOC.SHIP` | Dr 5000 COGS / Cr 1220 |
| transfer note | `WRDOC.TRANSFER` | none — stock moved between locations, value unchanged |
| stock adjustment | `WRDOC.ADJUST` | Dr 5100 / Cr 1200 **or** the reverse, by the sign |

**The adjustment was wrong before this milestone.** It had a single leg template
(Dr 5100 / Cr 1200), so a count that found *more* stock than the books recorded
posted a write-off. Direction is now carried by leg conditions (`overage` /
`no_overage`), the amount is the **magnitude** (|delta| × cost — a leg amount is a
magnitude, the side is the direction), and the catalog refuses an adjustment whose
flags contradict its sign.

## 2. What a document cannot supply, the system must

Two identifiers were demanded as UUIDs that no paper can print:

- **warehouse** — solved in M10 with a master and a code.
- **production order** — `production_order_id` was `data_type: uuid`, so a material
  issue naming `WO-2026-0142` could never validate. It is now a *key* resolved
  against `work_orders` (M7), refused when the order is not open, and warned when
  the movement's item disagrees with the order's item.

The pattern is the same as the invoice assembly: a reference is resolved against a
master, never invented.

## 3. The enum had to go

`documents.doc_type` carried a CHECK enumerating the vocabulary. It has been widened
three times (008, 009, 017) because the list lives in code
(`documents/extract.js` DOC_TYPES) and the constraint kept a second copy. Each time
the failure mode was the same and the worst possible: a document whose declared type
passed the classifier, was ingested, then rejected itself at insert time.

So 017 **removes the enum**. The constraint keeps a format guard (non-empty, no
spaces, ≤40 chars) and the list is enforced where values are produced.

## 4. Three hand-written rebuilds, three different mistakes

Rebuilding `documents` to change that CHECK exposed a class of bug worth naming:

| attempt | mistake | consequence |
|---|---|---|
| 009 | forgot to keep the children parked in order | FK failure on a live DB |
| 017 (.sql) | copied 009's columns, but `tags` arrived in 010 | every House Secretary tag dropped |
| 017 (.sql) | parked 5 children, but `hs_register`, `work_orders`, `operation_bookings` and `mail_attachments` also reference `documents` | `DROP TABLE` failed with 31 register rows |

A hand-written copy of a schema is a promise to remember everything forever. So
migration 017 is **JavaScript** (`migrations/017_document_doc_type.js`, run by the
migration runner inside the same transaction) and it *discovers* what it needs:

1. reads the current DDL and rewrites only the `doc_type` CHECK;
2. finds **every** table with a foreign key to `documents` (`PRAGMA foreign_key_list`);
3. copies **every** column the table currently has (`PRAGMA table_info`);
4. restores indexes and triggers from their own stored SQL;
5. parks and restores the children with `defer_foreign_keys`, which moves the FK
   check to the end of the transaction — where the tables have been restored and the
   invariants hold.

`tests/document-vocabulary.test.js` builds a database at 016 with a document, an
extraction, a work order, a booking (a grandchild) and a House Secretary entry, then
upgrades it and asserts row counts, tags and `PRAGMA foreign_key_check`. On the live
`pat.db`: 14 documents, 32 extractions, 31 register entries — all intact, zero FK
violations.

## 5. The layout Docling actually produces

The live material issue note came back from Docling as **one paragraph** carrying
every table row. Line-based scanning read the first SKU, the *last* money pair and
dropped the rest: two items issued, one booked. `splitMergedRows()` splits a line
before each SKU when there are at least two money columns per SKU — the signature of
merged rows — and leaves a genuine "two parts in one bundle" line alone.

Two regression tests pin it, and the live document now assembles into both
movements:

```
Live: material-issue.txt → WRDOC.ISSUE ×2
  Dr 1210 44,000.00 / Cr 1200 44,000.00   (SC-S1-100, 40 EA @ 1100.00, WO-2026-0142)
  Dr 1210  2,440.00 / Cr 1200  2,440.00   (SC-CHG-54, 40 EA @ 61.00,  WO-2026-0142)
```

## 6. Also fixed here

- **Signed quantities.** `normalizeQuantity` stripped the minus sign, so a `-3` on a
  stock adjustment became `3` — the shrinkage/overage bug reappearing at the
  extraction layer. Both the UOM regex and the bare-count fallback now carry the sign.
- **`migrations/index.js` accepts `.js` migrations** (exporting `apply(pat)`), run
  inside the same per-migration transaction.
- **Document vocabulary classifier** gained six slots: `material_issue`,
  `production_receipt`, `shipping_note`, `transfer_note`, `stock_adjustment`,
  `stock_count` — each bound to its movement type, each asserted not to be an invoice.

## 7. Honest limits

- `WRDOC.PACKING` (a packing list) still has no recipe: it posts nothing and carries
  no per-line cost, so it is evidence rather than a movement.
- `WRDOC.ADJUST` reasons are mapped from a fixed enum (`count_variance, damage,
  scrap, expiry, theft`); a free-text reason is refused rather than coerced into
  "other", which would make the reason unexplainable.
- The overage/shrinkage direction is inferred from the **sign of the extracted
  quantity**. A document that prints an absolute quantity and states the direction in
  prose ("short by 3") is not understood yet — it will read as an overage.
- `splitMergedRows` keys on SKU-shaped tokens. A merged table whose rows carry no SKU
  is still read as one row.

## 8. Files

| File | Change |
|---|---|
| `migrations/index.js` | `.js` migrations, same transaction |
| `migrations/017_document_doc_type.js` | discovered rebuild; enum removed (replaces the .sql attempt) |
| `documents/xdoc-catalog.js` | ADJUST legs carry direction; `production_order_id` retyped |
| `documents/xdocs.js` | `WRDOC.ADJUST` rule; six new source bindings |
| `documents/assemble.js` | five movement recipes; `work_order` and `adjustment_*` sources; from/to warehouse roles |
| `documents/extract.js` | movement vocabulary; signed quantities; `splitMergedRows`; from/to warehouse |
| `tests/movements.test.js`, `tests/document-vocabulary.test.js`, `tests/fixtures/movements/` | new |

**414/415 tests pass** (1 skipped: real-docling).
