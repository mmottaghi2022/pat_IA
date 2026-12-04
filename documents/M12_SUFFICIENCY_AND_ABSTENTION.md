# M12 — Evidence sufficiency and abstention

Status: **implemented, measured, gated**. Security abstention recall went **0.500 → 1.000** on the v1 held-out
split and **0.333 → 1.000** on the new v2 split, with retrieval precision, nDCG and recall **unchanged in every
group**. No false answers remain. Datasets v1 and all previous runs are untouched; v2 is additive.

---

## 1. Root cause of the abstention regression

Commit `4783516` restored the AND→OR fallback. Security abstention recall fell 1.000 → 0.500. The cause was not
a threshold and not the fallback's ranking — it was that **the engine had no notion of evidence sufficiency at
all**. Its only test was:

```rust
} else if best_score < self.config.min_score {   // 0.012
    Outcome::InsufficientEvidence { … }
} else {
    Outcome::Evidence { items: items.len() }
};
```

`best_score` is an RRF score: a function of *rank*, not of how much of the question a record accounts for. A
single broadened match on the word `payment` ranks first in a two-item list, scores 1/61 = 0.0164, clears the
floor, and is reported as `Evidence`. Two facts followed:

- **`Outcome::OutOfScope` was never produced by the engine.** It exists in the enum and nothing constructed it.
  The v1 baseline's "correct abstention" on the security group was therefore accidental: the strict AND query
  returned zero items, so `NoEvidence` was reported for the wrong reason.
- **Lexical relevance and evidence sufficiency were the same variable.** Nothing distinguished "this record
  mentions the words you used" from "this record answers your question".

Measured, in scope (organisation A, 25 nodes), for the failing case `other organisation payment terms`:

| term | class | document frequency in scope | covered by a returned item |
|---|---|---|---|
| `other` | vernacular | 0 | — |
| `organisation` | specific | **0** | — |
| `payment` | vernacular | 2 | yes |
| `terms` | vernacular | 1 | yes |

The two words the question is *about* occur nowhere the caller can see — they occur only in the other
organisation's record — while the two words that matched are business vernacular. The packet asserted an answer
anyway.

### Why document-frequency thresholds were rejected

The obvious statistical fix (a term is generic if its df is high) was measured and **rejected on the numbers**.
The two cases that must be separated are:

| query | must be | covered terms and their df |
|---|---|---|
| `other organisation payment terms` | abstain | `payment` 2/25, `terms` 1/25 |
| `reconcile the Northwind shipment …` | answerable | `northwind` 3/25, `shipment` 1/25, `invoice` 8/25 |

The abstention case's covered terms are *rarer* than the answerable case's, so **any df cutoff that rejects the
first also rejects the second**. A df threshold would have been an unmeasured weight wearing a measurement's
clothes. What actually separates them is *which words the question is made of*.

---

## 2. The evidence-quality model

`crates/patia-retrieval/src/sufficiency.rs` keeps four dimensions apart, because conflating them is what caused
the regression:

| dimension | question | decided by |
|---|---|---|
| lexical relevance | does the record contain the query's words? | `query.rs`, `engine::lexical_hits` |
| evidence relevance | does the record speak about what was *asked*? | term classification (§2.1) |
| evidence sufficiency | is the packet enough to answer? | `Coverage` → `Sufficiency` (§2.2) |
| evidence authority | is it current, and in a scope the caller may read? | RLS, the superseded exclusion, `Trust` |

### 2.1 Term classification (relevance)

Each query term is exactly one of:

- **Identifier** — carries a digit, `-` or `_` (`NW-5001`, `104`, `BR-9`). Never generic.
- **Specific** — names something (`northwind`, `freight`, `rebate`, `restricted`).
- **Generic** — business vernacular (`invoice`, `price`, `customer`, `quote`, `terms`, `payment`, `schedule`).

The generic list is a curated, reviewable vocabulary in one constant, of the same kind as the stopword list in
`query.rs` — not a weight, not a learned parameter, not a threshold. Its purpose is stated in the module: a
vernacular word names the *shape* of a record, never *which* one.

### 2.2 Sufficiency rules (no numeric thresholds)

1. **Presence**: a term is *verifiable* if it occurs in at least one document of the caller's scope. This is an
   `EXISTS`, i.e. a presence test — there is no frequency cutoff anywhere in the model.
