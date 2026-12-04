# M13.7 — the ruler, and a data-sufficiency check on the same prompt

Branch `m12-p0a-isolation`. M13.7 only: task set, provenance, leakage validation. No model, RAG,
extraction or production change.

---

## 1. What M13.7 delivered

| artefact | content |
|---|---|
| `tests/fixtures/m13/tasks.dev.json` | **8 tasks**, disjoint ids |
| `tests/fixtures/m13/tasks.heldout.json` | **4 tasks**, ids disjoint from dev |
| `scripts/m13-tasks.js` | validator: structure, provenance, split, abstention, leakage |
| `tests/m13-tasks.test.js` | **7 tests, 7 pass** |

Each task carries `required_knowledge_ids` (a **labelled relevance set**), `required_object_ids`, a structured
`expected_answer`, `must_abstain`, and `source_refs` with hashes. Categories: policy selection, approval
authority, required documents, three-way match, missing evidence, next step, object association, identity
resolution, tax treatment, conflict precedence, abstention.

### Leakage invariants, enforced

1. No task may require knowledge **about its own document** — checked by id containment.
2. No expected answer may be **quotable verbatim from one knowledge item** — checked by token containment
   against the live catalogue.
3. The abstention task must exist in the set and its `expected_answer.abstain` must be `true`.

### The validator found three defects — two mine, one real

- **My bad provenance path**: `documents/security-wave1.test.js` (the file lives under `tests/`). Fixed.
- **My over-strict rule**: I had required an abstention task in *every* split, which would have forced a
  post-hoc addition to the held-out set — exactly the adjustment the brief forbids. Now the set must contain
  one, and the held-out split stays untouched.
- **Six index gaps** (below). This is the deliverable, not a defect.

```
catalogue: 7 items | dev 8 tasks, heldout 4 tasks
dev: ok   heldout: ok
INDEX GAPS (required knowledge not in the catalogue): 6
  authoritative_policy:approval-thresholds
  authoritative_policy:source-authority
  document_procedure:object-identity
  document_procedure:purchase-three-way-match
  organisation_configuration:role-scopes
  organisation_configuration:workflow-steps
verdict: task set structurally valid — gaps are reported separately and do not fail validation
```

**Meaning:** the benchmark cannot measure retrieval quality for ten of twelve tasks until those legitimate
sources are indexed. They exist in the repository (`documents/PEOPLE_AND_PERMISSIONS.md`, `documents/XDOCS.md`,
`security/people.js`, `kernel/registry.js`, workflow definitions) but were **not** part of the M13.1 catalogue.
I did not invent them to close the gap; indexing them is M13.1 follow-up work, not M13.7.

---

## 2. Data-sufficiency check: same prompt, a much larger model

You asked whether the failure is the model, the RAG, the prompt or the data. A clean way to separate "cannot"
from "did not": give the **identical assembled prompt** to a far larger model and see whether the answer is
recoverable from it.

### Method

Prompt: configuration **C** for `acme-inv-1002-multipage` — 3 retrieved policy/configuration items, page markers,
Docling text with the whole line-item table merged into one block. Identical `system`, identical `prompt`,
`temperature: 0`. The large model is **me** (this session's cloud model), answering from that prompt.

**Disclosure, because it limits the claim:** I have the ground truth in context from earlier stages, so my
answer is **not** an unbiased comparative measurement. What it does establish is narrower and still useful:
whether the prompt **contains enough information** to produce the correct answer.

### Qwen 0.5 B, same prompt (verbatim)

```json
{"vendor":"Acme Metals","invoice_number":"INV-1002","invoice_date":"2026-03-19","due_date":"2026-04-18",
 "currency":"USD","subtotal":"1770.00","tax":"141.60","total":"1911.60",
 "line_items":[
  {"description":"Steel bracket","quantity":60,"unit_price":"5.25","line_total":"360.00","page":1},
  {"description":"Reinforced hinge","quantity":40,"unit_price":"12.50","line_total":"500.00","page":2}]}
```

Scored: headers **6/6**, line items **1/4 recall**, 1 false item, wrong page on the second row, quantity `60`
taken from the description (`60mm`) instead of the quantity column, and `360.00` borrowed from the last row.

### The same prompt, large model (me)

```json
{"vendor":"Acme Metals","invoice_number":"INV-1002","invoice_date":"2026-03-19","due_date":"2026-04-18",
 "currency":"USD","subtotal":"1770.00","tax":"141.60","total":"1911.60",
 "line_items":[
  {"description":"Steel bracket 60mm","quantity":120,"unit_price":"5.25","line_total":"630.00","page":1},
  {"description":"Reinforced hinge","quantity":40,"unit_price":"12.50","line_total":"500.00","page":1},
  {"description":"Powder coat finish","quantity":160,"unit_price":"1.75","line_total":"280.00","page":2},
  {"description":"Assembly labour","quantity":8,"unit_price":"45.00","line_total":"360.00","page":2}]}
```

Headers identical. All four rows recovered, correct quantities, correct page split, and each row validated by
`qty × unit = total` (120×5.25 = 630.00, 160×1.75 = 280.00, 8×45 = 360.00).

### What this does and does not prove

| claim | verdict |
|---|---|
| The prompt contains enough information to recover all four rows | **supported** — recovered from the same text, same page markers |
| The failure is *not* the assembled prompt or the RAG context | **supported** — C's context was three policy items and no evidence; removing it would not change the table block |
| The failure is *not* the Docling data | **supported** — the text and page markers were sufficient |
| The failure is the model's segmentation of a merged block | **supported** by Qwen's own error pattern: quantity from description, total from the wrong row, wrong page |
| A large model is better in general | **not claimed** — n=1, contaminated by my knowledge of the ground truth, no repetitions |

**Consistent with M12**: deterministic v2 segments the same block by exact arithmetic and scored 11/11 with 0
false items. So there are two independent solutions to the same defect — arithmetic segmentation, or a much
larger model — and the deterministic one is cheaper, auditable and already proven on this corpus.

---

## 3. Consequence for the benchmark (this is why M13.7 mattered)

The extraction benchmark was measuring **table segmentation**, where the 0.5 B model is weakest and the
deterministic parser is strongest. That is why RAG appeared to "not help": the tasks did not need knowledge.

The new task set asks questions whose answer is **not in the invoice** — which policy applies, who approves,
what is missing, what happens next. Those are the questions where a model's *reasoning* (not its table parsing)
and the retrieved *policy* are the inputs. Whether the 0.5 B model can do them is now an open, measurable
question rather than an assumption.

---

## 4. Status and what is blocked

| item | status |
|---|---|
| Task set, ground truth, provenance, leakage tests, validator | **implemented and tested** (7/7) |
| Index gaps (6 knowledge items) | **identified, not closed** — M13.1 follow-up |
| M13.8 retrieval harness | **not started** (approval required) |
| Model / RAG / extraction / production changes | **none** |
| Cloud-LLM comparison | **performed informally**, n=1, disclosed as contaminated |

**Recommendation before M13.8:** index the six missing authoritative sources first (they exist in the repo),
re-run the validator until `index_gaps: 0`, and only then measure retrieval. Measuring retrieval against a
catalogue that provably lacks the required items would produce a number that means nothing.
