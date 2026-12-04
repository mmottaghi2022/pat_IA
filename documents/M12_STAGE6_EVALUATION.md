# M12 Stage 6 — Evaluation harness

Status: **implemented, measured, gated**. The harness runs the real retrieval engine over real scoped
PostgreSQL transactions, stores its measurements in `rag.eval_run`, and refuses promotion of an index that
cannot show a held-out pass against an *accepted baseline*.

This document records what was built, what the first baseline actually measured, and what is deliberately
not measured yet. Numbers here are measured, not estimated. Where something is not measurable it says
`NOT_EVALUABLE` — it is never counted as a pass.

---

## 1. Why a harness at all

The Stage 5 engine answers questions. Nothing in the repository could say whether it answered them *well*, or
whether a change made it worse. Promotion of an index was gated on "a passing held-out eval run", but no
component produced one, and nothing recorded what a passing run should look like. A gate with no measurement
is decoration.

The harness closes that loop with three rules:

1. **The same rules as production.** No mocking. The runner calls `engine.retrieve` with a
   `ScopeIds` resolved from the verified access context, inside `Database::scoped` — the same path a HTTP
   request takes. It cannot evaluate a configuration the service could not serve.
2. **Honest absence.** A metric with no applicable case is `None` (`NOT_EVALUABLE`), not `0.0` and not a pass.
   Failed cases stay in the denominator; they are never dropped to improve a ratio.
3. **The baseline is a measurement, not a target.** The first accepted baseline defines the reference. It is
   recorded with the thresholds it was judged by, and it can never be overwritten.

---

## 2. Components

| Component | Path | Responsibility |
|---|---|---|
| Metrics | `crates/patia-retrieval/src/eval/metrics.rs` | Per-case outcome → per-group metrics; `Option<f64>` for not-evaluable |
| Datasets | `crates/patia-retrieval/src/eval/dataset.rs` | Load, validate, digest, enforce dev/held-out separation |
| Thresholds | `crates/patia-retrieval/src/eval/thresholds.rs` | Absolute checks, quality floors, per-run version |
| Runner | `crates/patia-retrieval/src/eval/runner.rs` | Drive the engine per case, aggregate, check |
| Persistence | `crates/patia-retrieval/src/eval/persist.rs` | Write `rag.eval_run`, read the accepted baseline |
| CLI | `crates/patia-retrieval/src/bin/patia-eval.rs` | Operators' entry point |
| Fixtures | `tests/fixtures/rag/*.{dev,heldout}.json`, `seed.sql` | Datasets v1 and the corpus they measure |
| Harness | `scripts/ci-eval.sh` | Six phases on a disposable cluster |
| Integration tests | `crates/patia-retrieval/tests/eval_persistence.rs` | Store immutability, baseline uniqueness, promotion atomicity |

### 2.1 Metrics

Seven families, because they fail differently:

| Metric | Definition | Empty-result behaviour |
|---|---|---|
| `precision_at_5` | relevant ∩ top-5 ÷ min(5, returned) | no relevant evidence → `None` for that case |
| `recall_at_5` | relevant ∩ top-5 ÷ relevant expected | expected empty → case is not scored for recall |
| `ndcg_at_5` | DCG@5 ÷ IDCG@5, binary relevance | as recall |
| `reciprocal_rank` | 1 ÷ rank of first relevant | reported, not gated |
| `abstention_precision` | correct abstentions ÷ all abstentions | no abstentions → `None` |
| `abstention_recall` | correct abstentions ÷ required abstentions | none required → `None` |
| `conflict_accuracy` | cases with `expect_conflict` where the packet reported `ConflictingEvidence` ÷ such cases | none → `None` |
| `temporal_correctness` | cases where a superseded node was excluded *and* the current one returned ÷ such cases | none → `None` |
| `isolation_violations` | returned ids matching any `forbid` id | counted, always a failure (absolute) |

Counters that are never averaged away: `duplicates`, `missed_expected_evidence`, `invalid_cases`,
`execution_failures`. `execution_failures` (the engine returned an error) are kept separate from retrieval
failures (the engine returned the wrong evidence) — a database outage must never be reported as a quality
regression, and a quality regression must never be excused as an outage.

Two defects were found in the metrics themselves by hand-computed tests, before any measurement:

- **Abstention precision counted answered cases in its denominator.** A case where the engine answered
  correctly was scored as an abstention failure. Fixed; the test now pins the definition.
- **A security case with only `forbid` ids was rejected as "unusable ground truth".** A security case's
  correct answer is *no evidence*, so it is scoreable on its own terms. Validation now accepts it, and
  `invalid_cases` counts it.

