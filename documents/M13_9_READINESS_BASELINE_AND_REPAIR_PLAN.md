# Docling + RAG readiness — Phase 1 baseline and repair plan

Branch `m12-p0a-isolation`. **No implementation yet.** This is the baseline and the proposed plan, as the
brief requires before code changes. Nothing pushed, no migration activated, no model changed.

---

## 1. Stage-by-stage baseline

| stage | entry point | input → output | information lost | failure behaviour | provenance | genuinely executed? |
|---|---|---|---|---|---|---|
| ingestion | `documents/intake.js`, `documents/pipeline.js` | file → document row + job | — | review opened on failure | document id + sha256 | yes (SQLite) |
| Docling | `documents/docling.js:312 convert()` | PDF → markdown + JSON + pageCount | **table structure** (see §2.1) | explicit error, artifact kept | page numbers on blocks | yes (live service) |
| extraction v1/v2 | `documents/extract.js:969` registry `heuristic-v1`, `heuristic-v2` | markdown/JSON → fields + line_items | line rows when block is merged (v1) | warnings[] | page + self_ref + evidence text | yes |
| claims | `documents/claims.js:225 buildBundle()` | extraction → claims bundle + hash | **monetary scale** (§2.5) | skips claim with reason | page, source_text, document id | yes |
| persistence | `crates/patia-retrieval/src/index.rs:252 index_bundle`, `:623 embed_version_nodes` | bundle → `rag.node`, `rag.embedding` | — | `IndexError` classified transient/permanent/authorisation | node meta + source hash | yes, in disposable clusters only |
| embeddings | `crates/patia-retrieval/src/embed.rs` `OllamaEmbedder` | text → 1024-d L2 vectors | — | `Failed` propagated, never a silent fallback | model digest + dims recorded | yes (`bge-m3`) |
| retrieval | `engine.rs:522 lexical_hits`, `:629 vector_hits`, `rank.rs:44 fuse` (RRF k=60) | query → ranked lists | — | vector failure appended to `unavailable` (not silent) | node provenance per item | yes |
| evidence assembly | `packet.rs`, `sufficiency.rs`, `conflict.rs` | candidates → packet + verdict | — | abstains explicitly | citations resolved | yes |
| downstream | `documents/xdocs.js`, `documents/diagnostics.js` | claims + evidence → match / HIL item | — | unmatched routed to HIL | append-only history | partial (no RAG-assisted path) |

**Executed vs simulated:** every stage above has been run in this engagement against real files and a real
disposable PostgreSQL. The one exception is **Xdocs matching**, which has never been invoked programmatically
(no callable entry point located) — it is `NOT_EVALUABLE` today, not "passing".

---

## 2. Defect register — reproduced, explained, or retracted

| # | previous finding | status now | evidence |
|---|---|---|---|
| 2.1 | Docling detected **0 tables** | **reproduced, cause identified** | source PDFs contain **0 `re` (rect) and 0 `l` (line) operators**, 22–23 `Tj` text operators. The invoice "table" exists only as column alignment. `table_mode=accurate` and `fast` produce **byte-identical** markdown, 0 tables. Docling's table capability is therefore **untested**, not proven broken. |
| 2.2 | v2 recovered **11/11** line items, 0 false | **reproduced** | measured on all four invoices, per-document and aggregate, against transcribed truth. |
| 2.3 | Qwen 0.5 B failed line items | **reproduced** | `acme-inv-1002`: headers 6/6 correct, items **1/4**, quantity `60` taken from `60mm`, `360.00` from the wrong row. Same prompt given to a larger model recovered 4/4 — data sufficient, model limiting. |
| 2.4 | "hybrid indexing path contained **empty-text** defects" | **retracted — it was mine** | the empty text was in **my M12 benchmark harness** (hybrid nodes were built with `""`), not in the product path. `index.rs` writes `serde_json::to_string(&canonical)` as node text. I previously reported this as a product defect; that was wrong and is corrected here. |
| 2.5 | claim money **loses trailing zeros** | **reproduced and explained at code level** | `claims.js:84 canonicalDecimal` documents it: *"exact, no float, no trailing zeros (`925.00` → `925`)"*. So `total` becomes `"1911.6"`, `subtotal` `"1770"`, while line items keep `"630.00"`. This is a **design/requirement conflict**, not an accident: the function does exactly what it says, and the M13 requirement says source scale must be preserved. |
| 2.6 | RAG catalogue too small | **reproduced** | 12 items across 4 types; 5 categories unavailable; 1 required item genuinely absent (`approval-thresholds`). Coverage is narrow: two policies about money/provenance, not an operational knowledge base. |

**Net:** four findings confirmed, one explained at source, one retracted as an error of mine. That is the honest
starting point — and 2.4 matters, because blaming the product for a harness bug is exactly the kind of mistake
this reset is meant to catch.

---

## 3. Proposed repair plan

### Phase 2 — document representation (target: `DOCUMENT_PIPELINE_READY`)

