# test_doc — the scooter test bench

Three documents for **100 units of the PAT Scooter S1**, built to be handed to the
intake pipeline so the procedure (PI → invoice → packing list) can be tested end to end.

Generated 2026-11-27 by `cons_acc`. Regenerate any time with `node test_doc/build-docs.js`.

| File | Document | Number | Date | Value |
|---|---|---|---|---|
| `PI-2026-0007_proforma.pdf` | Proforma invoice (offer, **posts nothing**) | PI-2026-0007 | 2026-11-16 | EUR 175,450.00 |
| `INV-2026-0001_invoice.pdf` | Commercial / VAT invoice | INV-2026-0001 | 2026-11-24 | EUR 175,450.00 |
| `DSP-2026-0031_packing-list.pdf` | Packing list, 129 packages | DSP-2026-0031 | 2026-11-26 | n/a (kg only) |

The `.html` files next to each PDF are the layout source (diffable); the `.txt` files are
dumped text, used by the detection test in §4.

## 0. Status — this set is frozen as-is

> **Do not localise these files.** A Persian (Farsi) variant is planned **later** and will live in
> its own folder (`test_doc/fa/`, not created yet) with `dir="rtl"` layout, Persian digits, IRR
> amounts and **Jalali dates** — see `documents/iran/README.md` for the binding rules.
> This Dutch/EU set stays Latin-script, left-to-right, Gregorian, EUR. The two do **not** collide:
> the Farsi version is an addition, never an edit of these PDFs.

## 1. The transaction

Seller **Pat Manufacturing B.V.** (Rotterdam, VAT NL8234.567.89.B01) sells to
**Nordwind Mobility B.V.** (Rotterdam, VAT NL8612.345.67.B01) — a domestic NL supply, so
21% VAT is charged and the output-tax leg of the ledger is exercised (a reverse-charge
intra-EU variant would exercise the opposite path).

| Line | SKU | Description | Qty | Unit price | Amount |
|---|---|---|---|---|---|
| 1 | `SC-S1-100` | PAT Scooter S1 — Complete Vehicle | 100 EA | 1,225.00 | 122,500.00 |
| 2 | `SC-BAT-48` | Battery Pack Li-Ion 48V 30Ah | 100 EA | 180.00 | 18,000.00 |
| 3 | `SC-CHG-54` | Charger 54.6V 4A — EU plug | 100 EA | 45.00 | 4,500.00 |
| | | | | **Net** | **145,000.00** |
| | | | | VAT 21.00% | 30,450.00 |
| | | | | **Total** | **175,450.00** |

Dates: chargeable event / delivery **2026-11-26**, payment due **2026-12-24** (30 days net),
delivery term **DAP Rotterdam, Schiemond 20 (Incoterms® 2020)**, PO **PO-2026-0142**,
order **SO-2026-0118**. Line 1's unit price already includes the agreed 2% volume discount.

Every line carries **both** the warehouse `object_id` (UUID) and the SKU. Dot-separated
column, no wrapping — the UUID survives text extraction intact (verified).

## 2. Master data: `seed-test-bench.sql`

`objects` in `pat.db` was **empty** (0 rows) and PostgreSQL (`core.items`) is not running on
this machine, so the three objects were created here. They are the objects the documents
point at:

| SKU | object_id | Name | type |
|---|---|---|---|
| `SC-S1-100` | `4695fa1b-4fc3-4785-bb86-adc513329fba` | PAT Scooter S1 — Complete Vehicle | product |
| `SC-BAT-48` | `5781c103-fb42-4131-ad47-6fe30b10ecc9` | Battery Pack Li-Ion 48V 30Ah | part |
| `SC-CHG-54` | `c99b0a61-876f-4f2d-a769-c0f71f68d118` | Charger 54.6V 4A — EU plug | part |

```bash
sqlite3 pat.db < test_doc/seed-test-bench.sql     # idempotent
```

`promotion_status = hil_approved`, `postgres_id = NULL`: human-approved master data with no
Postgres row yet. Do not treat them as financially promotable until `XDOC.OBJ.APPROVAL` has
run against a live `core` DB. Also seeds 12 `object_specs` (weights, HS codes, capacity) and
the 2 `object_relations` linking battery + charger to the scooter — the packing list's
weights and package counts come from those specs.

Rollback is in the header of the SQL file.

## 3. Document content (what was put in, and why)

* **Invoice** carries the full Directive 2006/112/EC Art 226 set: sequential number, issue
  date, both VAT IDs, both names and addresses, quantity and nature of goods, chargeable
  event date, taxable amount per rate, unit price, VAT rate and amount, buyer PO, payment
  terms and due date, IBAN/BIC + payment reference, Incoterms 2020 + named place, delivery
  date, and the packing-list reference.
