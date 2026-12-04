# M12 — Document-level conflict detection

Status: **implemented, measured, gated**. Document evidence is now compared, not just database rows. On the new
`document_conflict` group the held-out split measures **conflict precision 1.000, recall 1.000, false conflicts
0, missed conflicts 0, citation correctness 1.000, isolation violations 0**. Two measurement interactions and
several dataset/authority limitations are recorded below and are *not* hidden.

---

## 1. Root cause and data-model analysis

`engine::mark_conflicts` compared two items only when **both** had `Provenance::DbRecord`, and only when the
table and key matched with a different row version. Document evidence was therefore never compared at all: two
pages of one document, two revisions of it, or two independent documents disagreeing could not produce
`ConflictingEvidence`. `conflict_accuracy` was `NOT_EVALUABLE` because nothing could make it fire.

What the data model can and cannot say — measured, not assumed:

| fact | evidence |
|---|---|
| `Provenance::DocumentPage` carries `document_id`, `page`, `self_ref`, `sha256` — **no revision** | `packet.rs`; key is `doc:<id>:p<page>` |
| the only revision slot is `rag.node.source_rev` | `005_rag_joint_index.sql` |
| **no production component writes `rag.node`** — only tests and fixtures | `grep INSERT INTO rag.node` |
| SQLite `documents` has **no** revision / supersession / effective-date column | `001_documents.sql` |
| `documents.sha256` is `UNIQUE`, so a byte-identical duplicate **cannot exist** twice | `001_documents.sql:21` |
| the codebase's temporal idiom is `valid_from` (inclusive) / `valid_to` (exclusive) / `superseded_by` | `023_tax_rates.sql`, `012_work_centers.sql`, `010_house_secretary.sql` |

So "duplicate document" is *prevented by the database*, not detected here, and revision identity exists only if
the index builder states it.

## 2. Document identity and revision model

Identity is read from existing fields and **only** from them:

| question | field(s) |
|---|---|
| which document / record? | `source_table` + `source_id` → key `doc:<id>` or `row:<table>:<key>` |
| which revision? | `source_rev` (or `meta.revision`), plus `meta.supersedes` when the producer states the link |
| which page? | `meta.page` |
| identical content? | `meta.sha256` |
| valid when? | `meta.effective_from` / `meta.effective_to` (ISO dates, `to` exclusive) |
| about what, saying what? | `meta.subject` / `meta.field` / `meta.value` |

**Nothing is inferred from filenames or text similarity.** Without `subject`/`field`/`value` the items are *not
comparable* and no conflict is claimed.

The five relationships the brief asked for are distinguished as:

| relationship | how it is recognised | outcome |
|---|---|---|
| new independent document | different key, no supersession link | separate evidence |
| new revision of an existing document | same key, different revision | compared; conflict only if values differ **and** windows overlap |
| duplicate copy | same value, equal `sha256`, different key | `Distinction::Duplicate` |
| two independent documents contradicting | different key, same `subject` + `field`, different value, overlapping windows | `Conflict::IndependentSources` |
| different periods / conditions | same subject and field, different values, **disjoint** windows | `Distinction::HistoricalChange` |

## 3. Conflict-detection design

`crates/patia-retrieval/src/conflict.rs` (pure, no database):

- `Claim` — everything needed to compare, every field optional except `node_id`.
- `assess(&[Claim]) -> Assessment` — compares every pair, sorted by node id so results are deterministic.
- `ConflictKind` — `RevisionContradiction`, `IndependentSources`, `DocumentVersusRecord`.
- `DistinctionKind` — `HistoricalChange`, `Duplicate`. Reported so "we checked and it is not a contradiction"
  is visible rather than indistinguishable from "we never compared".
- `Ambiguity` — reported, never guessed at: a revision that cannot be identified, an unreadable or inverted date
  window, or two states of one source whose values are unknown.

Rules that are load-bearing:

