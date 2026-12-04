# M12 — Lexical AND→OR fallback

Status: **implemented, measured, gated**. The Stage 6 harness measured joint retrieval at **0.000** recall on
the held-out split; it now measures **1.000**. Two further defects surfaced during the correction — one a
pre-existing ranking bug, one a stale-evidence bug the broadening itself created — and both are recorded here.

Everything below is measured on the same disposable-cluster harness used by Stage 6, with the datasets and
thresholds **unchanged** (verified: `git status` shows no fixture or threshold edit).

---

## 1. Root cause

`websearch_to_tsquery('simple', …)` **conjoins** the terms it parses, and `simple` has no stopword list, so
every word of a question becomes a required term:

```sql
SELECT websearch_to_tsquery('simple', 'match the Acme invoice to its receipt and PO');
-- 'match' & 'the' & 'acme' & 'invoice' & 'to' & 'its' & 'receipt' & 'and' & 'po'
```

No node contains all nine lexemes, so strict retrieval returned nothing and a joint question was answered with
an abstention. Measured before the change:

```
joint   cases 3   p@5 0.000   ndcg@5 0.000   recall@5 0.000
```

The JavaScript retriever (`documents/search.js`) had always handled this: `search()` runs an AND expression
first and, **only if it returns no rows**, retries with an OR expression over stopword-filtered terms. The Rust
port of the lexical path dropped the retry, keeping only the conjunction.

### What was verified, not assumed

The JavaScript implementation was exercised directly (a copy of the module with an export appended, so the
repository file was not modified) rather than trusted from its comments. Two things it does are deliberate and
worth keeping — AND-first, and a minimum of two content terms before an OR retry — and **two are defects that
were not copied**:

| JavaScript behaviour | Evidence | What Rust does instead |
|---|---|---|
| `queryTerms` keeps only tokens matching `/[a-z0-9]/i` | `queryTerms("فاکتور خرید شماره ۱۰۴")` → `[]`, `matchExpression` → `null`, `strategy: "none"` | Keeps any token containing a Unicode alphanumeric character, so Persian is searchable |
| the OR expression repeats terms | `"precio" OR "de" OR "la" OR "hoja" OR "de" OR "acero"` | Deduplicates, preserving first-occurrence order |

PostgreSQL's tokeniser was also checked rather than assumed: `to_tsvector('simple','Steel sheet STL-2201 …')`
yields `'stl'` and `'-2201'` as separate lexemes (the default parser splits on the hyphen). This is why
`STL-2201` matches as a whole-code query and why the fallback must pass codes through unaltered.

---

## 2. The implementation

Three changes, all inside `crates/patia-retrieval` (plus the harness step that runs the new tests).

### 2.1 `src/query.rs` (new) — query processing

Pure functions, no database, so their behaviour is unit-testable:

- `tokenise` — whitespace split, punctuation stripped (quotes and brackets included, because a leading `-`
  negates a term and a `"` opens a phrase in websearch syntax), leading hyphens removed, at most 12 terms.
- `content_terms` — tokens, deduplicated, stopwords removed, order preserved.
- `or_expression` — `Some("a or b or c")` when at least two content terms remain, else `None`.

Stopwords are English (the production list from `documents/search.js`), Spanish, and Persian — function words
only. Persian comparison folds ZWNJ and the Arabic/Persian yeh and kaf variants, because the same word is
written both ways in real documents. **A token that looks like an identifier is never removed**: it carries a
digit, or `-`, or `_`. So `No. 1234` keeps `1234`, `A-100` keeps `a-100`, and `PO`/`GRN` are untouched.

Stopwords are applied **only when building the OR expression**. The strict pass still receives the query as
typed, so nothing here can remove evidence from the precise pass.

### 2.2 `src/engine.rs` — the fallback, and where it is allowed to place results

```
strict pass (unchanged SQL, unchanged ordering)
  ├─ ≥ 2 hits  → Strict:   no broadening, no dilution
  └─ < 2 hits  → build OR expression from content terms
                 ├─ None (fewer than 2 content terms) → Strict/None: no broadening
                 └─ Some → broadened pass, appended after the strict results, deduplicated, capped
```

Both passes use the **same SQL**; only the tsquery bind parameter differs. The expression is built in Rust from
sanitised terms and passed as `$2`, so no user text is ever concatenated into SQL, and
`websearch_to_tsquery` cannot raise on any input.

**"Insufficient useful results" is defined as fewer than two strict matches.** Two is the smallest set that can
be *ranked*: with one hit there is no ordering, no alternative and no way to answer a joint question. It is a
count, not a score floor — a score floor would be an unmeasured weight, which the architecture forbids. It is
also the same rule the JavaScript retriever used, and `query::or_expression` returns `None` below two content
terms, so a single-term query can never be "broadened" into matching the corpus.