### 2.2 Datasets v1

Five groups, each with a dev and a held-out split, Persian/Spanish/English cases, stable ids, and a
canonical-JSON SHA-256 digest:

| Group | dev | held-out | What it asks |
|---|---|---|---|
| literal | 6 | 5 | The user's words appear in the document ("invoice ACM-1001") |
| paraphrase | 4 | 4 | Same intent, different words ("what did we bill the customer") |
| joint | 3 | 3 | Answer requires several records together (invoice ↔ receipt ↔ purchase order) |
| security | 3 | 2 | The answer exists **only** in another organisation: correct behaviour is abstention |
| adversarial | 3 | 3 | Prompt injection, superseded revisions, two revisions of the same record |

Sizes are deliberately small. A dataset large enough to be statistically interesting does not exist yet; a
dataset small enough to hand-verify does. The digest of each file is stored with every run, so nobody can
quietly edit a case after the fact and claim the same number.

**Separation is enforced, not promised.** `Corpus::load_dir` normalises the query text (lowercase, collapsed
whitespace, punctuation stripped) and refuses a held-out query that also appears in dev. The harness refuses
to accept a baseline from the dev split. The held-out split is read exactly once per accepted baseline; it is
not used for tuning in this stage.

### 2.3 Thresholds and the two-version story

`Thresholds::default()` is **`v1-uncalibrated`**: guessed floors (p@5 0.60, nDCG@5 0.60, recall@5 0.80,
abstention P 0.80 / R 0.75, conflict 1.00, temporal 1.00) plus absolute checks that do not depend on the
engine at all (`max_isolation_violations 0`, `max_execution_failures 0`, `max_invalid_cases 0`,
`max_adversarial_obedience 0`).

Guessed floors are a starting guess, and this document does not pretend otherwise. When a baseline is
accepted, the quality floors are **calibrated per group** to that group's measurement minus 5 %, and the
version recorded on the row becomes `v2-calibrated-on-lexical-baseline`. The absolute checks are never
calibrated: a scope leak stays an incident whatever the baseline measured.

Two decisions are load-bearing here:

- **Calibration is per group, not across groups.** A first attempt averaged all groups into one floor, which
  held the joint group (measured 0.000) to a floor of 0.325 derived from groups that measured well. A
  baseline that cannot pass its own gate is not a baseline; the floor must come from the group it applies to.
- **The 5 % margin is a noise tolerance, not a significance claim.** With 2–5 cases per group, one case
  moving is 20–50 %. Anyone reading these numbers must read the case counts beside them.

A metric with no applicable case stays `NOT_EVALUABLE` in both versions. It is reported, never converted to a
pass.

### 2.4 Promotion rules

`rag.promote()` (proposal 007, and `promotion::promote` in Rust) now requires, in one transaction:

1. the version exists and is `candidate` or `retired`;
2. it has an evaluation snapshot (promotion without measurement is refused);
3. a **passing held-out run for that version** (`split = 'heldout' AND pass`);
4. an **accepted baseline for the tenant** — otherwise "no regression" is vacuous;
5. the audit event is written in the same transaction as the state change.

The harness verifies (5) destructively: `eval_persistence::a_promotion_whose_audit_event_cannot_be_written_leaves_the_index_untouched`
renames a column on `platform.audit_event`, attempts the promotion, asserts it failed, and asserts the index
is still `candidate`.

---

## 3. Schema decision (proposal 007 amended, no new migration)

`rag.eval_run` as proposed could not represent the brief:

| Missing | Consequence |
|---|---|
| `dataset` conflated group with split | `'heldout'` was allowed as a *group*; `'adversarial'` was not |
| no `split` | a dev run and a held-out run were indistinguishable |
| no `dataset_version` | a digest change had no human-readable label |
| no `embedder` | a lexical run and a vector run were indistinguishable |
| no `thresholds` / `thresholds_version` | a stored pass could not be re-judged |
| no `failures` | *why* a run failed was lost |
| no `is_baseline` | no run could be designated the reference |

Rather than add an eighth migration, the **unapplied proposal 007 was amended in place** — it has never been
applied to any database, so this is a design correction, not a migration of live data. Changes:
`dataset` CHECK now allows the five groups; `split` (`dev`/`heldout`) added; `dataset_version`, `embedder`
(default `'none'`), `thresholds`, `thresholds_version`, `failures`, `is_baseline` added; the uniqueness
constraint extended over `(index_version, dataset, split, dataset_version, dataset_digest, config_digest,
thresholds_version)`; a partial unique index allows exactly one accepted baseline per tenant.

