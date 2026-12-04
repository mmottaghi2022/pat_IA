# M12 — Invoice extraction accuracy and Docling table reconstruction

Branch `m12-p0a-isolation`, base `3a75f9c`. Two experiments, measured against **independently transcribed ground
truth** (the PDFs' own text, read by a direct extractor — never Docling's or the extractor's output).
Persian out of scope. Nothing activated, nothing pushed.

---

## 1. Experiment A — extraction-rule correction

### A1. Vendor: `0/4 → 4/4`

**Root cause.** `scanFields` captured to end-of-line. Docling legitimately merges the label line
(`Vendor: Acme Metals Bill To: Pat Industries`) into one block, so the capture ran into the next field.

**Correction (v2).** The captured value is cut at the next known field label (`bill to`, `customer`, `invoice no`,
`due date`, `total`, `po number`, `iban`, …), with the trimmed original kept in `trimmed_from` so the
observation is not lost. Empty results delete the field rather than leaving a blank claim.

### A2. Line items: `0/11 → 11/11`

**Root cause — it is not a retrieval, model or OCR problem.** Docling emits the entire item area as **one text
block on one line**:

```
Description Qty Unit Amount Steel bracket 40mm 100 4.00 400.00 Mounting plate 50 8.00 400.00 …
```

A per-line parser can therefore only ever see one row. That is why v1 produced 1–2 items per invoice and 5
false items.

**Correction (v2).** A merged block is segmented by **arithmetic**: a row is `<description> <qty> <unit price>
<line amount>` where `qty × unit_price == line_total` in exact integer cents. Descriptions are the words
between rows (so wrapped descriptions stay attached); page comes from the block provenance. A triple that fails
the arithmetic check becomes a reported **ambiguous** candidate, never a row.

| document | v1 vendor | v1 items | v2 vendor | v2 items | v2 page/desc/qty/unit/total |
|---|---|---|---|---|---|
| acme-inv-1001 | ✗ | 1/3 (1 false) | ✓ | **3/3** | 3/3 each |
| acme-inv-1002 (2 pages) | ✗ | 2/4 (2 false) | ✓ | **4/4** | 4/4 each, incl. page 2 |
| bosch-inv-77120 | ✗ | 1/2 (1 false) | ✓ | **2/2** | 2/2 each |
| continental-inv-20841 | ✗ | 1/2 (1 false) | ✓ | **2/2** | 2/2 each |
| **aggregate** | **0/4** | **0.000**, 5 false | **4/4** | **1.000**, 0 false, 0 ambiguous | 11/11 |

Exact decimals preserved (`"4.00"`, `"400.00"`); no value invented; quantities are integers from the source.

## 2. Experiment B — Docling table reconstruction

### Why zero tables: measured, not assumed

The fixture PDFs contain **no table geometry**: 0 `re` (rectangle) operators, 0 `l` (line) operators, 22–23
`Tj` text operators. The invoice "table" exists only as column-aligned text. Docling (2.154.0 via docling-serve
1.40.0) groups that area into a single text block and detects `tables: 0`.

### Configuration comparison actually run

| configuration | tables detected | markdown chars | latency |
|---|---|---|---|
| `table_mode=accurate` (default) | **0** | 408 / 453 / 376 / 415 | 4.2 s / 1.1 s / 1.1 s / 1.1 s |
| `table_mode=fast` | **0** | identical | 4.1 s / 2.1 s / 1.1 s / 1.1 s |

The option matrix available to the integration is `table_mode`, `table_cell_matching`, `do_ocr`, `pipeline`,
`do_table_structure`, `table_structure_preset`, plus VLM presets (declared by `/v1/convert/file`'s schema).
`do_table_structure` and the VLM presets are **not** exposed by `documents/docling.js` — a finding in itself.

**Not run:** OCR-enhanced and VLM configurations. There are no scanned fixtures, and VLM presets may download
substantial assets, which the brief requires checking beforehand. I will not report a comparison I did not run.

### Four-way comparison — honest shape

| | v1 extraction | v2 extraction |
|---|---|---|
| **existing Docling** | vendor 0/4, items 0.000, 5 false | vendor 4/4, items 1.000, 0 false |
| **improved Docling** | *identical output* | *identical output* |

The Docling arm produced **byte-identical markdown and JSON** in both configurations, so the four-way collapses
to two distinct cells. The improvement is entirely in the extraction rules; Docling is neither the cause nor, on
this corpus, part of the fix. That is the honest result, not a four-cell table padded with duplicates.

### Next viable approach for tables

1. Coordinate-based row reconstruction from the PDF text positions (Docling's `bbox`), rather than block text.
2. An upstream fixture with real table geometry (ruled cells), to test whether Docling reconstructs tables at all
   on this version — the missing control experiment.
3. Only then consider `do_table_structure`/`table_structure_preset` exposure in the integration.

## 3. Claims and provenance under v2

| check | result |
|---|---|
| claims per document | 6 |
| traceable (page ≥ 1, `source_text`, document id) | **6/6** |
| page provenance (multipage invoice) | **[2,2,2,1,1,1]** — page-2 items attributed to page 2 |
| reprocessing | **identical bundle digest** (`content_sha256`) → idempotent |
| line-item decimals | `"5.25"`, `"630.00"` — 2dp preserved |

**Defect found while verifying (not fixed):** claim `value` is a string but its **scale is canonicalised away** —
`total` is `"1911.6"`, `subtotal` `"1770"`, while line items keep `"630.00"`. Numerically exact, scale not
preserved. Two representations therefore coexist; a future stage should normalise claim money to a fixed scale
per currency.

## 4. HIL diagnostics

No change was required: `document_failures` + append-only `document_failure_history` already record observation,
classification, correction and reviewer, and `view()` returns the untouched original beside the effective state.
No live extraction failure was sampled in this stage, so the distribution remains empty — reported as empty.

New: `extraction_experiments` (migration 026) records each audit run with configuration, corpus version, metrics
and per-document results, so experiments stop living in `/tmp`.

## 5. Dashboard

The Document Understanding section now renders **measured experiment rows** from `extraction_experiments`:
extractor, vendor correct/total, item completeness, false items, tables detected, Docling mode — with
experimental rows labelled `experimental` and v1 labelled as the active baseline.

Verified by request: `200`, `documents.experiments.state = available`, two rows
(`heuristic-v1`: vendor 0/4, completeness 0.0, tables 0; `heuristic-v2`: vendor 4/4, completeness 1.0, tables 0).

**No browser rendering test was run** — the environment's headless check drives specific panels and I did not
extend it for this section. The UI change is syntax-valid and served, and that is the limit of the claim.

## 6. Tests

```
node --test tests/document-extraction-v2.test.js    8 tests, 8 pass
npm test                                            679 tests, 585 pass, 0 fail, 91 skipped
```

New coverage: v1 baseline behaviour pinned (it must keep capturing to end-of-line, or the comparison loses its
control), v2 boundary cut preserving `trimmed_from`, boundary variants across labels and line breaks, merged-row
segmentation with exact decimals, arithmetic-failure → ambiguous (never a row), no header → no items, wrapped
descriptions, per-page attribution across pages.

## 7. Files changed

`documents/extract.js` (`heuristic-v2`, `cutAtBoundary`, `segmentMergedRows`; v1 untouched and still default),
`scripts/audit-documents.js` (line-item ground truth, v1/v2 scoring, experiment persistence, table counts),
`migrations/026_extraction_experiments.sql`, `server.js` (experiments in the read-only payload),
`public/main-platform.jsx` (experiments panel), `tests/document-extraction-v2.test.js`, this document.

## 8. Classification

| Item | Status |
|---|---|
| Vendor boundary defect corrected | **implemented and independently verified** (4/4) |
| Line-item extraction improved | **implemented and independently verified** (1.000, 0 false) |
| Exact decimals, page provenance | **verified** on line items; **claim-level scale not preserved** |
| Idempotent reprocessing under v2 | **verified** (identical digest) |
| Docling table investigation + mode comparison | **measured** (accurate vs fast; both 0 tables) |
| OCR / VLM configuration comparison | **not done** (no scanned fixtures; asset download not authorised) |
| Four-way comparison | **done, but degenerate**: Docling identical, two distinct cells |
| Dashboard experiment panel | **implemented, data-verified, not browser-tested** |
| v2 as active extractor | **not activated** — v1 remains default until separately approved |

## 9. Remaining limitations

- Corpus is four digital English invoices. No scanned, no Spanish, no credit notes, no multi-rate VAT.
- `tables = 0` is a property of the fixtures; Docling's table capability is **untested** here.
- No coordinate-based table reconstruction implemented.
- Claim money scale not normalised (see §3).
- No live Xdocs failure sampled for HIL.

## 10. Recommended next stage

1. Add a **ruled-table control PDF** and a scanned invoice, then re-run the Docling matrix (incl.
   `do_table_structure`, `table_structure_preset`) — this is the missing capability test.
2. Coordinate-based row reconstruction from Docling `bbox` as the fallback for geometry-free layouts.
3. Normalise claim money to fixed scale per currency, with a migration and a test.
4. Promote v2 only after a held-out extraction set (Spanish + scanned) confirms it, then flip the default in a
   separate, reviewable change.
