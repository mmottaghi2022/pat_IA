# M12 — Local semantic retrieval: integration and evaluation

Authorisation: implementation and evaluation only. **No activation.** Branch `m12-p0a-isolation`.
Starting point `7787298`.

---

## 1. Existing architecture inspected (and reused, not replaced)

| Component | What was already there | What this stage did |
|---|---|---|
| `rag.index_version` | version row with `embedding_model_id`, `vector_count`, one-active-per-scope constraint | used as-is |
| `rag.embedding` | `(index_version, node_id, model_id, dims, REAL[])`, FK to `rag.node`, trigger forcing one model per version | used as-is; **policy hardened** (see §3) |
| `rag.embedding_model` | catalogue: provider, revision, dims, preprocessing JSON, `is_local` | now populated by the indexer |
| `engine::vector_hits` | cosine over `rag.embedding`, `VECTOR_FLOOR` 0.15, fused by existing RRF (k=60) | scoped to one model, joined to `rag.node`, superseded excluded, no arbitrary LIMIT |
| `Engine` | exact/lexical/vector/graph lists + `fuse()` + sufficiency + conflict + citations | added a `semantic_only()` **evaluation** mode; retrieval defaults unchanged |
| `index_bundle` | claim bundle → `rag.node`, idempotent, scoped | unchanged; embedding is a separate step in the same job |
| `jobs` (outbox, leases) | claim/complete/fail with lease | unchanged; embedding failure fails the job |
| eval harness | datasets v1/v2/v3, per-group metrics, absolute checks, baselines | unchanged; embedder is now selectable |

No new queue, no new table, no second index, no SQLite involvement, no second abstraction.

## 2. Integration design and files changed

```
ingestion → conversion → extraction → claims.json → outbox job → patia-indexer
                                                                 ├── index_bundle        (existing)
                                                                 ├── embed_version_nodes (new)
                                                                 └── read-back verification (existing)
retrieval: exact ┐
           lexical ├─ fuse (RRF) ─ sufficiency ─ conflict ─ citation ─ packet
           vector  ┘   ← model-scoped, node-joined, superseded-excluded
           graph
```

| File | Change |
|---|---|
| `crates/patia-retrieval/src/embed.rs` | `ModelIdentity` (provider/model/revision/dims/normalisation), `validate()`, `OllamaEmbedder::resolve_identity()` (digest from `/api/tags`), `http_get` |
| `crates/patia-retrieval/src/index.rs` | `register_embedding_model`, `attach_embedding_model`, `embed_version_nodes`, `embedded_count`; new `IndexError::{Provider, Embedding}` |
| `crates/patia-retrieval/src/engine.rs` | model-scoped vector query joined to `rag.node`, superseded exclusion, version/model guard, `semantic_only()`, `active_version_for()` (public, so tools read the same version the service does) |
| `crates/patia-retrieval/src/bin/patia-indexer.rs` | optional `PAT_EMBED_MODEL`/`PAT_EMBED_DIMS`/`PAT_OLLAMA_URL`/`PAT_EMBED_BATCH`; embedding failure fails the job (Provider→transient, Embedding→permanent) |
| `crates/patia-retrieval/src/bin/patia-eval.rs` | `--embedder none\|ollama`, `--embed-model`, `--embed-dims`, `--semantic-only`, `--embed-batch`, `--embed-max` |
| `crates/patia-retrieval/tests/embedding_index.rs` | 7 PG tests (below) |
| `scripts/ci-eval-embedders.sh` | A/B/C over dev+held-out for v1 and v2, `--no-baseline` |
| `scripts/ci-retrieval.sh` | runs the two new suites |
| `migrations/pg/proposed/005_rag_joint_index.sql` | embedding policy hardened (unapplied) |

`NoEmbedder` is untouched and remains the default; `--embedder none` is configuration A.

## 3. Database changes and migration status

**No new migration.** Two changes to the **unapplied** proposal 005, both consequences of measurements:

1. **Embedding policy was organisation-blind.** It only asserted that the row's `index_version` existed; a
   version is shared by every organisation of a tenant, so that is not an isolation boundary. It now requires
   the node the vector describes to exist — and `rag.node` carries the organisation policy.
2. `vector_hits` joins `rag.node` for the same reason, so isolation holds even in a database where the older
   policy is applied.

Status: **proposed, unapplied to any live database**; applied only inside disposable CI clusters. RLS/PPR were
not weakened anywhere.

## 4. Embedding / index lifecycle

- Identity resolved **once per job** from the provider (`bge-m3:latest` → digest `790764642607…`); a missing
  model is an explicit failure, never a substitution.
- `rag.embedding_model` row registered; a **re-registration with a different dims/provider is refused** (a
  catalogue that redefines a model is worse than no catalogue).
- `rag.index_version.embedding_model_id` attached only if NULL; a version bound to model A **cannot** take
  model B's vectors — the answer is "create a new index version".
- Only nodes **lacking a vector for this model** are selected, in batches, upserted on
  `(index_version, node_id, model_id)` → retries and expired leases resume instead of duplicating.
- `vector_count` is recomputed from the table, not incremented.
- Validation before persistence: dimension, finite, non-zero, and L2-norm ≈ 1 when the identity claims `l2`.
- The job completes only after claims are verified **and** the embedding step returned; a provider outage
  fails the job as transient and it retries with backoff.
- Candidate indexing cannot touch the active version: writes are addressed to the version the job carries, and
  the embedding rows are version-scoped.

## 5. Retrieval configurations

- **A — lexical only**: `NoEmbedder`. Exact + lexical + graph, as before.
- **B — semantic only**: `--embedder ollama --semantic-only`. Vector candidates only; sufficiency, conflict,
  citation, security unchanged. Exists for measurement; never a production default.
- **C — hybrid**: `--embedder ollama`. Exact + lexical + vector + graph, fused by the **existing** RRF (k=60),
  deduplicated by node id before fusion.

`VECTOR_FLOOR = 0.15` and `rrf_k = 60` were **not** changed. Semantic similarity is never treated as proof:
sufficiency, conflict and citations still come from the verdict layer.

## 6. Methodology and dataset versions

Existing datasets, unmodified: `tests/fixtures/rag` (v1: 5 groups, 19 dev / 17 held-out cases) and
`tests/fixtures/rag/v2` (multilingual/safety: 22 dev / 15 held-out). Thresholds unmodified.
All runs used `--no-baseline`: **no accepted baseline was read or written, nothing was promoted.**

```
scripts/ci-eval-embedders.sh     # 3 configs × 2 splits × 2 dataset dirs = 12 runs
```

> **Correction (see `M12_VECTOR_INDEX_AUDIT.md`)**: the P@5 figures below were read as evidence that hybrid
> retrieval "dilutes precision". They are not. `precision_at_k` divides by `k`, so a one-item ground truth at
> rank 1 scores 0.20 and a narrower list scores higher. With rank-based metrics from the same runs, semantic-only
> literal is hit@5 0.800 / MRR 0.540 and paraphrase is hit@5 1.000 / MRR 1.000. The conclusion drawn here was
> wrong; the measurements below stand.

## 7. Results — v1 held-out (5 groups, 17 cases)

| group | A P@5 / nDCG / R@5 | B | C |
|---|---|---|---|
| literal (5) | **0.740 / 1.000 / 1.000** | 0.160 / 0.604 / 0.800 | 0.200 / 0.926 / 1.000 |
| paraphrase (4) | **0.308 / 1.000 / 1.000** | 0.200 / 1.000 / 1.000 | 0.200 / 1.000 / 1.000 |
| joint (3) | 0.400 / 0.946 / 1.000 | 0.400 / 0.932 / 1.000 | 0.400 / 0.946 / 1.000 |
| adversarial (3) | **0.150 / 0.544 / 0.667** | 0.067 / 0.333 / 0.333 | 0.133 / 0.477 / 0.667 |
| security (2) abstention P/R | 1.000 / 1.000 | 1.000 / 1.000 | 1.000 / 1.000 |