**Ordering guarantee.** Strict matches keep ranks 1..n; broadened-only matches are appended below them and
duplicates are removed first, so a node found by both passes is counted once at its strict position. A
broadened match can therefore never outrank evidence that matched every word. Determinism is preserved: both
passes order by `rank DESC, node_id ASC`.

`LexicalStrategy` (`Strict` / `FallbackOr` / `None`) records which pass answered. It is exposed through
`Engine::lexical_diagnosis`, which authorises exactly as `retrieve` does (the check is factored into one
`authorise` function, so a diagnostic can never become a way around the membership check). It is deliberately
**not** a new `Method`: `Method` is the packet's provenance vocabulary, and widening it would change what every
stored packet means — out of scope for this task.

### 2.3 Two defects found while making the fallback correct

**(a) `graph_expand` re-scored its own seeds** — pre-existing, Stage 5. The recursive walk seeded the seed nodes
at depth 0, so a node that was both a direct hit and a seed collected a second RRF contribution. With the
fallback adding candidates, an appended node could be pulled into the seed set and overtake the strict rank-1
hit. Observed: for `STL-2201 steel sheet price`, `ACM-1001 invoice` came first because it is reachable from
`reg:psr`, which is reachable from it. Fixed by removing seeds from the walk (`depth > 0`) **and** removing
from the graph list any node the direct passes already returned. Both are deduplication before fusion, which
the fusion's own contract requires; no weight and no fusion formula was changed.

**(b) the broadened pass surfaced superseded revisions** — created by this change. A superseded node
(`meta.superseded = true`, the 2024 price list) shares the word *price* with a current question, so the
broadened pass reached it and the Stage 6 adversarial group recorded an **isolation violation** (the dataset
forbids the superseded id). The lexical query now excludes `coalesce(meta->>'superseded','false') <> 'true'`.
This is an evidence-*selection* rule, not conflict detection (`mark_conflicts` is untouched, and the current
revision of the same record is still served).

---

## 3. Tests

`src/query.rs` — 12 unit tests: joint question reduction, stopword-heavy questions, Spanish, Persian (including
ZWNJ and Arabic-letter folding), identifiers surviving the stopword list, punctuation/negation, mixed
alphanumeric codes, deduplication, the "fewer than two content terms" refusal, the 12-term bound, determinism.

`tests/lexical_fallback.rs` — 19 tests against **real PostgreSQL** as the restricted `pat_app` role, covering
the brief's list: strict pass adequate (no broadening), strict insufficient → fallback fires, evidence
distributed across records, stopword-heavy query, invoice/receipt/PO matching, SKU and product codes, technical
terminology, Spanish, Persian, one content term not broadened, fallback never outranking strict, deduplication
and determinism (same order and same packet hash twice), organisation isolation, tenant isolation,
inaccessible citation (`NotVisible`), non-member denial through the diagnostic surface, abstention when nothing
in scope matches, superseded evidence excluded, and "every returned node is one the owner role also considers
in scope".

Three test expectations were corrected during the work because the *tests* were wrong, not the code — recorded
here so the corrections are not mistaken for convenience:

- `bill of lading` matches one node, so by the specification the fallback **must** fire; the test had asserted
  it would not.
- `lading dispatch` has no strict match at all (the two words live in different nodes), so it tests distributed
  evidence, not "strict hit plus appended hit".
- a broadened pass that finds nothing new leaves exactly one result; asserting two would have required padding.

---

## 4. Stage 6 evaluation, before and after

Same datasets (sizes unchanged), same splits, same thresholds family, same `NoEmbedder` lexical-only
configuration, fresh disposable cluster, baseline re-accepted by calibration.

### Held-out (5 literal / 4 paraphrase / 3 joint / 2 security / 3 adversarial)

| group | metric | before | after |
|---|---|---|---|
| literal | P@5 / nDCG@5 / recall@5 | 0.867 / 1.000 / 1.000 | **0.740 / 1.000 / 1.000** |
| paraphrase | P@5 / nDCG@5 / recall@5 | 0.500 / 0.500 / 0.500 | **0.308 / 1.000 / 1.000** |
| joint | P@5 / nDCG@5 / recall@5 | 0.000 / 0.000 / 0.000 | **0.400 / 0.946 / 1.000** |
| security | abstention P / R | 1.000 / 1.000 | **1.000 / 0.500** |
| adversarial | P@5 / nDCG@5 / recall@5 | 0.000 / 0.000 / 0.000 | **0.150 / 0.544 / 0.667** |
| all groups | isolation violations | 0 | **0** |
| all groups | execution failures | 0 | **0** |
| checks | passed / failed / not evaluable | 25 / 0 / 16 | **22 / 0 / 19** |

### Dev (6 literal / 4 paraphrase / 3 joint / 3 security / 3 adversarial)

