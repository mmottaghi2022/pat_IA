# M12 — English/Spanish retrieval engineering, embedding representation, observability dashboard

Branch `m12-p0a-isolation`, starting commit `bb173b0`. Nothing activated, nothing pushed.
**Persian is out of scope for this stage** and appears in no dataset, query, metric or selector here.

---

## 1. Matched English/Spanish dataset (v5)

`tests/fixtures/rag/v5/` — synthetic, deterministic (`seed 20260501`, version `v5-matched-1`).

Each business fact exists **twice**, once in English and once in Spanish, sharing the identifier, supplier,
amount, currency, date, period and product. A *sibling* record with the same supplier but a different
identifier and amount is added as a distractor, so a retriever that ignores identifiers or amounts scores
visibly worse.

| | |
|---|---|
| Fact types | supplier invoice, purchase order, goods receipt, customer payment, stock movement |
| Languages | en, es (no other language) |
| Sizes | 24 facts → **102 nodes / 59 cases**; 120 facts → **486 nodes / 59 cases** |
| Distractors | one sibling per fact (same supplier and product, different `INV-*` and amount) |
| Knowledge pairs | approval procedure, cross-border VAT, Northwind payment terms — each in en/es |
| Query dimensions | en→en, es→es, en→es (cross), es→en (cross), exact identifier |

Ground truth is one document per semantic case and **two** documents for identifier cases (both language
versions carry the same identifier). No case depends on distinguishing near-identical records.

## 2. Configurations

| | representation | candidate source |
|---|---|---|
| A | original text | lexical (strict-then-OR rule) |
| B | original text | semantic, BGE-M3 |
| C | original text | hybrid = RRF(A, B) |
| D | **structured preamble + original text** | semantic, BGE-M3 |
| E | structured preamble + original text | hybrid = RRF(A, D) |

The preamble is **embedding-only**. Nothing returned to a user is generated text: citations, provenance, page
and revision still come from the original node. Missing fields are omitted, never invented.

## 3. Results

### 3.1 Same-language semantic (en→en, es→es)

| size | A | B | C | D | E |
|---|---|---|---|---|---|
| 102 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |
| 486 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |

No configuration differentiates itself: same-language semantic queries are saturated on this corpus.

### 3.2 Cross-language (en→es, es→en) — where it changes

| size | metric | A | B | C | D | E |
|---|---|---|---|---|---|---|
| 102 | hit@5 | 0.130 | **0.957** | 0.391 | 0.913 | 0.435 |
| 102 | MRR | 0.074 | **0.277** | 0.166 | 0.285 | 0.182 |
| 102 | cand@20 | 0.783 | 1.000 | 1.000 | 1.000 | 1.000 |
| 486 | hit@5 | 0.000 | **0.217** | 0.087 | 0.217 | 0.087 |
| 486 | MRR | 0.006 | 0.162 | 0.107 | 0.168 | 0.107 |
| 486 | cand@20 | 0.043 | 0.913 | 0.913 | **0.957** | 0.957 |

Two findings, both uncomfortable and both real:

1. **Cross-lingual ranking collapses as the corpus grows** (0.957 → 0.217) while **candidate recall stays high**
   (0.913–0.957). The right document is *in the candidate set*; the ranking does not put it in the top 5.
   Candidate generation and final ranking therefore fail differently, and the current stage may not fix the
   second (fusion calibration is postponed).
2. **Hybrid is worse than semantic for cross-lingual queries** (0.957 → 0.391 at 102 nodes; 0.217 → 0.087 at
   486). Equal-weight RRF lets same-language lexical hits outrank the cross-language correct answer. This is the
   strongest argument yet that fusion weights need calibration — and the reason that work must come *after*
   representation work, not before.

### 3.3 Exact identifiers

| size | metric | A | B | C | D | E |
|---|---|---|---|---|---|---|
| 102 | hit@5 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |
| 486 | nDCG@5 | 1.000 | 0.868 | 1.000 | **0.937** | 1.000 |
| 486 | recall@5 | 1.000 | 0.900 | 1.000 | **0.950** | 1.000 |

Identifiers remain lexically perfect, as they must. The preamble improves semantic identifier retrieval
(0.868 → 0.937 nDCG, 0.90 → 0.95 recall) without reaching lexical quality.

## 4. Structured preamble: verdict

**No material improvement.** It is neutral for same-language and cross-lingual semantic quality, marginally
better for identifier retrieval within the semantic arm (nDCG 0.868 → 0.937; candidate recall 0.913 → 0.957),
and marginally worse for cross-lingual hit@5 at the smaller size (0.913 vs 0.957). On this evidence the
preamble is **not adopted**; it stays an experiment. A corpus where documents differ by more than their
subject/amount would be needed to give the representation a fair test.

## 5. Latency and scaling

| nodes | embed + score (ms/query, in-process) |
|---|---|
| 102 | 16–17 |
| 486 | 78–107 |

Includes query embedding (~15 ms) and an O(N) cosine scan. No ANN index; not requested.

## 6. Dashboard — "Retrieval & Indexing"

**Location**: `public/main-platform.jsx`, nav entry `Retrieval & Indexing` (module id `retrieval`), rendered as
`<RetrievalIndexingModule />` alongside the existing modules — same React/Babel setup, same `apiGet` helper,
same design language. No new framework, no second app.