* **Proforma** is explicitly marked *"not a tax document — must not be posted to the ledger"*
  and references the order, the delivery date and the validity window.
* **Packing list** carries packages, SKU, object_id, quantity, net and gross kg (one decimal
  on purpose — two decimals would be read as money by the amount scanner), marks and numbers,
  UN3480 lithium-battery handling, volume, carrier, and a receipt signature block.
* Every document ends with a machine-readable block, **one key per line** (a 3-column block
  was tried first and PDF text extraction merged the columns, which polluted the extracted
  supplier name — see finding F7).

## 4. Detection test — result (run against the real extractor)

Docling is **not running** on this machine (`http://127.0.0.1:5001` → no response), so the
test fed each PDF's extracted text to the real heuristic extractor
(`documents/extract.js → heuristicV1`) as `markdown`. Docling markdown tables will differ in
detail, but the header-field behaviour below is representative.

```
INV-2026-0001_invoice  -> document_type=invoice  confidence=0.88
  invoice_number=INV-2026-0001   invoice_date=2026-11-24   due_date=2026-12-24
  vendor_name=Pat Manufacturing B.V.   customer_name=Nordwind Mobility B.V.
  po_number=PO-2026-0142   total=175450.00 EUR   currency=EUR
  tax=823456789.00   <-- WRONG (see F1)
  line_items: 3, amounts 122500.00 / 18000.00 / 4500.00, qty=null, unit_price=null

PI-2026-0007_proforma  -> document_type=invoice  confidence=0.86   (see F6)
  invoice_date MISSING -> validation blocks it on MISSING_FIELD invoice_date
  po_number=2026-0142   <-- hyphen eaten (see F5)

DSP-2026-0031_packing-list -> document_type=invoice  confidence=0.50
  line_items: 0   (correct: no money on a packing list)
```

`validateDocument()` on the invoice:

```
LINE_ITEM_SUM_MISMATCH : line items sum to 145000.00 but total is 175450.00
TAX_EXCEEDS_TOTAL      : Tax is greater than the total
```

**Both failures are extractor defects, not document defects** — the invoice's arithmetic is
145,000.00 + 30,450.00 = 175,450.00.

Answer to "does Pat detect the items?" — **the object_ids are read into text and land in the
line items, but nothing resolves them**: there is no lookup against `objects` / SKU anywhere
in `extract.js`, `pipeline.js` or `xdocs.js`.

## 5. Findings, in priority order

| # | Severity | Finding | Evidence | Fix |
|---|---|---|---|---|
| F1 | **High** | The **VAT ID is parsed as the tax amount** — `VAT NL8234.567.89.B01` → `823456789.00`. Any real invoice triggers this, and it then fails `TAX_EXCEEDS_TOTAL`. | `tax=823456789.00` on all three documents | `documents/extract.js` amounts regexes + `normalizeAmount`: require a currency token before the number (`[€$£¥]` or `EUR\|USD\|GBP`), and reject strings with more than one decimal separator. Keep the Art 226(3) VAT ID — the extractor must tolerate it. |
| F2 | **High** | Line items (net) are compared to `total` (gross) → `LINE_ITEM_SUM_MISMATCH` on every correct VAT invoice. | 145,000 vs 175,450 | `documents/validate.js`: compare to `subtotal` when extracted, else to `total − tax`. |
| F3 | **High** | **No item-master resolution.** `object_id` / SKU / description never touch `objects` or `core.items`. | no `sku`/`object` reference in extract/pipeline/xdocs | `documents/pipeline.js`, after extraction: regex UUIDs and SKUs out of each line, look up `objects`, attach `resolved: {object_id, sku, name, confidence}`; unresolved lines become a review item, not a silent null. |
| F4 | Med | `quantity` and `unit_price` are always `null` — the scanner needs ≥3 money tokens per row to infer a unit price. | `qty=null unit=null` | Parse the row as columns (Docling gives table structure) or read qty as `(\d[\d,]*)\s*(EA\|PCS\|KG…)` and unit price as the token immediately left of the line amount. |
| F5 | Med | `po_number` eats the separator hyphen: `PO-2026-0142` → `2026-0142`. | PI + invoice | `documents/extract.js`: drop `-` from the `[:#-]?` separator class. |
| F6 | Med | No `proforma_invoice` or `packing_list` document type. The PI is classified **invoice** (0.86) and would be posted as a receivable; the packing list as invoice (0.50). | classifier output | Add both types to `DOC_TYPES` + `classify()` and mark them non-posting (proforma: `requires_ledger: 0`; packing list → `WRDOC.SHIP` evidence). Until then, do **not** ingest PI and invoice together — you can get two receivables for one shipment. |
| F7 | Low | Multi-column text merges in extraction and pollutes `customer_name`. | fixed here by one-key-per-line | If you reintroduce a multi-column footer, fix `scanFields` to cut at column gaps / cap the capture at `[^\n·|]{2,80}`. |
| F8 | Info | Two decimals on weights would be read as money (`7,800.00`), so the packing list uses one decimal. Worth knowing for the warehouse templates. | — | — |

