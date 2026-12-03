# Pat agent — capability report: procedure detection, workflow offering, and the vector-RAG question

**Date:** 2026-12-03 · **Basis:** the code as it runs, plus measurements run for this report.
**Scope:** how the agent decides *what procedure applies*, how it *offers work*, and whether a
vector retrieval tier is justified yet.
**Evidence:** 979 traces in `pat_traces` (500 tool executions, 18 scope refusals), a 12-message
labelled probe, and `npm run eval:retrieval` (25 literal + 10 paraphrase queries).

Every number below was produced in this session. Where something is unverified it says so.

---

## 1. The pipeline, as it actually is

Five stages, deterministic until the last one:

| Stage | File | What it does | Deterministic? |
|---|---|---|---|
| 0 · route | `memory/router.js` | regex intent (7 classes) + entity matching over objects, parties, persons, skills | yes |
| 1 · retrieve | `memory/retriever.js` | skill index, **one** matched skill, completeness bundles, precedents, outcomes, open tasks, recent messages, FTS document snippets, active workflow | yes |
| 2 · prompt | `pat-ai.js:57` | a single system prompt with ~180 lines of procedural rules, plus the context blocks | static text |
| 3 · plan/act | `server.js:3319` | ReAct loop, ≤25 iterations, tools per intent | LLM |
| 4 · execute | `kernel/execute.js` | arg schema validation, scope, mode, trace, then the handler | yes |

So "procedure detection" is stages 0–1: an intent regex, an entity match, and a skill lookup. The
procedure *content* is stage 2: prose in the prompt.

### 1.1 What the router can decide

Seven intents are reachable: `settings`, `document`, `purchase_request`, `approval`, `general`,
`workflow`, `ledger`. Three more are declared in `INTENT_TOOLS` and **can never be returned**:
`bom_ingestion`, `object_discovery`, `learning`.

Consequences, measured:

* **5 tools live only in unreachable intents** — `create_bom`, `add_bom_line`, `create_object`,
  `create_relation`, `add_spec`. The prompt has a *BOM INGESTION RULE* and an *OBJECT GATE RULE*
  instructing exactly those tools.
* The last `create_bom` trace is **2026-09-12**; `add_bom_line` **2026-09-11**. The capability was
  exercised before the intent filter existed, and has been unreachable since.
* 77 % of all tool executions are search/lookups (`search_objects` 195, `search_parties` 58,
  `lookup_bom` 47, `get_followups` 41, `check_stock` 31, `send_message` 26). Workflow starts: 15.
  Document work: 7 (1 %). The agent is, in practice, a search-and-message assistant with a
  workflow engine behind it.

### 1.2 The prompt names 26 tools; no intent offers all of them

`pat-ai.js` names 26 tools explicitly and states rules about them. Per intent, the tools the
prompt names but that are **not offered**:

| Intent | offered | prompt-named tools missing |
|---|---|---|
| `general` | 15 | **18** — including `start_workflow`, `advance_workflow`, `create_bom`, `add_bom_line`, `create_object`, `propose_document_action`, `execute_sourcing_plan` |
| `purchase_request` | 18 | 15 |
| `document` | 25 | 16 |
| `workflow` | 8 | 20 |
| `approval` | 9 | 21 |