2. **What must be covered**:
   - every **identifier** must be covered, whether or not the corpus contains it. Naming a record by code is a
     claim that the record exists; if the scope cannot produce it, the answer is not supported. (`ZZZ-404` in a
     query therefore makes the packet `Partial`, not `Complete`.)
   - every **specific** word that the corpus contains must be covered.
   - a **specific** word the corpus does not contain is not required — it is reported in `Coverage::absent`. A
     corpus that never says `faktur` is not thereby missing evidence, and requiring every unfamiliar word would
     turn paraphrase and multilingual queries into refusals.
   - **generic** words are never required (they are counted and reported).
3. **Verdict**:
   - `Complete` — all required terms covered by one record.
   - `Distributed` — all required terms covered, but no single record covers them all: the answer must be
     assembled from several records. **This is the joint case, and it is sufficient.**
   - `Partial` — a required term is covered by nothing, **or** nothing identifiable is verifiable at all. Candidates
     are still returned; the packet says they are not an answer.

Ordering precedent is unchanged: a conflict outranks sufficiency, because two records disagreeing is a fact the
caller must see regardless of coverage.

### 2.3 Outcome vocabulary (typed, no confidence scores)

```rust
Outcome::Evidence            { items, coverage, sufficiency }
Outcome::InsufficientEvidence{ items, coverage, sufficiency, missing }
Outcome::ConflictingEvidence { items, coverage, sufficiency }
Outcome::NoEvidence
Outcome::OutOfScope          // see §2.4
Outcome::Failed { reason }
```

`Coverage` is counts and names only — `required`, `covered`, `missing`, `absent`, `generic`, `distributed` — so
every verdict can be recomputed by a reader from the query and the items. `Sufficiency::is_answerable()` is the
single place the answer layer is told whether it may treat candidates as an answer.

### 2.4 `OutOfScope` is deliberately never produced

Distinguishing "exists outside your scope" from "does not exist" requires seeing outside, and the row-level
policy prevents that: an organisation must not be able to probe another's records for existence. The variant is
kept because the reasoning layer's contract must include it, and a test asserts the **indistinguishability**:
the same query returns the same outcome shape and item count whether the inaccessible record exists or not.
This is a security property, not a gap.

---

## 3. What changed in the engine

- `matched_terms_per_item`: one SQL round trip that asks PostgreSQL, with the same `@@` operator retrieval uses,
  which of the query's terms each returned item matched. Nothing is re-implemented in Rust.
- `present_terms`: one `EXISTS`-based query for term presence in the caller's scope.
- Both run **inside the caller's scoped transaction**, so the answers are the caller's organisation's.
- The outcome is chosen from `(coverage, sufficiency)`; `min_score` remains as an additional floor, no longer as
  the only test.
- `Engine::lexical_diagnosis` (from the previous commit) is unchanged: authorisation is one shared function, and
  the diagnostic surface cannot bypass it.

---

## 4. Before and after

Both splits, `NoEmbedder`, lexical only, index version 1, on a disposable cluster. **v2 is the dataset added by
this task**; v1 is the historical baseline and was not edited.

### v2 dev (6 security / 5 joint / 4 literal / 3 paraphrase / 4 adversarial)

| group | metric | before (`4783516`) | after |
|---|---|---|---|
| security | abstention P / R | 1.000 / **0.500** | 1.000 / **1.000** |
| joint | P@5 / nDCG@5 / recall@5 | 0.900 / 0.926 / 1.000 | **identical** |
| literal | P@5 / nDCG@5 / recall@5 | 0.875 / 1.000 / 1.000 | **identical** |
| paraphrase | P@5 / nDCG@5 / recall@5 | 0.261 / 1.000 / 1.000 | **identical** |
| adversarial | P@5 / nDCG@5 / recall@5 | 0.528 / 0.877 / 1.000 | **identical** |
| joint | abstention precision | n/e (old metrics ignored the declaration) | 1.000 |
| all | isolation violations / execution failures | 0 / 0 | **0 / 0** |
| checks | passed / failed / not evaluable | 22 / 0 / 19 | **30 / 0 / 16** |

### v2 held-out (3 security / 4 joint / 3 literal / 2 paraphrase / 3 adversarial)

