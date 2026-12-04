# M12 — Vector index audit, representative corpus, retrieval diagnostics

Investigation only. Nothing activated, nothing pushed, no threshold or baseline changed.
Branch `m12-p0a-isolation`, starting commit `d1102b9`.

---

## 0. Correction of the previous stage's conclusion

`documents/M12_BGE_M3_INTEGRATION.md` concluded that "hybrid dilutes lexical precision". **That was wrong.**
It was an artefact of `precision_at_k`, which divides hits by `k=5`:

| literal case (semantic-only) | expected rank | that case's P@5 |
|---|---|---|
| lit-ho-1 | 2 | 0.20 |
| lit-ho-2 | 5 | 0.20 |
| lit-ho-3 | 1 | 0.20 |
| lit-ho-4 | outside 5 | 0 |
| lit-ho-5 | 1 | 0.20 |

Four of five cases have the right evidence in the top 5, and the group reports **0.160** — because a
single-relevant-item case scores 1/5, and a configuration that returns *fewer* items scores higher. The same
run, with rank-based metrics: semantic-only literal **hit@5 0.800, MRR 0.540**; paraphrase **hit@5 1.000,
MRR 1.000**. `hit@5` and `MRR` are now reported alongside P@5 so a list-length property cannot masquerade as a
ranking regression. Thresholds were **not** changed; P@5 is still reported.

---

## 1. Actual vector index inventory

**There is no production vector index.** The `rag` schema exists only as proposed migration 005 and has never
been applied to a live database; a probe of the live PostgreSQL at `127.0.0.1:5432` fails before reaching any
schema (`role "pat" does not exist` — the harness role does not exist there, let alone `rag.embedding`).

Everything below is measured in **disposable clusters**.

| Fixture index (v1 dataset, one disposable cluster) | Value |
|---|---|
| nodes | 30 |
| nodes visible to organisation A (org A + tenant-shared) | 25 |
| nodes embedded (bge-m3, 1024-d) | **25** |
| nodes without embeddings | 5 (org B; correctly invisible) |
| superseded nodes | 4 |
| active versions / candidate versions | 1 / 0 |
| organisations | 2 (A, B) |
| documents / db records / knowledge / regulatory | 5 / 17 / 3 / 5 |
| failed or incomplete indexing jobs | 0 |

Synthetic corpus (v4, this stage): 4 833 nodes, 372 superseded, 4 713 org A / 120 org B, languages en 1 692 /
fa 1 571 / es 1 570.

## 2. Embedding coverage

| Evidence type | Has embeddings? |
|---|---|
| Documents / document pages (`kind='document'`, `chunk`) | yes (page-level nodes) |
| Extraction claims (`document:<id>:claim:…`) | yes — claim nodes carry `text` and are embedded |
| Accounting records (journal entries, payments) | yes, as object nodes |
| Suppliers / customers (parties) | yes |
| Inventory (GRNs, movements, items) | yes |
| Procedures, regulatory, policies | yes |
| Signed/approved outcomes | yes as `decision` nodes |
| **Shared tenant-wide reference material** | yes (`organisation_id IS NULL`) |

Coverage is of *node text*, and node text is what the claim/bundle pipeline wrote — see §9 for why that matters.

## 3. Index lifecycle audit (code-level)

- accepted document → claims artifact → outbox job → worker → `index_bundle` (nodes) → `embed_version_nodes`.
- Embedding is opt-in (`PAT_EMBED_MODEL`); unset = lexical-only, which is a configuration, not a failure.
- Only nodes **without a vector for that model** are selected; inserts upsert on `(index_version,node_id,model_id)` → reprocessing cannot duplicate.
- A version bound to model A **refuses** model B (`create a new index version`), and the DB trigger enforces the same rule.
- Failed embedding fails the job (provider → transient, invalid vectors → permanent); the job cannot be marked delivered with half its vectors.
- Candidate versions cannot touch the active version: writes are addressed to the job's version; only one active version per scope exists (`uq_rag_one_active_per_scope`).

## 4. Root cause of the raw-cosine vs engine discrepancy

**Not a retrieval bug. Two measurement errors, one of them mine.**

1. **Metric definition**: `precision_at_k` divides by `k`, not by relevant items or returned items. A one-item ground truth at rank 1 scores 0.20. Aggregate P@5 therefore measures *list length as much as ranking*, and a broad hybrid list is penalised against a narrow lexical one. Fixed by reporting `hit@5` and `MRR` (rank-based) next to P@5.
2. **My own comparison**: I compared per-case *ranks* from a probe against a *P@5 average*, which are different quantities. The per-case ranks were right; the aggregate was right; the conclusion drawn from putting them side by side was wrong.

