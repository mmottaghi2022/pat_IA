# Phase 2A — controlled Docling table-capability experiment

Branch `m12-p0a-isolation`. Isolated investigation only: no extraction change, no claim change, no RAG change,
no model change, no migration, no production data. Synthetic fixtures are labelled as such.

---

## 1. Environment (inspected, not assumed)

| | |
|---|---|
| Docling | **2.154.0** (docling-serve 1.40.0, docling-core 2.108.0, docling-ibm-models 4.0.5, docling-parse 7.28.0) |
| API | `POST /v1/convert/source/async` → `task_id`, poll `/v1/status/poll/{id}`, read `/v1/result/{id}` — **asynchronous** |
| Options declared by this build | 50 keys including `do_table_structure`, `table_mode`, `table_cell_matching`, `table_structure_preset` |
| Current integration | `documents/docling.js` sends `to_formats`, `do_ocr`, `table_mode` (default `accurate`), `image_export_mode`, `abort_on_error` — **`do_table_structure` is never sent** |

Output fields carrying table structure: `tables[]` with `data.table_cells[]` (`text`, `start_row_offset_idx`,
`start_col_offset_idx`, `bbox`), plus `prov[].page_no`. Cells carry geometry in this build.

## 2. Fixtures (synthetic, deterministic, independent ground truth)

`tests/fixtures/docling-tables/` — generator + four PDFs + `ground-truth.json` transcribed from the generator's
layout, never from Docling.

| fixture | geometry | pages | rows | notes |
|---|---|---|---|---|
| A-ruled | 11 drawn rules, 4 columns | 1 | 3 | conventional bordered table |
| B-borderless | **0 rules**, aligned columns | 1 | 3 | same content as A |
| C-wrapped | 0 rules | 2 | 3 | two-line description, uneven gaps, repeated header |
| D-multipage | 0 rules | 2 | 4 | repeated header, different row positions on page 2 |

## 3. Results — measured

Configurations: **A** current integration defaults · **B** `+do_table_structure=true` · **C**
`do_table_structure=true, table_mode=fast`.

| fixture | cfg | tables | rows matched | false rows | cells text/total | bbox | adapter items | item recall | md table |
|---|---|---|---|---|---|---|---|---|---|
| A-ruled | A | **1/1** | 0/3 | 1 | 4/4 | 100 % | 1 | 0.00 | yes |
| A-ruled | B | **1/1** | 0/3 | 1 | 4/4 | 100 % | 1 | 0.00 | yes |
| A-ruled | C | **1/1** | **3/3** | 1 | **16/16** | 100 % | **3** | **1.00** | yes |
| B-borderless | A/B/C | **0/1** | 0/3 | 0 | 0/0 | — | 3 | **1.00** | no |
| C-wrapped | A/B/C | **0/2** | 0/3 | 0 | 0/0 | — | 2 | 0.67 | no |
| D-multipage | A/B/C | **0/2** | 0/4 | 0 | 0/0 | — | 4 | 0.75 | no |

### Three findings

1. **`do_table_structure` is a no-op here.** A and B are byte-identical in every metric — the installed build
   already runs table structure by default. Adding the flag to the integration would change nothing.
2. **Ruled tables are reconstructable — but only under `table_mode=fast`.** With `accurate` Docling detects the
   table but emits **only the 4 header cells** (rows 0/3); with `fast` it emits **16 cells, 3/3 rows, 100 %
   bbox**, and the adapter then recovers 3/3 line items. That is the opposite of the expected "accurate is
   better" ordering and needs replication before anyone acts on it.
3. **Borderless tables are not detected at all** — 0/1 and 0/2 across every configuration. This is the same
   geometry as all four real invoice fixtures, which is why they report zero tables: **the defect is the source
   layout, not the adapter and not a misconfiguration.** For those documents the deterministic text
   segmentation in v2 is the only path, and it scores 1.00 (simple), 0.67 (wrapped), 0.75 (multipage).

### Adapter finding (the distinction you asked for)

For the ruled fixture under config C, Docling produced a full grid **and** the adapter consumed it (3 items,
recall 1.00), so nothing is lost downstream *when the grid exists*. Under configs A/B the grid had only the
header row, so the adapter received structure that was already incomplete — the loss is **upstream of Pat_IA**.

## 4. Decision matrix applied

| observed | conclusion |
|---|---|
| Ruled + `table_mode=fast` fully reconstructed | preserve table structure when present; the adapter already does |
| Borderless not detected in any configuration | **Docling capability limitation for these layouts**; do not claim ruled success generalises |
| `do_table_structure` no-op | do not add it as if it were a fix |

**Root cause for the four real invoices:** borderless/aligned layout (identical to fixture B). Attributed to the
source layout, **not** to Pat_IA's adapter and **not** to a configuration mistake. The earlier statement "Docling
detected zero tables" was correct but incomplete; the reason is now demonstrated.

## 5. Recommended implementation path

1. **Do not switch the pipeline to `table_mode=fast`** on this evidence: it is one run, one synthetic fixture,
   and the accurate/fast inversion is unexplained. Replicate first (5 repeats, plus the real fixtures).
2. **Keep v2's arithmetic segmentation as the primary structural path** for borderless invoices; improve it for
   the two measured gaps (wrapped descriptions 0.67, multipage 0.75).
3. **Preserve Docling tables when they exist**: store the grid (rows, cells, page, bbox) alongside the text, so a
   ruled table is never flattened. The adapter already reads tables; the representation is what needs storing.
4. **Add the capability fixture to CI** as a labelled regression test: ruled must stay 1 table/16 cells under the
   chosen mode; borderless must keep 0 tables and be handled by segmentation.
5. Investigate the accurate-vs-fast inversion only if replication reproduces it; otherwise treat it as a
   finding about *this* build and leave the default alone.

## 6. My own defect, recorded

The **first run of this experiment was invalid**: the service is asynchronous, and my harness parsed the
`task_id` response as a document, producing twelve vacuous "0 tables / 0 cells" rows. I caught it because v2 also
returned nothing, which was implausible. Fixed by polling like `documents/docling.js` does; every number above is
from the corrected run. This is the second time in this engagement that a harness bug mimicked a product defect.

## 7. NOT_EVALUABLE

- Real-world scanned/ruled invoices (none exist in the corpus).
- Spanish documents through Docling.
- Table accuracy under repeated runs (single run per cell; no variance measured).
- `table_structure_preset` values (declared by the schema, not exercised: no documented value set found).
- Docling's table behaviour on multi-column layouts with merged cells (no fixture).

## 8. Tests and files

Fixtures: `tests/fixtures/docling-tables/{generate.py, A-ruled.pdf, B-borderless.pdf, C-wrapped.pdf,
D-multipage.pdf, ground-truth.json}`. Harness: `scripts/docling-table-experiment.js` (writes
`/tmp/docling-tables/metrics.json` + raw JSON/markdown per fixture and configuration). No production file was
modified; `documents/extract.js`, `documents/claims.js` and the RAG path are untouched.