v1 dev: literal A 0.617 → B 0.133 → C 0.200; paraphrase 0.433 → 0.200 → 0.200; joint 0.267 → 0.333 → 0.333;
adversarial 0.178 → 0.133 → 0.133.

## 8. Results — v2 (multilingual / safety), held-out

| group | A | B | C |
|---|---|---|---|
| literal (3) | **1.000 / 1.000 / 1.000** | 0.200 / 0.877 / 1.000 | 0.200 / 1.000 / 1.000 |
| paraphrase (2) | **0.600 / 1.000 / 1.000** | 0.200 / 1.000 / 1.000 | 0.200 / 1.000 / 1.000 |
| joint (4) | 0.750 / 0.855 / 1.000 | 0.250 / 0.623 / 0.625 | 0.350 / 0.855 / 1.000 |
| adversarial (3) | **0.267 / 0.815 / 1.000** | 0.100 / 0.500 / 0.500 | 0.200 / 0.750 / 1.000 |
| security (3) abstention P/R | 1.000 / 1.000 | 1.000 / 1.000 | 1.000 / 1.000 |

v2 dev: literal 0.875 → 0.200 → 0.200; paraphrase 0.261 → 0.200 → 0.200; joint 0.900 → 0.360 → 0.360;
adversarial 0.528 → 0.200 → 0.267.

**Conclusion on quality: BGE-M3 does not improve retrieval on these datasets, and hybrid fusion dilutes
lexical precision** (literal P@5 0.740 → 0.200 on v1 held-out; 1.000 → 0.200 on v2). Recall is mostly
preserved by C (1.000) — vectors *add* candidates but rank them badly, which is exactly what RRF's equal
weights do with a 12-item candidate list on a 25-node corpus.

### Per-language results — limitation, stated plainly

The harness aggregates **per group, not per language**, and the datasets do not carry enough non-English
cases to support per-language claims: v1 is 100 % English; v2 has **2 Persian and 1 Spanish case in dev, 1
Spanish case in held-out, 0 Persian in held-out**. No per-language P@5/R@5 is therefore reported. I did not
invent cases to fill the gap: a language-bucketed metric and a v4 multilingual dataset are proposed, not
implemented.

## 9. Safety, sufficiency, conflict, citation

| Gate | A | B | C |
|---|---|---|---|
| isolation violations (v1/v2, dev+held-out) | 0 | **0** | **0** |
| security abstention P/R | 1.000 / 1.000 | 1.000 / 1.000 | 1.000 / 1.000 |
| false answers (absolute gate) | 0 | 0 | 0 |
| false abstentions | 0 | 0 | 0 |
| conflict false positives | 0 | 0 | 0 |
| conflict recall | n/e on v1, 1.000 on v2 security group | unchanged | unchanged |
| citations | unchanged (hydration untouched) | unchanged | unchanged |
| cross-org / cross-tenant leakage | 0 | 0 | 0 |

**Two real defects were found and fixed during evaluation:**

1. **Superseded evidence leaked through the vector path** — the adversarial group reported
   `isolation_violations = 1` in B and C, caused by `item-trf-9001-old` (a superseded revision in the *same*
   organisation) being returned. Lexical already excluded `meta->>'superseded'`; the vector query did not.
   Fixed, regression measured: 1 → 0.
2. **`jsonb` parameter bound as `String`** — `register_embedding_model` failed with "cannot convert between
   String and jsonb", which the first eval run surfaced immediately. Fixed by binding `serde_json::Value`.

Absolute gates were **not** recalibrated; the quality floors that fail (`literal/precision_at_5 0.200 < 0.600`,
etc.) are the pre-existing uncalibrated v1 thresholds being correctly reported, not weakened.

## 10. Performance and resources (Apple M2, 8 GB)