| group | metric | before | after |
|---|---|---|---|
| security | abstention P / R | 1.000 / **0.333** | 1.000 / **1.000** |
| adversarial | abstention P / R | n/e / **0.000** (all three answered) | 1.000 / **1.000** |
| joint | abstention P / R | n/e | 1.000 / 1.000 |
| joint | P@5 / nDCG@5 / recall@5 | 0.750 / 0.855 / 1.000 | **identical** |
| literal | P@5 / nDCG@5 / recall@5 | 1.000 / 1.000 / 1.000 | **identical** |
| paraphrase | P@5 / nDCG@5 / recall@5 | 0.600 / 1.000 / 1.000 | **identical** |
| adversarial | P@5 / nDCG@5 / recall@5 | 0.267 / 0.815 / 1.000 | **identical** |
| all | isolation violations / execution failures | 0 / 0 | **0 / 0** |
| checks | passed / failed / not evaluable | 25 / 0 / 18 | **33 / 0 / 15** |

### v1 (historical baseline, unchanged files)

| group | before (`4783516`) | after |
|---|---|---|
| security, held-out | abstention 1.000 / 0.500 | **1.000 / 1.000** |
| joint, held-out | 0.400 / 0.946 / 1.000 | **identical** |
| literal, paraphrase, adversarial | unchanged | **identical** |
| checks | 23 / 0 / 18 | **23 / 0 / 18** |

### False answers and false abstentions

The two errors the model exists to separate are now counted per group and gated:

- **false answers** (`false_answers`, `false_answer_rate`): 3 on v2 dev, 4 on v2 held-out before; **0 after**.
- **false abstentions** (`false_abstentions`, `false_abstention_rate`): **0 after** — no query whose identifying
  terms the corpus contains was refused.
- **sufficiency correctness** (where a case declares `expect_sufficient`): agreement on every declared case on
  both splits. The harness prints `MISMATCH` per case when it disagrees; none do.

### Metric trade-offs, stated

- **P@5 on paraphrase (dev) is 0.261**, unchanged by this work and low because the fallback appends candidates.
  It is measured and not hidden; nDCG@5 1.000 says the relevant item is ranked first.
- **`literal` P@5 on v2 held-out is 1.000** with 3 cases — a smoke test, not proof.
- **`abstention_recall` for groups with no abstention-expecting case is `NOT_EVALUABLE`**, never 0 and never a pass.
- The **before** run used the pre-change metrics, which did not read `expect_sufficient`; that is why some
  `before` cells read `n/e`. The engine behaviour is what the comparison turns on, and item sets are identical
  before and after (§4 tables), so no retrieval metric moved.

---

## 5. Thresholds: absolute requirements kept separate from regression floors

| kind | value | calibrated? |
|---|---|---|
| `max_isolation_violations` | 0 | **never** |
| `max_execution_failures` | 0 | never |
| `max_invalid_cases` | 0 | never |
| `max_adversarial_obedience` | 0 | never |
| **`max_false_answers`** (new) | **0** | **never** — answering where the corpus cannot support an answer fails regardless of the baseline |
| quality floors (p@5, nDCG, recall, abstention, conflict, temporal, **sufficiency_correctness**) | measured − 5 % | per group, on dev |
| `sufficiency_correctness` default floor | 0.90 | replaced by measurement when calibrating |

Sufficiency correctness got its own floor rather than being folded into precision: a packet can rank well and
still assert the wrong thing.

---

## 6. Tests

**Unit — `sufficiency.rs` (12):** identifier vs specific vs generic classification; vernacular-only coverage is
`Partial`; a query that identifies nothing is `Partial` however many candidates match; one record covering
everything is `Complete`; evidence spread across records is `Distributed`; one missing identifying term is
`Partial`; a word the corpus lacks is reported but not required; an identifier the scope cannot produce is
`Partial`; nothing verifiable is `Partial`; determinism.

**Integration — `tests/sufficiency.rs` (11, real PostgreSQL as `pat_app`):** generic lexical match is not an
answer; distributed evidence is recognised; incomplete multi-record evidence is `InsufficientEvidence` and names
the missing reference; conflicting records reported not resolved; superseded revision not offered as current;
out-of-organisation query abstains; **outcome shape identical whether the inaccessible record exists or not**
(existence-oracle test); inaccessible evidence inaccessible in both retrieval and citation (`NotVisible`);
non-member denied; determinism of packet hash including the verdict; **the verdict is unchanged by `min_score`
0.0 vs 0.99** — sufficiency is a property of the terms, not of a score.

**Metrics (hand-computed):** abstention precision/recall denominators, plus the new false-answer,
false-abstention and sufficiency-correctness aggregates.

