# M12 — Document understanding audit, Xdocs failure capture and HIL diagnosis

Branch `m12-p0a-isolation`, base `737865d`. Development stage: measurement first, then the smallest mechanism
that turns failures into evidence. **Persian is out of scope** (no cases, metrics or selectors).

---

## 1. What was measured, and against what

Ground truth was produced **independently of the pipeline**: a small PDF text extractor
(`/tmp/pdftext.py`, inlined in `scripts/audit-documents.js`) reads the content streams directly, and the field
values were transcribed from that text by hand. Docling output and `extract.js` output were never used as truth.

Chain measured end to end on four existing fixtures:

```
PDF → independent text → ground truth
    → Docling (live service :5001) → markdown + JSON + page attribution
    → documents/extract.js → fields
    → documents/claims.js → claims, page provenance, decimal form
```

`scripts/audit-documents.js` writes `/tmp/audit/report.json` plus every intermediate artifact
(`<doc>.md`, `<doc>.json`), so each number below can be re-derived.

## 2. Docling conversion quality — A

| document | pages | ms | text recall | text precision | page-2 attribution |
|---|---|---|---|---|---|
| acme-inv-1001 | 1 | 6306 | **1.000** | **1.000** | n/a |
| acme-inv-1002-multipage | 2 | 1066 | **1.000** | **1.000** | **correct** ("Assembly labour" on page 2) |
| bosch-inv-77120 | 1 | 1118 | **1.000** | **1.000** | n/a |
| continental-inv-20841 | 1 | 1112 | **1.000** | **1.000** | n/a |

Conversion failures: 0. Page identification and provenance: correct on the only multi-page document.

**One negative finding that matters more than the table:** `tables: 0` in the Docling JSON for every invoice.
The line items are emitted as text blocks, not reconstructed as a table. Docling did not lose the text — the
extraction stage has no table to work with.

### Docling configuration comparison — NOT DONE

The standard pipeline only. OCR-enhanced, table-focused and VLM configurations were **not** evaluated: the
fixtures are digital (no scanned pages), and the remaining budget went to the failure mechanism. I will not
claim a comparison I did not run. This is the largest gap in this stage's brief.

## 3. Heuristic extraction quality — B

Field-level exact match against independent truth, four documents:

| field | result | note |
|---|---|---|
| invoice number | **4/4** | |
| invoice date | **4/4** | |
| due date | **4/4** | |
| currency | **4/4** | |
| subtotal | **4/4** | exact decimal strings, not floats |
| VAT amount | **4/4** | |
| gross total | **4/4** | |
| **vendor** | **0/4** | value is `"Acme Metals Bill To: Pat Industries"` — the capture runs past the `Vendor:` label into the next field |
| **line items** | **0/4** | 1 of 3 and 2 of 4 items recovered |

Both defects are **extraction-rule limitations**, not conversion failures: the correct text is present in the
Docling output (`vendor_name` evidence quotes `"Vendor: Acme Metals Bill To: Pat Industries"`). For line items,
the source has a `Description Qty Unit Amount` header but Docling emitted no table, so the text-based line
parser under-captures.

Classified accordingly: `extraction_failure` for both. No fabricated or inferred accounting value was produced.

## 4. Claims and provenance — C

| document | claims | traceable (page ≥ 1, source_text, document id) | pages | decimals |
|---|---|---|---|---|
| acme-inv-1001 | 6 | 6/6 | [1,1,1,1,1,1] | exact |
| acme-inv-1002-multipage | 6 | 6/6 | **[2,2,2,1,1,1]** | exact |
| bosch-inv-77120 | 6 | 6/6 | [1,1,1,1,1,1] | exact |
| continental-inv-20841 | 6 | 6/6 | [1,1,1,1,1,1] | exact |

Page provenance is not decorative: three claims of the multi-page invoice are attributed to page 2, matching
where the items actually are. Amounts remain decimal strings (`"999.00"`), never floats.

Not measured here: duplicate-claim behaviour on reprocessing and indexing coverage — both were measured in the
previous stage (idempotent re-embedding, 25/25 nodes) and are not re-derived in this one.

## 5. Xdocs failure capture and HIL — D, F

New module `documents/diagnostics.js`, migration `025_document_diagnostics.sql`:

- `document_failures` — the original observation, written once.
- `document_failure_history` — every review/reclassification/correction, append-only.
- twelve closed classes (`source_information_absent`, `docling_conversion_failure`, `ocr_failure`,
  `table_or_layout_failure`, `extraction_failure`, `claim_normalisation_or_provenance_failure`,
  `indexing_failure`, `candidate_generation_failure`, `ranking_failure`, `evidence_sufficiency_failure`,
  `requirement_interpretation_failure`, `genuine_ambiguity`).