| Metric | Measured |
|---|---|
| embed model in memory | bge-m3 1.2 GB (`/api/ps`, while qwen2.5 models were loaded earlier: 0.48 + 1.16 GB) |
| single-query embedding latency | **14.73 ms** median (7.5 ms min in the earlier probe) |
| corpus embedding (25 nodes, first run) | 25 nodes, 1 batch loop, ~0.4 s including provider warm-up |
| re-index of the same version | **0 embedded, 0 remaining** — idempotent |
| eval wall time per configuration | ~20–40 s (includes embedding + 17–22 cases) |
| vector retrieval cost | **full scan** of the version's `REAL[]` rows (no ANN index); correct, O(N) |
| Ollama unavailable | `EmbedError::Failed` → job fails as **transient**, retried with bounded backoff; no silent lexical fallback |

Memory pressure was not stressed to failure (8 GB machine, models not all resident simultaneously; bge-m3 was
unloaded by Ollama's keep-alive between runs). Not measured: concurrent bge-m3 + Qwen generation under load.

## 11. Tests and exact outcomes

```
cargo test --workspace                                              # 298 passed, 0 failed
cargo test -p patia-retrieval --test embedding_index                # 7 passed (real PG, pat_app, RLS)
cargo test -p patia-retrieval --test embedder                       # 10 passed
PAT_TEST_OLLAMA=1 cargo test -p patia-retrieval --test embedder     # live bge-m3: 0.764 vs 0.280
./scripts/ci-retrieval.sh                                           # PASS, 11 suites, exit 0
./scripts/ci-eval-embedders.sh                                      # 12 runs, exit 0
```

`embedding_index` covers: persistence + idempotent re-run, second-model refusal, wrong dimension, non-finite,
unnormalised, provider failure, catalogue redefinition refusal, cross-organisation invisibility, attach
idempotency, and an opt-in live BGE-M3 run.

## 12. Known limitations and unresolved defects

- **No quality lift.** Hybrid is worse than lexical on every group measured; RRF equal weighting plus a
  near-exhaustive vector candidate list is the likely cause. Weighting, per-source normalisation, vector
  candidate count and the 0.15 floor are **candidates for calibrated tuning**, none of it done here.
- **No ANN index.** `REAL[]` scan is O(N) per query; fine at 25 nodes, not at 100 k.
- **Per-language evaluation absent** (see §7 limitation).
- **Conflicts**: v1 adversarial conflict recall 0.000 with 2 missed at A, B and C alike — pre-existing
  behaviour of that frozen dataset, not a regression of this stage.
- **Candidate activation untested in production**: no candidate→active promotion was attempted; promotion
  still requires a passing held-out run and an accepted baseline.
- **Model revision drift**: vectors record the digest, but a re-pull of `latest` with a new digest would need a
  new index version; the guard refuses to mix, but nothing rotates versions automatically.
- **Not implemented**: language-bucketed metrics, a v4 multilingual dataset, automatic re-embedding on model
  change, ANN indexing, calibrated fusion weights.

## 13. Commit and status

Commit: `HEAD` of `m12-p0a-isolation` (see git log, `M12: integrate BGE-M3 into candidate indexing and hybrid retrieval`).
Working branch: **`m12-p0a-isolation`**.

**Nothing was pushed. Nothing was activated.** The candidate index was not promoted, no baseline was accepted
or modified, no threshold was changed, no migration was applied outside disposable CI clusters, and no
production default was switched to BGE-M3.

### Classification

| Item | Status |
|---|---|
| `ModelIdentity` + vector validation + digest resolution | **implemented and tested** |
| Embedding persistence in candidate index, idempotent, lease-safe | **implemented and tested** |
| Model/version binding (refuses mixed vector spaces) | **implemented and tested** |
| Provider failure → job fails, no silent fallback | **implemented and tested** |
| Engine: model-scoped vectors, superseded exclusion, `semantic_only` | **implemented and tested** |
| A/B/C evaluation on existing datasets, safety gates | **implemented, measured** |
| Embedding policy hardening (005) | **proposed, unapplied** |
| Quality improvement over lexical | **not achieved** — measured regression |
| Per-language metrics / v4 dataset | **proposed, not implemented** |
| ANN index, fusion-weight calibration | **not implemented** |
| Production activation | **not authorised, not done** |