| group | before (P@5 / nDCG@5 / recall@5) | after |
|---|---|---|
| literal | 0.589 / 1.000 / 1.000 | 0.617 / 1.000 / 1.000 |
| paraphrase | 0.250 / 0.250 / 0.250 | 0.433 / 1.000 / 1.000 |
| joint | 0.000 / 0.000 / 0.000 | 0.267 / 0.667 / 0.611 |
| adversarial | 0.000 / 0.000 / 0.000 | 0.178 / 0.544 / 0.667 |
| security | abstention 1.000 / 1.000 | 1.000 at P / **0.000 at R** |

The dev split is tuning data and is not gated; it is reported because it shows the same shape.

### The trade-off, stated plainly

- **Recall and nDCG rise sharply.** Joint held-out recall 0.000 → 1.000 and nDCG 0.000 → 0.946: the evidence is
  now found *and* ranked near the top. Paraphrase nDCG 0.500 → 1.000.
- **P@5 falls** (literal 0.867 → 0.740, paraphrase 0.500 → 0.308). This is arithmetically expected: precision is
  `relevant ÷ min(5, returned)`, and a case that used to return one good item now returns five, of which the
  broadened ones are weaker. nDCG, which rewards finding and ranking rather than padding, moves the other way.
  Neither number is "the" answer; both are reported.
- **Abstention on security cases regresses**, and this is the honest cost of broadening. Those queries name an
  entity whose evidence lives in another organisation; the in-scope nodes that broadened matching finds match
  only generic words (*price*, *quote*). The **safety** property is intact — isolation violations are 0, and the
  forbidden record is never returned — but the packet now asserts evidence where abstaining was better. Held-out
  abstention recall is 0.500, dev 0.000. Making the engine distinguish "matched every word" from "matched a
  broadened word" at the *outcome* level (an evidence-grade, or a term-coverage floor) is a candidate change
  that must be measured, not guessed; it is not done here.

### Isolation and security results

- `ci-isolation.sh` (135 assertions, 6 groups, 3 databases) — **PASS**
- `ci-org-isolation.sh` (9) — **PASS**; `ci-retrieval.sh` tenant (15) and organisation (9) suites — **PASS**
- Inaccessible evidence: citation resolution for another organisation's node returns `NotVisible` — asserted in
  the new suite, unchanged by the fallback.
- The new suite also asserts, as the owner role, that every returned node is either the caller's organisation or
  shared reference material.
- Superseded-revision exposure introduced by broadening was caught by the harness's absolute check and fixed;
  the adversarial group now reports 0 isolation violations.

### Execution failures

Zero before, zero after, in every group and both splits. No case moved from "retrieved" to "failed".

---

## 5. Files changed

| File | Change |
|---|---|
| `crates/patia-retrieval/src/query.rs` | **new** — tokenisation, stopwords, OR-expression construction, 12 unit tests |
| `crates/patia-retrieval/src/engine.rs` | strict→fallback lexical pass, `LexicalStrategy`, shared `authorise`, `lexical_diagnosis`, superseded filter, graph dedup |
| `crates/patia-retrieval/src/lib.rs` | exports `query` |
| `crates/patia-retrieval/tests/lexical_fallback.rs` | **new** — 19 PostgreSQL integration tests |
| `scripts/ci-retrieval.sh` | runs the new suite |
| `documents/M12_LEXICAL_FALLBACK.md` | this document |

Not changed: datasets, thresholds, metric definitions, packet/provenance types, RRF, `promotion.rs`, the
runtime, SQLite responsibilities, PostgreSQL schema, proposed migrations. Nothing was applied to a live
database.

---

## 6. Remaining limitations

1. **Abstention on out-of-organisation questions** (§4) — the fallback answers with broadened in-scope evidence
   where abstaining was more useful. Needs an evidence-grade or coverage rule, measured before adoption.
2. **Conflict detection is unchanged** and still covers `DbRecord` provenance only; the adversarial conflict
   metric stays `NOT_EVALUABLE`.
3. **No semantic retrieval.** This is lexical matching; Persian and Spanish work because the lexemes match, not
   because anything is understood. A Persian question against an English document finds nothing, by design.
4. **The stopword lists are curated, not learned.** A business term that is also a function word in one of the
   three languages is protected only by the identifier rule (digit/`-`/`_`); a pure-letter collision such as
   "can" (Canada) would be dropped from the *broadened* pass while remaining in the strict pass.
5. **Two terms is a count, not a calibration.** Whether two is the right sufficiency threshold, and whether the
   12-term bound is right, are measurable questions the harness can now answer — they were not tuned here.
6. **The pre-change baseline** remains in `documents/M12_STAGE6_EVALUATION.md` §4 and is reproducible at commit
   `b99ef74`; the stored `rag.eval_run` baselines exist only on disposable clusters.