This is the same defect class as Debug_1 M1 ("intent names did not match the keys of
`INTENT_TOOLS`"), reintroduced from the other side: the prompt instructs tools the model is not
given. The prompt also forbids the graceful degradation — *"Do not just say 'I'll do X' — actually
call the tool"* — so the model's only options are to attempt a tool it does not have, or to
narrate.

### 1.3 Skill matching: token overlap, no score, first row wins

`retriever.buildContext` picks a skill by `envelope.entities.skills[0]?.name` or, if the intent is
`purchase_request`, the hard-coded `"Purchase Procedure"`. The router fills `entities.skills` with
`nameMatches`, which is substring + 5-character token overlap. There is no ranking, no stop-word
list, and the array order is the table's insertion order.

Measured on a 12-message labelled probe (`pat.db`, 4 skills):

| | result |
|---|---|
| matched *a* skill | 9/12 |
| matched the **right** skill (or correctly matched none) | **7/12** |

The five wrong outcomes:

| message | expected | got |
|---|---|---|
| "start the stock count procedure" | Stock Count Procedure | **Purchase Procedure** |
| "the forklift lease renews next month — what is the procedure?" | none | **Purchase Procedure** |
| "what is our vendor onboarding procedure?" | none (no such skill) | **Purchase Procedure** |
| "here is the BOM for SCOOT-100…" | (BOM ingestion, no skill) | none — and the BOM tools are not offered |
| "how do we approve a new supplier?" | New Object Approval | none |

The generic word **"procedure"** matches *every* skill name that contains it, and the first table
row wins. This is the same failure family as the documented `"cash position"` → `"Battery Pack
Li-Ion … 48Ah"` bug ("ion" inside "position"): the matcher has no notion of a discriminating token.

### 1.4 What the agent *can* do well (and does)

The capability is real where the intent and the tools line up:

* **Purchase**: 9-step `Purchase Procedure` (requester → procurement → requester → CEO → CEO →
  accounting → warehouse → accounting → accounting), `start_workflow` with duplicate detection,
  `advance_workflow`, one-pane `execute_sourcing_plan`, decision point with amount rules
  (`< 1000 → notify`, `≥ 1000 → must`) and a standing delegation.
* **Documents**: the ingestion harness is reached through the `document` intent (25 tools), and the
  prompt's document rules are obeyed in traces (`propose_document_action` 5, `close_period` 3).
* **Gates bite**: 18 traces are `phase=blocked` — scope refusals recorded, not silently allowed.
* **Approvals/amendments**: `hil_approve_all` 6, `confirm_object` 7, `amend_workflow` reachable from
  the `workflow` intent, with the amendment learning loop wired (`workflow_amendments`).

What is missing is not a workflow engine. It is the join between *a request* and *the procedure*.

---

## 2. Does procedure detection need a vector index? An experiment

The question "isn't the vector DB exactly the RAG system that helps the agent detect?" deserves a
test rather than an opinion, because "detection" here means *matching a request to a procedure* —
which is a retrieval problem, whether or not vectors are involved.

Three matchers, the same 12 labelled cases, the same database (§1.3):

| matcher | correct | what it got wrong |
|---|---|---|
| today's retriever — first row sharing a token | **8/12** | "start the stock count procedure" → Purchase; two *no-procedure* messages matched Purchase; "approve a new supplier" → nothing |
| scored token overlap + stop-words (no model) | **7/12** | "before it, buy steel" → nothing (procedure text says *source*, not *buy*); "sales order" → Purchase; "new supplier" → nothing |
| + a 12-line synonym map (`buy→purchase`, `sell→sales`, `supplier→vendor/party`, …) | **8/12** | "sales order" → Purchase; "new supplier" → nothing; "purchase workflow" → nothing |

What this establishes, and it is not what §2 originally implied:

1. **Detection is a matching problem whose dominant failure is vocabulary, not logic.** "buy" vs
   *source*, "sell" vs *sales order*, "approve a new supplier" vs *New Object Approval*: the words
   people use share nothing with the words the procedure is written in. That is the canonical case
   for a semantic index — so **a vector index is the right *scalable* mechanism for detection**, not
   only for document search.
2. **But lexical hacks and embeddings are both limited by the same thing: the text.** The procedure
   corpus is 4 rows whose content is a name, a one-line description, and 3–9 `role: action` steps.
   Nothing describes *when the procedure applies*, and nothing records how people actually phrase it.
   Embedding four thin rows is a small experiment, not an architecture; the substrate has to exist
   first.
3. **A vector index cannot fix reachability.** Even a perfect ranker leaves the model without
   `start_workflow` in the `general` intent (§1.2). Detection and delivery are two failures, and the
   delivery one is cheaper and comes first.

Revised position: **the earlier claim "detection is not a retrieval problem" was too strong.**
Detection *is* retrieval; the current implementation replaces retrieval with first-row-wins, and the
missing substrate is procedure text. Vectors become the right index for that substrate as the number
of procedures grows past a curated synonym list — which is one more trigger for §3.3, ahead of the
document-corpus one because procedures are where the measured failures are.

**Disagreement worth stating plainly:** a vector database *is not* a RAG system. RAG is the
architecture — index, retrieve, rank, threshold, assemble into the prompt, cite — and the vector
store is one component of it. Nor does a vector DB "detect": it ranks evidence. Detection needs a
decision layer on top (minimum score, explicit *no procedure applies*, then routing to the tools that
procedure needs). Dropping a vector store into this system without that layer would replace a wrong
match with a confident wrong match.

---

## 2b. The structural gap, stated plainly

> The agent can run a procedure it is told about. It cannot reliably tell which procedure a
> message is about, and in the intent where most such messages land it is not given the tools to
> start one.

Three separate causes, all fixable without a model change:

1. **Intent coverage.** `bom_ingestion` / `object_discovery` are unreachable, so five tools and two
   prompt rules cannot fire. `general` receives most procedure questions ("what is our … procedure?")
   and offers neither `start_workflow` nor `advance_workflow`.
2. **Skill selection.** First-row-wins token overlap; the generic word "procedure" is treated as
   discriminating.
3. **Knowledge location.** Procedure content lives in prompt prose, not in the database. The DB holds
   4 skills (9/4/6/3 steps), 4 skill versions, **1** approved decision point, and 3 routings. A
   procedure that is not in that prose cannot be followed, and a procedure edited in the DB is not
   described to the model beyond names, steps and decision-point titles.

---

## 3. Vector RAG: the evaluation, run now

`scripts/eval-retrieval.js` builds a throwaway FTS5 index from the committed corpus and applies the
decision rule documented in `documents/DOCUMENT_INGESTION.md`:

> recall@5 ≥ 0.90 → full-text retrieval is sufficient; **do not** build a vector tier yet.
> recall@5 < 0.90 → inspect the misses: semantic (paraphrase, synonym, cross-language) justify an
> embedding ranker behind `documents/search.js`; lexical misses are a tokenizer/query bug.

### 3.1 Numbers

| Set | queries | recall@1 | recall@5 | MRR | page accuracy |
|---|---|---|---|---|---|
| Literal (what finance actually asks) | 25 | **100 %** | **100 %** | **1.00** | **100 %** |
| Paraphrase (no shared tokens — the vector case) | 10 | 60 % | **90 %** | 0.703 | — |

Corpus: 16 documents, 28 chunks, 1 123 tokens. Production index: 15 documents, 28 chunks, 1.9
chunks per document.

Paraphrase detail — 1 miss, 3 low-rank:

| query | outcome |
|---|---|
| "how much money came in this quarter" | **miss** — returned the Q1 *spend* report, not the bank statement |
| "what are the payment conditions" | rank 5 |
| "agreement about keeping secrets" (NDA) | rank 3 |
| "notice period before ending the steel deal" | rank 2 |

### 3.2 Verdict: **not yet** — and the gate is one query away from failing

Four reasons, in order of weight:

1. **The corpus is 28 chunks.** A vector index over 28 chunks is a costing exercise with no
   accuracy case: the lexical ranker already returns MRR 1.0 on the queries that carry money.
2. **The one failure is a vocabulary problem, not a semantic-space problem.** "money came in" vs
   "receipts/deposits/credits", and "quarter" as a date filter. A synonym/expansion step plus a
   date-range filter fixes it deterministically, and can be tested against the golden set. Embeddings
   would *also* fix it — at the cost of a model runtime this project does not have locally.
3. **The paraphrase set sits exactly on the threshold (90 %).** That does not say "space is fine";
   it says the gate is fragile. One more miss flips the verdict, which is precisely why the honest
   answer is "not yet, and the trigger is close" rather than "not needed".
4. **The real retrieval gap is not documents.** It is *procedure* selection: 4 rows, 5/12 of the
   probe wrong. Embedding four skill rows would be absurd; scoring them (or fixing the stop-words)
   is the proportionate fix, and it is deterministic and free.

### 3.3 What would change the verdict (measurable triggers)

Build the vector ranker when **any** of these becomes true, in this order of likelihood:

| Trigger | Threshold | Where it is measured |
|---|---|---|
| Paraphrase recall@5 on a **real** query set | < 0.90 with ≥ 100 queries harvested from traces | `eval-retrieval.js`, extended with `pat_traces.tool_args` + user messages |
| Literal recall@5 regression | < 0.95 | same harness, run in CI |
| Corpus size | > ~500 chunks (≈ 250 documents) | `documents.search.stats()` |
| **Procedure count** grows past what a curated synonym list covers (≈15–20 procedures, or new domains: leases, HR, tax) | probe drops below 11/12 | the 12-case probe in §2, extended |
| **Cross-language** — Persian queries over Dutch/EU documents | any query with no shared script | the locked `documents/iran/` layer; this is the one case where embeddings are structurally required, not an optimisation |
| Multi-document synthesis ("compare the lease with the supply contract") | any | a new golden set; chunk-and-rank cannot answer it, and neither can embeddings alone — that is summarisation, a different feature |

### 3.4 If it is built, where

The seam already exists and is already measured: `documents/search.js` returns
`strategy: "and" | "or" | "none"`, and `eval-retrieval.js` prints it. A vector ranker is one more
strategy — `"hybrid"` — that re-ranks the lexical candidates and falls back to lexical on any error.
Requirements before that is honest:

* a **local** embedding model (this platform refuses remote inference for document content; a remote
  embedding call would break that posture) — `patia-ai-gateway` does not exist yet;
* the index rebuilt in the same transaction that indexes chunks (`documents/search.indexDocument`),
  so the two cannot drift;
* the eval to gate it: no merge without paraphrase recall@5 improving *and* literal recall@5 not
  regressing.

---

## 4. What to do instead, now — ranked, with acceptance criteria

**P0 — make the prompt match the toolset (1 day, no model change).**
Fix `classifyIntent` to return `bom_ingestion` and `object_discovery` (and drop or wire `learning`),
and give `general` the procedure tools (`start_workflow`, `advance_workflow`, `lookup_skill`,
`create_object`, `create_bom`, `add_bom_line`, `add_spec`).
*Acceptance:* a test asserts that every tool named in the system prompt is offered by at least one
reachable intent, and that every reachable intent offers the tools its own rules mention. The
12-message probe's two "tools missing" cases resolve.

**P0 — score skill matches instead of taking the first (half a day).**
Rank candidates by discriminating-token overlap, drop tokens that appear in every skill name
("procedure", "workflow", "approval"), and require a minimum score; return no match rather than the
wrong one.
*Acceptance:* the 12-message probe goes from 7/12 to ≥ 11/12, asserted as a test with the labelled
expectations.

**P1 — make procedures retrievable knowledge, then let measurement choose the matcher (2–3 days).**
Per step: the tool it uses, the evidence it must produce, and the refusal conditions; decision
points already support rules and delegation. The prompt then *describes* the mechanism and cites the
skill, rather than restating nine procedures in prose that drifts from the tools.
Each procedure gains: when it applies, its steps with the tool and the evidence each step produces,
its refusal conditions, and two or three examples of how people ask for it.
*Acceptance:* `start_workflow` refuses a step whose declared tool is not offered in the current
intent, so a mismatch is a startup/test failure rather than a silent dead end; and the 12-case probe
is re-run against three matchers (first-row, scored lexical, embedding) with the winner chosen by
measurement, not by preference.

**P1 — grow the retrieval eval from real traffic.**
`pat_traces` holds 70 distinct search queries the model actually issued. Add a golden file harvested
from those (with the correct answer labelled by a human) and run it in CI.
*Acceptance:* ≥ 100 real queries; the vector decision is then taken on real vocabulary, not on
queries we wrote ourselves.

**P2 — synonym/expansion for the observed miss, and a date-range filter for "this quarter".**
*Acceptance:* the paraphrase set reaches 100 % recall@5 without an embedding model, and the
"money came in" query returns the bank statement at rank 1.

**Only then** — vectors, on a trigger from §3.3.

> **Superseded in part:** `documents/MILESTONE_M12_JOINT_RAG.md` turns this sequencing into a design —
> a joint index over records, text and signed outcomes, in which the vector layer is one ranking
> signal rather than a separate system, and in which the learning mechanism that already exists
> (approved amendments, resolved reviews, decision outcomes, validated reports) updates the index
> under a conformance gate. P1 of that milestone delivers Xdoc navigation with **no** embedding model
> at all, which is the part that was actually missing.

---

## 5. One paragraph, for a decision-maker

The agent's procedure *engine* works: a 9-step purchase workflow with duplicate detection, CEO
approval rules by amount, delegation, amendments, HIL gates, and 18 recorded scope refusals prove
the guards are real. Its procedure *detection* does not: three intents are unreachable (`bom_ingestion`,
`object_discovery`, `learning`), five tools therefore never reach the model, `general` — where most
"what is the procedure?" messages land — is missing 18 of the 26 tools the prompt names, and skill
matching picks the first table row that shares a token, so "start the stock count procedure" selects
*Purchase*. Document retrieval is at 100 % recall@5 / MRR 1.0 on literal queries and 90 % (exactly at
the gate) on paraphrases, over a 28-chunk corpus. **Vector RAG is not the next move, but it is closer than the document numbers suggest**: detection
*is* retrieval and its failures are vocabulary failures, so a semantic index is the right mechanism
for it once procedures are written as retrievable text — which is the step before the index, and the
step that also makes lexical matching better.
The one future case that will *require* embeddings rather than benefit from them is the Persian layer:
a script with no shared tokens and a locked namespace.

---

## 6. Reproducing this report

```bash
npm run eval:retrieval                       # the numbers in §3.1
node -e '…'                                  # the 12-message probe (§1.3) — see the snippets in this file
sqlite3 pat.db "select tool_name,count(*) from pat_traces group by 1 order by 2 desc"
node -e 'const {TOOLS,INTENT_TOOLS}=require("./kernel/registry"); …'   # §1.2 coverage
```

The probe and the coverage check are one-liners today; P0 turns both into `node --test` assertions,
so this report's two central findings cannot quietly regress.