Verified with ids enabled (`--show-ids`): the engine's semantic-only order matches the independent cosine probe
(lit-ho-1 expected at rank 2, paraphrase 4/4 at rank 1).

## 5. Representative synthetic corpus (v4)

`tests/fixtures/rag/v4/` — **synthetic**, labelled as such in every file.

| File | Purpose |
|---|---|
| `generate.py` | deterministic generator, seed `20260401`, version `v4-scale-1` |
| `corpus.json` | 4 833 nodes: supplier invoices, stock receipts, journal entries, customer payments, contracts, procedures, VAT regulation, approval rules, supplier-specific practice, validated decisions |
| `cases.json` | 20 labelled cases: identifiers, paraphrases, cross-lingual, joint evidence, superseded guard, abstention (en/fa/es) |

Distractors are deliberate: 372 superseded revisions, ~1/3 of invoices duplicated with a different number and
period, four suppliers with similar names, three currencies, five accounting periods, 120 other-organisation
documents.

Nested scaling: size `k` = first `k` nodes, so every corpus is a subset of the next and vectors are computed once.

## 6. Results — valid cases only, by size

Ground truth was classified first. A case whose expectation is one specific document among ~1 400 semantically
identical near-duplicates is **unusable** and is excluded (counted in §7), the same rule the v2 audit applied.

Valid cases = identifier + joint.

| corpus size | A lexical hit@5 / MRR | B semantic | C hybrid |
|---|---|---|---|
| 100 | 0.600 / 0.600 | 0.400 / 0.400 | 0.600 / 0.500 |
| 500 | 0.667 / 0.667 | 0.500 / 0.500 | 0.667 / 0.667 |
| 1 000 | 0.714 / 0.714 | 0.571 / 0.500 | 0.714 / 0.714 |
| 4 800 | 0.714 / 0.714 | 0.857 / 0.786 | **1.000 / 1.000** |

Semantic retrieval improves with corpus size and, at 4 800 nodes, **hybrid beats lexical on every valid case** —
the opposite of the previous stage's conclusion. Latency (mean, includes query embedding): A 10–15 ms,
B 75 → 359 ms (O(N) scan), C ≈ A+B.

## 7. Per-language, separated (the question that mattered)

Identifier queries, where the query string is **identical** across languages (`INV-1007`) and only the document
language varies:

| language | A | B | C |
|---|---|---|---|
| en | 1.000 | 1.000 | 1.000 |
| es | 1.000 | 1.000 | 1.000 |
| **fa** | **1.000** | **0.000** (candidate@20 = 0.000) | **1.000** |

Persian does not "ruin" the test — it exposes a **real, language-specific weakness**, isolated by holding the
query constant:

```
query "INV-1006" -> English document  cosine 0.567  rank 1 / 4341
query "INV-1007" -> Persian document  cosine 0.446  rank 1237 / 4341
query "INV-1008" -> Spanish document  cosine 0.528  rank 1 / 4341
```

**A Latin identifier embedded in Persian text is not retrievable by that identifier.** The Persian-language
model alignment itself works — a Persian paraphrase scores 0.772 against the best Persian document versus 0.564
against the best English one — so this is specifically about Latin tokens inside Persian text (mixed script), not
about Persian semantics.

Consequence for the design: **hybrid retrieval is what makes Persian identifiers work** (C = 1.000 where B =
0.000). Lexical is not a legacy path to be replaced; it is the guard for exactly this case.

## 8. Invalid ground truth, counted not hidden

| type | cases | why unusable |
|---|---|---|
| semantic | 17 | target is 1 of ~1 400 near-identical templated invoices |
| cross_lingual | 8 | same |
| superseded_guard | 4 | same, and the query is a strict-AND lexical miss for A |

English "semantic" scored 0.556 while Persian scored 0.000 for the same reason: the English cases targeted the
*last* document in the prefix (fewer near-duplicates around it). That is a property of my case selection, not of
the language. Building matched-triplet cases (same document index, same type, three languages) is **proposed, not
implemented**.

## 9. Embedding representation findings

The node text is a single templated sentence. For 1 400 invoices that share supplier, product, warehouse and
structure, the *distinguishing* facts are the number, amount and period — precisely what a sentence embedding
compresses away. Two concrete consequences, measured:

1. **Near-duplicates are indistinguishable** by cosine (cosine between sibling invoices ≈ 0.99); no fusion weight fixes that.
2. **Mixed-script identifiers fail** (§7) — the identifier is a large part of what makes a document findable in practice.