1. **Prove whether Docling can do tables at all.** Build a *synthetic control PDF with real table geometry*
   (ruled cells) — clearly labelled synthetic — and convert it. This is the missing capability test: without
   it, "0 tables" cannot be attributed. Also test `do_table_structure` and `table_structure_preset`, which the
   integration currently does not send.
2. **Keep the flattened block as a first-class input** for geometry-free invoices and improve v2's segmentation
   (headers, wrapped descriptions, repeated headers across pages, ambiguous rows).
3. **Representation:** store both (A) original Docling output + file hash + page/bbox where available, and
   (B) structured rows with page, row index and source region. Never discard the text.
4. **Measure separately:** table detection P/R, row detection P/R, column assignment, description/qty/price/
   total accuracy, header accuracy, **scale preservation**, provenance completeness, false positives.
   v1 / v2 / repaired candidate reported separately, ground truth transcribed by hand.
5. v2 stays **experimental** until this passes; v1 remains the default.

### Phase 3 — knowledge catalogue (target: coverage matrix, not vector count)

1. Inventory every source domain; produce the coverage matrix with the five states you specified
   (absent / not ingested / ingested-not-indexed / indexed-not-retrievable / intentionally excluded).
2. Ingest all authorised real sources through the existing paths (bootstrap + indexer), idempotently, with
   provenance and hashes. **No synthetic business facts.**
3. Keep `approval-thresholds` absent and tasks T1/T2/H1 `UNSUPPORTED_TASK`.
4. Readiness requires ≥ 5 distinct types with multiple independent sources, each category carrying an explicit
   result — not "the index has many vectors".

### Phase 4 — retrieval repair and relevance benchmark (target: `RAG_READY`)

1. Verify end-to-end: real vectors (digest, 1024, L2), non-empty text, metadata, lexical/vector/hybrid, dedupe,
   packet assembly, citations, index-version isolation, tenant/org isolation, fail-closed on embedding failure.
2. Re-test the two specific defects: empty-text (harness) and claim scale (product).
3. Run A lexical / B vector / C hybrid / D corrected hybrid on the same frozen index, same queries, same budget.
   Report per task and per category: recall@k, precision@k, hit@k, MRR, authority selection, conflict discovery,
   citation correctness, missing-evidence detection, leakage (must be 0), invalid evidence (must be 0).
4. **Do not tune weights or thresholds** until these baselines are recorded.

### Phase 5 — acquisition (design already written, harness not built)

Mode A control vs Mode B model-directed, read-only `search_knowledge`, 5 repetitions dev, held-out once after
freeze, attribution kept separate (`RETRIEVAL_GAP` / `NOT_REQUESTED` / `RETRIEVAL_MISS` / `REASONING_ERROR` /
`NO_ACQUISITION`).

### Phase 6 — end-to-end regression

Four PDFs + Peppol UBL + knowledge tasks, real components only, failure attributed to the earliest causal stage.

---

## 4. Readiness gate — how each verdict will be decided

| verdict | requires |
|---|---|
| `DOCUMENT_PIPELINE_READY` | table capability test executed (control PDF + options), row/column/scale/provenance metrics recorded, v1/v2/candidate compared on transcribed truth |
| `RAG_READY` | coverage matrix complete, every indexed item traceable, ≥ 5 types, A/B/C/D measured per category, leakage 0 |
| `MODEL_EVALUATION_READY` | both of the above **and** a frozen, reproducible configuration (index version, prompts, limits, model digests) |

Any criterion that cannot be measured is `NOT_EVALUABLE`, and `NOT_EVALUABLE` never counts as ready.

---

## 5. What is blocked, and by what

| blocker | impact |
|---|---|
| **No approval-threshold policy exists** | T1/T2/H1 remain `UNSUPPORTED_TASK`; RAG readiness is judged on the other nine tasks |
| **No table-geometry fixture** (scanned/ruled) | Docling table capability is `NOT_EVALUABLE` until the synthetic control PDF exists |
| **No callable Xdocs match entry point** | deterministic Xdocs stays `NOT_EVALUABLE`; the RAG-assisted variant is not implemented |
| **No Spanish document fixtures** | Spanish retrieval is measured on synthetic text only, not through Docling |
| **Ollama store is currently unstable** (models unregistered mid-pull, blobs intact) | no model benchmark can run until the 1.5 B pull completes and the store lists models again; this affects Phase 5/6 only, not Phases 2–4 |

---

## 6. Sequencing and effort

1. Phase 2 representation + control-PDF capability test (the highest-value repair: it decides whether tables
   are a Docling problem or a fixture problem).
2. Phase 3 catalogue coverage matrix (decides whether RAG readiness is even reachable with current sources).
3. Phase 4 retrieval verification + A/B/C/D.
4. Phase 5 acquisition harness (already designed).
5. Phase 6 regression + readiness verdicts.

Each phase: tests first, then change, then report; commit only tested work.