1. **Values must be comparable.** Same normalised `subject` and `field`; otherwise the pair is skipped silently.
2. **Numbers are compared as exact decimals** — `120.0`, `120.00` and `1,200.50` vs `1200.5` compare equal; no
   value ever passes through a float. Non-numeric values compare as trimmed, lower-cased text.
3. **Overlap decides contradiction vs history.** `valid_from` inclusive, `valid_to` exclusive (the `tax_rates`
   convention). Overlapping windows with different values cannot both be true → conflict. Disjoint windows →
   each was true in its period → historical change, *not* a conflict.
4. **No revision, no verdict.** Same key, different content, and at least one side without a revision → ambiguity.
5. **Conflicts are reported, never resolved.** Both sides stay in the packet; RRF, ranking and item order are
   untouched, so no side is preferred by rank, recency or ingestion time.

## 4. Integration with sufficiency and abstention

`ConflictingEvidence` now carries `conflicts`, `distinctions` and `ambiguities`, and keeps the `coverage` +
`sufficiency` verdict from `97afb31`. Precedence is unchanged and deliberate: **a conflict outranks an
otherwise sufficient verdict**, because a contradiction that affects the requested answer must reach the
reasoning layer even when the coverage is complete. `InsufficientEvidence`, `NoEvidence`, `OutOfScope` and
`Failed` are untouched.

Citations: every reported conflict is measured for resolvability — in the harness, both sides are resolved
through `citation::resolve` and `citation_correctness` records the result (1.000 on both splits).

Isolation: conflict detection runs inside the caller's scoped transaction on already-authorised items, so it
cannot introduce evidence. Two nodes in another organisation never become a conflict message; the held-out case
`dc-ho-6` (conflicting documents outside the scope) abstains and reports nothing.

## 5. Proposed migration (unapplied, for authorisation)

`migrations/pg/proposed/008_document_revisions.sql` is **written but not applied anywhere**. It exists because
JSON cannot enforce the invariants the model depends on:

- `effective_from`/`effective_to` as `DATE` with `CHECK (effective_to IS NULL OR effective_to > effective_from)`;
- `revision` and `supersedes` as text with a self-referencing FK to `(index_version, node_id)`;
- one current revision per `(tenant, source_table, source_id)` via a partial unique index.

Until it is authorised, `rag.node.meta` is the interim carrier, and the engine validates dates strictly so an
unreadable window becomes an `Ambiguity` rather than a wrong comparison.

## 6. Measurement

New group `document_conflict` (6 dev cases, 6 held-out), evaluated on the v3 dataset directory which also
carries the unchanged v1/v2 groups. Corpus: `tests/fixtures/rag/v3/seed_document_conflict.sql` (16 nodes with
explicit revision, validity and claim metadata). Ground truth verified against the corpus by SQL before
measuring.

| held-out group | conflict P / R | false / missed | ambiguities | revision id | citations | isolation |
|---|---|---|---|---|---|---|
| **document_conflict** | **1.000 / 1.000** | **0 / 0** | 3 | n/e | **1.000** | **0** |
| adversarial | 0.000 / n/e | 2 / 0 | 4 | n/e | 1.000 | 0 |
| joint / literal / paraphrase / security | — | 0 / 0 | 0 | — | — | 0 |

Dev `document_conflict`: conflict P 0.667 / R 0.667, false 1, missed 1, ambiguities 2, revision id 1.000,
citations 1.000.

Retrieval metrics are unchanged by this work in every group (the conflict layer marks and reports; it does not
re-rank): joint 0.750/0.855/1.000 held-out, literal 1.000, paraphrase 1.000 recall, security abstention
1.000/1.000 with **0 false answers**.

### Measurement interactions, stated plainly