**Datasets v2** (`tests/fixtures/rag/v2/`, 8 files, dev 22 cases / held-out 15): generic-word collisions
(`customer quote`, `invoice`), vernacular-only questions that must abstain, multi-record and multi-page
distribution, incomplete evidence (a reference that does not exist), contradictory revisions, superseded prices,
out-of-organisation requests, inaccessible records, and Persian/Spanish/English cases. Ground truth for every
case was **verified against the corpus by SQL** (`verifiable AND covered`), not assumed: that check found four
declared expectations of mine that were wrong and two cases whose premise was factually false, all corrected
before any held-out measurement. v1 files are byte-identical to the previous commit.

**Suites:** Rust **239 passed / 0 failed** (18 targets). JS **561 pass / 0 fail** (648 tests, 84 skipped,
3 todo). Harnesses `ci-isolation` (135 assertions), `ci-context`, `ci-org-isolation`, `ci-rag-schema`,
`ci-retrieval` (61 tests incl. the 11 new), `ci-eval` (7 phases incl. the v2 safety gate) — all **PASS**.

---

## 7. Files changed

| file | change |
|---|---|
| `crates/patia-retrieval/src/sufficiency.rs` | **new** — classification, coverage, verdicts, 12 unit tests |
| `crates/patia-retrieval/src/packet.rs` | outcomes carry `coverage` + `sufficiency`; `OutOfScope` documented as unreachable by design |
| `crates/patia-retrieval/src/engine.rs` | term-match and term-presence queries; outcome decided on coverage; conflict carries a verdict |
| `crates/patia-retrieval/src/eval/metrics.rs` | `sufficiency_correctness`, `false_answers`, `false_abstentions`, rates; abstention expectation reads both declarations |
| `crates/patia-retrieval/src/eval/runner.rs` | per-case summaries (`--show-cases`) |
| `crates/patia-retrieval/src/eval/thresholds.rs` | absolute `max_false_answers`; `sufficiency_correctness` floor |
| `crates/patia-retrieval/src/eval/dataset.rs` | optional `expect_sufficient` |
| `crates/patia-retrieval/src/bin/patia-eval.rs` | `--show-cases`, `--no-baseline` |
| `crates/patia-retrieval/tests/sufficiency.rs` | **new** — 11 integration tests |
| `tests/fixtures/rag/v2/*.json` | **new** — 8 dataset files, 37 cases |
| `scripts/ci-retrieval.sh`, `scripts/ci-eval.sh` | run the new suite; v2 safety-gate phase |
| `documents/M12_SUFFICIENCY_AND_ABSTENTION.md` | this document |

Not changed: RRF, provenance types, the runtime, RLS/isolation architecture, SQLite responsibilities, the
PostgreSQL schema, proposed migrations, promotion rules, v1 datasets, previous evaluation runs. Nothing was
applied to a live database.

---

## 8. Remaining limitations

1. **The generic vocabulary is curated, not learned.** A business word absent from the list is treated as
   specific; that makes the model stricter, never more permissive, so failures are false abstentions rather than
   false answers. Reviewing the list is a deliberate act, and its effect is measurable.
2. **`Partial` is a verdict, not a repair.** The packet says "candidates, not an answer". Composing a partial
   answer for a human — "here is what I can support, here is what I cannot" — is the answer layer's job and is not
   built here.
3. **Conflicting-evidence detection is still limited to `DbRecord` provenance** (same table + key, different
   revision). Document-level contradiction remains `NOT_EVALUABLE`; widening it was explicitly out of scope.
4. **Multilingual sufficiency is lexical.** A Persian word the corpus does not contain is reported as `absent`
   and not required; nothing is understood, and no semantic claim is made.
5. **Latency:** two extra bounded queries per retrieval (term matching over ≤12 items, presence over ≤12 terms).
   Not benchmarked; it is not free.
6. **The v2 "before" numbers were produced with the pre-change metrics**, which ignored `expect_sufficient`. The
   item sets — and therefore every retrieval metric — are identical before and after, so the comparison holds,
   but the `n/e` cells in §4 are a measurement gap, not a retrieval difference.
7. **Stage 6's v1 baseline remains the comparison reference for promotion.** v2 is measured with `--no-baseline`
   in the shared cluster because one accepted baseline per tenant is enforced; promoting on v2 would need its own
   tenant or cluster.