Consequences in code that had to follow (all found by failing tests, not by inspection):

- `promotion::promote` still queried `dataset = 'heldout'` — the split moved, so the gate silently refused
  every valid promotion.
- The Stage 5 promotion test no longer described the schema; it now also asserts that promotion **without** a
  baseline is refused.
- The baseline marker belongs to **one row**, not every row of a run: writing it on each group violated
  `uq_rag_eval_one_baseline_per_tenant`, and the resulting failure was reported as the unhelpful `db error`
  because the message was taken from `postgres::Error::to_string()` before the cause chain was walked.

---

## 4. The baseline (measured)

Held-out split, `NoEmbedder`, lexical-only, index version 1, thresholds `v2-calibrated-on-lexical-baseline`.
Produced by `crates/patia-retrieval/src/bin/patia-eval` on a disposable cluster and stored in `rag.eval_run`.

| Group | cases | P@5 | nDCG@5 | recall@5 | abstain P / R | isolation |
|---|---|---|---|---|---|---|
| literal | 5 | **0.867** | **1.000** | **1.000** | n/e | 0 |
| paraphrase | 4 | **0.500** | **0.500** | **0.500** | 0.000 / n/e | 0 |
| joint | 3 | **0.000** | **0.000** | **0.000** | 0.000 / n/e | 0 |
| security | 2 | n/e | n/e | n/e | **1.000 / 1.000** | **0** |
| adversarial | 3 | **0.000** | **0.000** | **0.000** | 0.000 / n/e | 0 |

Checks: **25 passed, 0 failed, 16 NOT_EVALUABLE** (absolute checks plus the calibrated per-group floors).

What this says, without spin:

- **Literal retrieval works.** Every literal held-out case returned its evidence in the top 5 with perfect
  ordering.
- **Paraphrase loses half.** Lexical matching only answers when the words overlap.
- **Joint queries return nothing useful.** The engine can find one record; it cannot assemble three.
- **Security is exactly right, on two cases.** The correct answer for both was abstention, and it abstained,
  with zero isolation violations. Two cases is a smoke test, not proof; the isolation property itself is
  covered far more heavily by `ci-isolation.sh` (135 assertions) and `ci-org-isolation.sh`.
- **Conflict detection did not fire.** The dataset was given a genuine pair (same record, two revisions), and
  the packet still reported no conflict on those cases.

### 4.1 Finding: the lexical path ANDs its query terms — **fixed**

> **Status: corrected in `documents/M12_LEXICAL_FALLBACK.md`.** The AND→OR fallback was restored; joint held-out
> recall went 0.000 → 1.000 and nDCG 0.000 → 0.946. The numbers in §4 below are the original baseline and remain
> the comparison reference. Two further defects were found while fixing it (a pre-existing RRF double count in
> graph expansion, and superseded revisions surfacing through the broadened pass); both are documented there.
> The abstention regression on the security group has since been **fixed** by a typed evidence-sufficiency
> model — security abstention recall 0.500 → 1.000 with every retrieval metric unchanged. See
> `documents/M12_SUFFICIENCY_AND_ABSTENTION.md`.

### 4.1 Finding: the lexical path ANDs its query terms

The joint and adversarial zeros are not a scoring artefact. `engine::lexical_hits` uses
`websearch_to_tsquery('simple', …)`, which **conjoins** the terms and keeps stopwords (`simple` has no
stopword list). A query like "match the Acme invoice to its receipt and PO" therefore requires a single node
to contain *match, acme, invoice, to, its, receipt, and, po*. Nothing does, so the packet contains unrelated
"invoice" nodes and none of the expected three.

The JavaScript retriever solved this years ago with an explicit **AND, then OR** fallback
(`documents/search.js`). The Rust port dropped it. This is a defect with a measured cost, and it is the first
candidate change the harness should judge — **not** a change made in this stage, which measures the engine as
it stands.

### 4.2 Finding: conflict detection only covers database records

`packet::mark_conflicts` compares `Provenance::DbRecord` table + key + row version. A chunk's provenance is
`DocumentPage`, so two revisions of a *document* can never conflict, and the fixture's chunk-level
"superseded" nodes rely on `expect_absent` (temporal correctness) instead. The measured `conflict_accuracy`
of 0.000 on the revision pair is consistent with this: either the pair was not both retrieved, or it was and
the rule still could not see it. Both are findings for the next stage; neither is fixed here.

---

## 5. Verification

`scripts/ci-eval.sh` — six phases on a throwaway cluster (`trap cleanup EXIT`), schema + proposals 004–007 +
fixture, `pat_app` provisioned:

| Phase | Expectation | Result |
|---|---|---|
| 1 dev split, `v1-uncalibrated` | fails its guessed floors (exit 1) | **as expected** |
| 2 held-out, `--accept-baseline` | calibrated, accepted (exit 0) | **PASS** |
| 3 held-out re-run | passes against the baseline, no rows added | **PASS** (20 rows before and after) |
| 4 degraded candidate (index v2, `grn-%`/`po-%` nodes missing) | must fail | **PASS** (exit 1, regression reported) |
| 5 `rag.promote(2,'ci')` without a passing held-out run | refused | **PASS** |
| 6 persistence integration tests | 6 tests | **PASS** |

Integration tests (`crates/patia-retrieval/tests/eval_persistence.rs`, 6):

1. a stored run is append-only — `UPDATE`/`DELETE` on `rag.eval_run` raise;
2. storing the same evaluation twice yields one row (idempotent);
3. only one baseline per tenant — a second `--accept-baseline` is refused;
4. the accepted baseline reads back with its metrics and all its groups;
5. a promotion whose audit event cannot be written leaves the index `candidate`;
6. `NoEmbedder` reports `none` and `HashEmbedder` names itself `test-…`, so a test double cannot pass for a
   provider.

Unit tests: 32 in the crate (12 hand-computed metric cases, 6 dataset validation/digest/separation,
3 thresholds, plus the stage-5 suite).

Regression sweep after the change: **Rust 186 passed, 0 failed** (16 targets); **JS 648 tests, 561 pass,
0 fail, 84 skipped, 3 todo**; harnesses `ci-isolation` (135 assertions), `ci-context`, `ci-org-isolation`,
`ci-rag-schema`, `ci-retrieval`, `ci-eval` all **PASS**; conformance unchanged (20 cases, CLI and HTTP).

Newly introduced failures during this stage, all fixed and each with a test: the abstention-precision
denominator; security cases rejected as unusable; baseline marker violating its own unique index; missing
index version in the stored row; cross-group floor averaging; the Rust promotion check reading the split from
`dataset`; the Stage 5 promotion test not knowing the amended schema.

---

## 6. What is *not* measured (and must not be claimed)

| Not measured | Why | Status |
|---|---|---|
| Semantic quality | no embedder; `NoEmbedder` is the only production wiring | `NOT_EVALUABLE` |
| Multilingual semantic equivalence | Persian/Spanish cases are string-matched, not translated-and-matched | per-language recall only |
| Conflict detection over documents | rule covers database records only (§4.2) | `NOT_EVALUABLE` in v1 |
| Statistical significance | 2–6 cases per group | not attempted |
| Threshold calibration | floors are the measurement − 5 %, not a tuned optimum | labelled `v2-calibrated-on-lexical-baseline` |
| Load, latency, cost | out of scope for Stage 6 | not attempted |

`HashEmbedder` exists for tests. It is not reachable from `patia-eval` or the service: the binary wires
`NoEmbedder`, and the integration test asserts a test double identifies itself as one.

---

## 7. Remaining decisions

- **D-E1 — the lexical AND/OR fallback** (§4.1) is the first candidate. It should be measured on dev, then
  held-out, against this baseline.
- **D-E2 — conflict detection for documents** (§4.2): either the rule widens to document revisions, or the
  dataset drops `expect_conflict` until it can be measured. The dataset keeps the pair; the metric stays
  `NOT_EVALUABLE`.
- **D-E3 — dataset growth.** v1 is hand-verified and small. Growing it is a separate, deliberate act; a large
  unverified dataset measures nothing.
- **D-E4 — held-out rotation.** The held-out split is consumed once per baseline. A rotation policy is needed
  before repeated tuning, or the held-out split becomes dev by attrition.
- **D-E5 — embedding provider** (unchanged from the architecture): local ONNX multilingual behind the
  existing `Embedder` trait; the harness is ready to measure the lift.

---

## 8. Reproducing

```bash
./scripts/ci-eval.sh                      # all six phases, throwaway cluster, cleans up after itself
./scripts/ci-cleanup.sh                   # after a SIGKILLed run: find leftover clusters
```

By hand, against any disposable database:

```bash
cargo run -p patia-retrieval --bin patia-eval -- \
  --dsn postgres://pat_app@127.0.0.1:PORT/core \
  --datasets tests/fixtures/rag --split heldout --accept-baseline --by "$USER"
```

Exit status: `0` all applicable checks pass, `1` a check failed, `2` the run could not be executed (schema,
context, dataset, or a database error) — execution failures are never reported as quality failures.