Recommended (proposed, not implemented): embed a representation that separates identity from prose — e.g. a
structured preamble (`supplier`, `number`, `period`, `amount`, `currency`, `warehouse`) plus the page text, with
page/claim provenance unchanged. Any such change must be versioned and separately evaluated.

## 10. Security and isolation

- 0 forbidden-organisation ids returned in **all** configurations and sizes (after fixing the harness).
- **A false positive must be recorded**: the first scaling run reported `1` leak at 4 800 nodes. It was my
  harness: it connects as the cluster superuser, so RLS does not apply, and the lexical path had no
  `organisation_id` filter. Fixed in the harness; the product's RLS was never weakened.
- Superseded evidence is excluded in both paths (lexical predicate and the vector join), verified by the
  adversarial group's `isolation_violations = 0` in the v1 runs.
- Abstention cases (en/fa) returned no evidence in all configurations.

## 11. Performance and scaling (Apple M2, 8 GB)

| corpus | A latency | B latency (embed + O(N) cosine) | indexing |
|---|---|---|---|
| 100 | 10.0 ms | 75 ms | 100 nodes embedded in one pass |
| 500 | 10.6 ms | 69 ms | batch 32 |
| 1 000 | 10.8 ms | 126 ms | batch 32 |
| 4 800 | 14.1 ms | **359 ms** | 4 800 nodes, batched |

Vector search is O(N) over `REAL[]`; at 4 800 nodes it is 359 ms per query, dominated by 1 024-dim cosine in
process. No ANN index was added (not authorised). Memory: bge-m3 1.2 GB resident; the Python harness holds all
vectors in RAM (~4 800 × 1 024 × 8 B ≈ 39 MB).

## 12. Files inspected and changed

Inspected: `engine.rs` (vector_hits, lexical_hits, active_version, fuse), `rank.rs` (RRF ordering, ties),
`eval/metrics.rs` (P@5, recall, nDCG, isolation counter), `eval/runner.rs`, `index.rs`, `jobs.rs`,
`migrations/pg/proposed/005_rag_joint_index.sql`, `tests/fixtures/rag/seed.sql`.

Changed: `eval/metrics.rs` (+`hit_rate_at_5`), `eval/runner.rs` (+`returned_ids` diagnostics),
`bin/patia-eval.rs` (`--show-ids`, prints hit@5 and MRR), plus new `tests/fixtures/rag/v4/*` and
`scripts/ci-rag-scale.py`. **No retrieval parameter, threshold, dataset or rule was modified.**

## 13. Known limitations

- Persian/mixed-script identifier weakness is **diagnosed, not solved**.
- Near-duplicate ground truth invalidates most semantic/cross-lingual cases; matched triplets are needed.
- The scaling harness's lexical path is **strict-AND only** (no OR fallback), so A is a lower bound versus the production engine.
- The harness connects as superuser: isolation is enforced by explicit filters there, and by RLS in the product.
- No concurrency measurement (parallel queries or parallel embedding).
- 4 833 nodes, not 5 000; no 10 k+ measurement.
- Cross-lingual retrieval could not be assessed (invalid truth), despite being the main reason to want a multilingual embedder.

## 14. Proposed next stage (not authorised, not started)

1. Matched-triplet case generation (same document, three languages, discriminative truth) — this is the only way to answer the cross-lingual question.
2. Representation v2: structured preamble + page text, versioned and separately evaluated.
3. Calibration of fusion weights / candidate counts on dev, then held-out — only after 1 and 2.
4. ANN decision, justified by measured latency beyond ~10 000 nodes.

## 15. Commit and status

Branch **`m12-p0a-isolation`**, commit recorded below (`M12: vector index audit...`).
**Nothing pushed. Nothing activated.** No baseline accepted or modified, no threshold changed, no migration
applied outside disposable clusters.

### Classification

| Item | Status |
|---|---|
| Vector index inventory (live = none; fixture = 25 vectors) | **implemented and measured** |
| Discrepancy root cause (P@5 denominator) | **resolved with evidence** |
| `hit@5` / `MRR` reporting, `--show-ids` diagnostics | **implemented and tested** |
| Synthetic v4 corpus (4 833 nodes, 3 languages, distractors) | **implemented and reproducible** |
| Scaling measurement 100 → 4 800, A/B/C | **implemented and measured** |
| Persian mixed-script identifier failure | **diagnosed, not fixed** |
| Matched-triplet cases, representation v2, fusion calibration, ANN | **proposed, not implemented** |
| Production readiness | **not claimed** |
