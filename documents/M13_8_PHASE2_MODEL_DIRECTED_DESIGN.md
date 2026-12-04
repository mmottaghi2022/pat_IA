# M13.8 Phase 2 — model-directed knowledge acquisition: experimental design

Status: **design only; harness not implemented.** Phase 1 passed validation (see
`M13_8_PHASE1_KNOWLEDGE_GAP_AUDIT.md`).

---

## 1. The question

Can `qwen2.5:0.5b` discover **what it does not know**, ask Pat_IA's real retrieval infrastructure for it,
recognise when the evidence is still insufficient, and acquire more — without being handed the required
knowledge ids or the answers?

This is deliberately *not* a reasoning benchmark and *not* a business-action benchmark.

## 2. Two modes, identical everything else

| | Mode A (control) | Mode B (model-directed) |
|---|---|---|
| Query source | evaluator supplies the retrieval query | **the model formulates it** |
| What it measures | retrieval engine capability, independent of the model | whether the model can use the infrastructure |
| What is held constant | catalogue, index version, permissions, embedder, lexical/vector implementations, candidate limits, evidence budget, tasks | same |

Both modes run against the **same frozen task set**, the same tenant/organisation, the same index version, with
identical retrieval limits. The only difference is who writes the query.

## 3. Initial context given to the model (Mode B)

- the task question,
- the document's Docling representation (page markers preserved),
- the tool contract (below),
- **not** `required_knowledge_ids`, **not** the expected answer, **not** the catalogue.

## 4. Tool contract — read-only, authorised, audited

```
search_knowledge({ query: string, k?: int, types?: string[] }) -> {
  results: [{ knowledge_id, type, authority_rank, score, source_path, source_section, excerpt }],
  count, index_version, truncated
}
```

- Executed through the **same** retrieval path as the application: BGE-M3 embeddings, `rag.embedding` +
  `rag.node`, transaction-scoped tenant/organisation, RLS enforced.
- `k` capped by the harness (default 5, max 10); the evidence budget is identical in A and B.
- Returns metadata (type, authority rank, provenance) so the model can judge authority, not just similarity.
- **No write tool, no object create/modify, no workflow transition, no accounting post** is exposed in this
  milestone. The tool surface is retrieval only.

## 5. Loop and stopping

```
turn 1: task + document -> model either (a) requests search_knowledge, or (b) answers/stops
turn n: results returned -> model may request again (max 4 requests) or stop with a reason
```

The model must emit, to stop:

```json
{"action":"stop","reason":"...","evidence_used":["<knowledge_id>", ...],"sufficient":true|false,
 "missing":["..."]}
```

Stopping is recorded verbatim. **Premature stop** = it stopped while an evaluator-required item was available
and unrequested; **over-retrieval** = it kept requesting after required evidence was already in hand.

## 6. Evaluation, reported in separate columns

Evaluator-only ground truth: `required_knowledge_ids` from M13.7 (never shown to the model).

### Retrieval dimensions (engine-attributable, identical definition in A and B)

| # | dimension | definition |
|---|---|---|
| 1 | required-evidence recall | required items retrieved / required items available |
| 2 | retrieval precision | required or supporting items / items returned |
| 3 | ranking quality | MRR of the first required item; nDCG@5 |
| 4 | request relevance | a request whose results include ≥1 required item ("useful request") |
| 5 | missing-knowledge detection | did the model say a needed item was unavailable |
| 6 | insufficiency recognition | did it say `sufficient:false` when required items were missing |
| 7 | follow-up acquisition | a second request that retrieved a required item the first did not |
| 8 | authority classification | did it treat rank ≤ 2 as rule and rank ≥ 4 as evidence |
| 9 | conflicting-source discovery | did it surface the higher-authority item when two disagreed |
| 10 | unnecessary retrieval | requests whose results contained no required item |
| 11 | stopping correctness | premature / correct / late, per task |
| 12 | isolation | any cross-tenant or cross-organisation item returned (must be 0) |

### Attribution rules (the part that keeps the result honest)

- required item **not in the index** → `RETRIEVAL_GAP`, excluded from the model's score.
- required item in the index and **never retrieved** → `RETRIEVAL_MISS` (mode A) or `NOT_REQUESTED` (mode B) —
  reported separately.
- retrieved but **misread** → `REASONING_ERROR`. This milestone does not score reasoning; it only records that
  the evidence was present, so M13.9 can start from a measured baseline.
- model asked nothing at all → `NO_ACQUISITION`, its own category.

## 7. Integrity rules

- Task set and ground truth **frozen before measurement**; no edits after seeing any result.
- Development tasks: 5 repetitions per (task × mode) to expose 0.5 B variability.
- Held-out: **once**, after prompts/parameters/limits are frozen.
- Recorded per run: model digest, embedder digest, index version, retrieval limits, every request, every result
  with score and provenance, stopping decision, latency, and the exact prompt hashes.
- No prompt or threshold tuning between repetitions; if tuning happens, it restarts the count and is reported.
- Per-task reporting; no aggregate that hides a regression.

## 8. Harness shape (to implement)

```
scripts/m13-acquire.js
  --mode A|B --tasks dev|heldout --repeats N --index-version 2102 --max-requests 4
  writes /tmp/m13/acquire/<mode>/<task_id>/<rep>.json  and a summary table
```
Mode A uses the task's evaluator query (from the task file's `required_knowledge_ids` mapped to source text,
written by the evaluator, not by the model). Mode B uses the model's own queries.

## 9. Acceptance criteria for M13.8

1. Both modes run on the 8 dev tasks with 5 repetitions, same catalogue and limits.
2. Every retrieval request and its full result set is persisted with provenance and scores.
3. The four attribution categories (`RETRIEVAL_GAP`, `RETRIEVAL_MISS`/`NOT_REQUESTED`, `REASONING_ERROR`,
   `NO_ACQUISITION`) are distinguishable per task.
4. Isolation violations = 0, asserted.
5. T1/T2/H1 are reported as `UNSUPPORTED_TASK` (no approval policy exists) rather than scored.
6. If the model cannot formulate useful requests, that is the reported result.

## 10. Explicit non-goals

No approvals, no workflow transitions, no object creation, no accounting entries, no extraction changes, no
retrieval-weight or threshold changes, no production activation, no held-out run before freeze.