- `classify()` is deliberately conservative: no evidence ⇒ `genuine_ambiguity`, never "retrieval failure".
- `view()` returns the untouched `original` next to the effective HIL state, so a correction can never rewrite
  the observation it corrects. That difference is the point of the mechanism.

**Sampled Xdocs failures: none.** No live Xdocs match failure was produced in this stage, so the distribution is
empty. The mechanism is implemented and tested; it is not yet carrying real data — an empty table is reported
as empty, not as a clean bill of health.

## 6. Cloud LLM analyst — implemented, not executed

`documents/failure-analyst.js` is provider-independent: the caller injects `ask({system,user})`. It returns
`observed` / `hypotheses` separately, a stage from the closed list, a testable correction, expected impact and
verification cases, and hard-codes `classified_by: "analyst"`, `awaiting_human_confirmation: true`,
`applies_automatically: false`.

**It was not run.** No cloud provider is configured in this deployment and sending document evidence off-box
needs explicit authorisation (the platform's standing rule). So: implementation and boundary tested
(refuses unknown stages, cannot apply anything), **analysis quality unverified**. No claim about its diagnostic
accuracy is made.

## 7. Dashboard — Document Understanding & Xdocs Diagnostics

Added to the existing `Retrieval & Indexing` module (same React/Babel setup, no new framework) and served by the
same read-only endpoint: `GET /api/observability/retrieval` now carries a `documents` section read from SQLite,
explicitly separated from the PostgreSQL index counts with the note that the two are not comparable.

Panels: document status counts, recorded failures by class, awaiting-HIL count, recurring classes, and an
experiments panel that states `not_measured` because experiment records are not yet served by the API.

Verified by request: `200`, `documents.state = available`, `source: sqlite`,
`documents_by_status: [{needs_review: 15}]`, `failures: {by_class: [], pending_review: 0}`.

**Not visually validated**: no browser rendering test was run for this section.

## 8. Tests

```
node --test tests/document-diagnostics.test.js   9 tests, 9 pass
npm test                                        679 tests, 585 pass, 0 fail, 91 skipped
```

New coverage: signal→class mapping for all eleven evidence flags plus the no-evidence case, missing
`document_id` refusal, unknown-class refusal with nothing written, original-record immutability across HIL
corrections, reviewer requirement, patterns/pending counts, analyst unavailability without a provider,
structured proposal with hypothesis labelling, and refusal of an out-of-list stage.

## 9. Remaining defects and limitations

1. **No Docling configuration comparison** (OCR / table-mode / VLM) — the brief's largest unmet item.
2. **`vendor` field contaminated** by the following label; **line items under-recovered** (1/3, 2/4). Both are
   extraction-rule defects with a known evidence trail; neither is fixed here (fixing rules is an experiment,
   and experiments need their own evaluation).
3. **No scanned documents** in the corpus, so OCR quality is unmeasured.
4. **No Spanish PDFs**: the corpus is English-only at document level (the v5 synthetic corpus covers Spanish at
   text level, not through Docling).
5. **No multi-VAT-rate, credit-note, or multi-page-table fixtures** measured.
6. **No live Xdocs failures sampled**, so the HIL distribution is empty.
7. **LLM analyst not executed**; no diagnosis accuracy can be reported.
8. Indexing coverage and retrieval metrics were not re-measured in this stage; they stand at the previous
   stage's values (298 Rust tests, v5 EN/ES results in `M12_EN_ES_RETRIEVAL_AND_DASHBOARD.md`).

## 10. Recommended next stage

1. Build the missing document fixtures (scanned, multi-rate VAT, credit note, Spanish) and run the Docling
   configuration comparison — with OCR and table mode measured, not assumed.
2. Fix the two extraction defects **as a versioned experiment** with before/after field accuracy on the same
   ground truth, then keep or revert on evidence.
3. Wire experiment records into the dashboard instead of `/tmp` JSON.
4. Only then consider the analyst against a real provider, with the human-confirmation boundary already in place.

## 11. Commit and status

Commit recorded below (`M12: document understanding audit...`), branch `m12-p0a-isolation`.
Files: `scripts/audit-documents.js`, `documents/diagnostics.js`, `documents/failure-analyst.js`,
`migrations/025_document_diagnostics.sql`, `tests/document-diagnostics.test.js`, `server.js`,
`public/main-platform.jsx`, this document.

**Nothing pushed. Nothing activated.** No index, baseline, threshold, RLS policy or extraction rule was changed;
no proposed PostgreSQL migration was applied; no document evidence left the machine.