**Backend**: one read-only route `GET /api/observability/retrieval` in `server.js`, guarded by
`requireScope("admin")`. One payload rather than five requests, so panels cannot disagree with each other.

**Panels implemented**

| Panel | Content | Data source |
|---|---|---|
| Index | active version, candidate version, embedding model, vector count | `rag.index_version` |
| Population | nodes / embedded / missing / superseded, by `kind` | `rag.node` ⟕ `rag.embedding` |
| Worker | status (active/idle), active jobs, queue depth, expired leases | `platform.event_outbox` |
| Live activity | document, state, attempts, organisation, last update | `platform.event_outbox` |
| Retrieval performance | language + configuration filters, P50/P95 | **not instrumented** — displayed as `not measured` |
| Evaluation history | run, dataset, split, embedder, hit@5, MRR, P@5, R@5, passed | `rag.eval_run` |
| Reconciliation | last pass result | in-process reconciler state |

**Live updates**: `setInterval` at 5 s inside the module (no new service), "Updated Ns ago", and a **stale**
badge past 15 s; request failures render `failed` with the message rather than silently keeping old data.

**Explicit states**: every section carries `available | unavailable | not_measured | failed | stale`. A missing
`rag` schema is `unavailable`, never zero. The environment line states what the data is
(`no-rag-schema` on the live database today).

**Security**: 401 without a token; `requireScope("admin")` for the route; no query takes a tenant or organisation
from the request (scope comes from the session, as everywhere else); the endpoint issues only `SELECT`s.

**Verification actually performed**

```
GET /api/observability/retrieval            (no token)  -> 401 {"code":"UNAUTHENTICATED"}
POST /api/session {name:admin, pin:***}                  -> 200 + bearer token
GET /api/observability/retrieval            (bearer)     -> 200
  read_only true, rag_present false, environment "no-rag-schema"
  index/population/jobs/worker/evaluation = "unavailable", retrieval = "not_measured"
3 consecutive loads: outbox job count 0 -> 0  (read-only)
```

The live database has no `rag` schema, so the dashboard correctly shows *unavailable* rather than a fabricated
empty index — this is the empty-index state, not a bug.

## 7. Metrics available vs not instrumented

Available: index versions, embedding model/vectors, node/embedding/superseded counts, job states, queue depth,
expired leases, in-flight jobs, reconciliation, evaluation history.

**Not instrumented** (shown as `not measured`, not as zero): query count, lexical/semantic/hybrid latency
percentiles, candidate/result counts per request, embedding-provider failure counts, per-case returned ids in
the UI, worker heartbeat (status is derived from leases, and the UI says so), experiment comparison panel
(the v5 results are reported here, not yet wired into the API).

## 8. Retrieval weaknesses remaining

- Cross-lingual **ranking** collapse with distractors (candidate recall ~0.95, hit@5 0.217).
- Equal-weight RRF actively harms cross-lingual retrieval.
- Identifier retrieval by embedding is good but not lexical-grade (0.937 nDCG vs 1.000).
- Structured preamble gives no semantic gain; its benefit is confined to identifier candidate recall.
- Everything measured is synthetic and fixture-sized; no production traffic, no concurrency.

## 9. Tests

```
npm test                    670 tests, 576 pass, 0 fail  (84 skipped, 3 todo: pre-existing)
node --check server.js      OK
endpoint:                  401 unauth / 200 auth / read-only verified by before/after counts
```

`cargo test --workspace` was last run at 298 passed / 0 failed on this branch; no Rust file changed in this
stage (changes are JS, JSON fixtures, Python harness and documentation).

**Not done**: no automated browser rendering test (no local Babel/headless harness was used), so the UI is
syntax-registered and served but **not visually verified in this stage** — recorded as such rather than claimed.

## 10. Files changed

`server.js` (observability route), `public/main-platform.jsx` (`RetrievalIndexingModule`, nav entry),
`tests/fixtures/rag/v5/generate.py|corpus.json` (matched dataset), `scripts/ci-rag-matched.py` (experiment
harness), this document.

## 11. Classification

| Item | Status |
|---|---|
| Matched EN/ES corpus (102 / 486 nodes, 59 cases each) | **implemented and reproducible** |
| Cross-language measurement (4 dimensions) | **implemented and measured** |
| Original vs structured-preamble comparison (B vs D) | **implemented and measured** |
| Candidate recall vs ranking separation | **measured** (recall ~0.95, hit@5 0.217) |
| Read-only observability API with explicit states | **implemented and tested** (curl matrix) |
| Dashboard module + 5 panels + polling + stale badge | **implemented, not visually validated** |
| Latency percentiles, provider failures, experiment panel in UI | **not instrumented** (labelled) |
| Preamble adoption | **not adopted** — no material gain |
| Fusion calibration, Persian workstream | **not started (not authorised)** |

## 12. Commit and status

Branch **`m12-p0a-isolation`**, commit shown by `git log -1` (`M12: EN/ES matched evaluation...`).
**Nothing pushed. Nothing activated.** No baseline, held-out dataset, threshold, RLS policy, migration or
production configuration was changed; the dashboard is read-only and its load was verified not to mutate queue
state.