## 6. How to run the real thing

```bash
# 1. Docling Serve (required — the pipeline has no PDF text layer of its own)
docker compose -f docker-compose.docling.yml up -d
npm run documents:check          # must exit 0

# 2. Backend
npm start                        # :4000

# 3. Hand over one document (multipart, any field name)
curl -s -F "file=@test_doc/INV-2026-0001_invoice.pdf" \
     -H "x-uploaded-by: test-bench" \
     http://localhost:4000/api/ingest | jq

# then follow it
curl -s http://localhost:4000/api/ingest/<document_id>/extraction | jq
curl -s http://localhost:4000/api/ingest/<document_id>/validation | jq
```

Or drop the files into `var/intake/` and let the watcher pick them up.

Expected on the current code: `document_type=invoice`, `status` blocked by review items
(F1/F2), and no object resolution (F3).

## 7. Files

```
build-docs.js                  generator (HTML → PDF via headless Chrome)
seed-test-bench.sql            the 3 objects + specs + relations (SQLite pat.db)
PI-2026-0007_proforma.pdf/.html
INV-2026-0001_invoice.pdf/.html
DSP-2026-0031_packing-list.pdf/.html
*.txt                          text layer used for the detection test
```

WeasyPrint is installed on this machine but broken (`libgobject-2.0-0` missing), so the
generator prints through headless Chrome; no extra dependency is needed.

---

## 8. Resolution log — fixes applied after this report

Applied 2026-11-27 against `main`. All six code findings are closed and every one now has a
regression test in `tests/testbench.test.js` that runs on **these three documents' text**,
not on fixtures written to match the extractor.

| # | Status | What changed | Test |
|---|---|---|---|
| F1 | **fixed** | Amount labels now require a currency token or `:` before the number, and `normalizeAmount` rejects impossible digit grouping. `VAT NL8234.567.89.B01` no longer reads as 823456789.00. | `F1: the VAT registration number is not read as the tax amount` |
| F2 | **fixed** | `validate.js` compares line items to `subtotal`, else `total − tax`. A correct VAT invoice now passes. | `F2: a correct VAT invoice passes validation` |
| F3 | **fixed** | New `documents/resolve.js`: object_id → SKU → exact name, attached as `resolved:{object_id,sku,name,confidence,via}`. Unresolved lines open a **warning** review item; a missing object master degrades to `OBJECT_MASTER_UNAVAILABLE` instead of crashing. Wired into `pipeline.js`. | 3 tests |
| F4 | **fixed** | Column-aware line parser: quantity + UOM from `100 EA`, unit price from the token before the line amount, description from the 1–3 lines above the numeric row (SKU preferred), UUIDs/HS codes stripped into `identifiers`. | `F4: line items carry quantity, unit price and a clean description` |
| F5 | **fixed** | `po_number` separator class no longer contains `-`; `\bpo\b` stops "posted" matching. | `F5: the PO number keeps its hyphen…` |
| F6 | **fixed** | New source types `proforma_invoice` / `packing_list` (migration 008 widens the `doc_type` CHECK), new Xdcos `XDOC.PROFORMA` / `WRDOC.PACKING` (both post nothing), and a **declared-type override**: a document whose machine block says `Document type: …` wins over heuristics at confidence 0.99. | 3 tests |

F7 (multi-column merge) is moot with one-key-per-line footers and left as-is; F8 (weights at
one decimal) stands as guidance.

### Current output on the bench

```
INV-2026-0001_invoice   invoice (0.99)          -> ADOC.PUR.INVOICE
  net 145000.00 · tax 30450.00 · total 175450.00 EUR · items 3 (resolved 3) · PASS

PI-2026-0007_proforma   proforma_invoice (0.99) -> XDOC.PROFORMA
  net 145000.00 · tax 30450.00 · total 175450.00 EUR · items 3 (resolved 3) · PASS

DSP-2026-0031_packing-list  packing_list (0.99) -> WRDOC.PACKING
  no amounts · items 0 · PASS
```

Two consequences worth noting:

1. **The proforma can now be ingested alongside the invoice without creating two
   receivables** — it classifies as an offer and its Xdoc posts nothing. The old accidental
   protection (a missing `invoice_date`) is gone, deliberately.
2. **The FX rule no longer applies to non-posting documents.** A EUR proforma is not a
   monetary item yet; the rate belongs on the invoice that posts. (IAS 21.21 still requires
   it there — the EUR invoice in this bench would need `fx_rate` + `fx_rate_date`.)