1. **`adversarial` now reports false conflicts and one false answer** (held-out: 2 false conflicts, 1 false
   answer). Cause: the corpus now contains genuinely contradictory documents, so a broad query returns them and
   the packet correctly says `ConflictingEvidence`. The v1/v2 adversarial expectations predate that corpus.
   Both datasets are frozen, so this is reported rather than papered over.
2. **`adversarial` misses one expected conflict** (dev). Cause: the v1/v2 `item-stl-2201` pair asserts the *same*
   price at two revisions; the old structural rule reported a conflict because the revision tokens differed, and
   the new rule does not, because equal values are not a contradiction. That old behaviour was a false positive.
3. **One false abstention in `document_conflict` held-out** (`dc-ho-5`): my own declaration says the query is
   answerable, but its vocabulary (`similar supplier documents`) is absent from the corpus, so sufficiency
   correctly returns `Partial`. The declaration is wrong, not the engine. Held-out was not re-tuned.
4. **v1/v2 `conflict_accuracy`** on those datasets now reads 0.000 rather than 1.000 for the same reason as (2);
   the corpus gained the claim metadata those cases always assumed, so the *semantics* they were written for are
   now expressed rather than inferred from revision tokens.

## 7. Tests

`conflict.rs` — 16 unit tests: two revisions contradicting; equal values at two revisions not a conflict; a
price change between disjoint periods as history; overlapping periods still a conflict; independent documents;
document vs record; duplicate copy; different subjects; different fields; evidence without claim metadata;
unidentifiable revision as ambiguity; unparseable date; inverted window; exact decimal comparison; determinism.

`tests/sufficiency.rs` + `tests/retrieval.rs` + `tests/lexical_fallback.rs` continue to pass unchanged
(61 retrieval tests), including the BR-9 conflict test, which now carries the claim metadata a conflict needs.

**Suites:** Rust **254 passed / 0 failed**; JS **561 pass / 0 fail**; harnesses `ci-retrieval`, `ci-eval`,
`ci-isolation`, `ci-org-isolation` all **PASS**.

## 8. Files changed

`crates/patia-retrieval/src/conflict.rs` (new), `src/packet.rs` (claim on each item; `ConflictingEvidence` carries
findings/distinctions/ambiguities), `src/engine.rs` (`claim_for`, `assess_conflicts`, outcome precedence),
`src/eval/{metrics,dataset,runner}.rs`, `src/bin/patia-eval.rs`, `tests/sufficiency.rs` (claim metadata in the
fixture), `tests/fixtures/rag/seed.sql` (claim metadata on the two item pairs), `tests/fixtures/rag/v3/*` (new
group + corpus), `migrations/pg/proposed/008_document_revisions.sql` (**unapplied**), this document.

## 9. Remaining limitations and open authority questions

1. **No source-authority policy exists.** Nothing here decides which side wins, and the module says so. A domain
   policy ("the ERP posting beats a scanned invoice; a signed contract beats a draft") is needed before any
   automatic resolution, and it must be versioned and verified, not inferred.
2. **`OutOfScope` remains unproduced** (documented in `97afb31`); conflict detection does not change that, and
   must not, or a conflict message becomes an existence oracle.
3. **Claims must be produced by the index builder**, which does not exist in production yet. Until it does, only
   fixtures carry `subject`/`field`/`value`; everything else is "not comparable", which is safe but uninformative.
4. **Comparison is textual or numeric**, not semantic: "1250 EUR" and "EUR 1250" are different values by this
   rule, and would be reported as an ambiguity-or-conflict rather than silently matched.
5. **`document_conflict` dev is imperfect** (P/R 0.667, one false, one missed): one case I declared conflict-free
   has genuinely contradictory in-scope evidence, and one expected pair was not co-retrieved.
6. **Page identity is `meta.page`**; `self_ref` is carried but not used for identity, so two chunks of the same
   page cannot be distinguished as separate claims.
7. **No revision-deletion or retraction handling**: a retracted claim is simply absent from the index, so its
   former presence is not recorded.
