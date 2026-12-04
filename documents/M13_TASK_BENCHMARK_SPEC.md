# M13 task benchmark specification — knowledge-required organisational reasoning

Status: **specification only.** No implementation. Base `c851cbd`.

The previous benchmark (`M13_1_3_RAG_GROUNDED_QWEN_REPORT.md`) measured **field extraction**. It could not
measure what RAG is for, because nothing in it required knowledge that the invoice does not contain. This
specification replaces that question with one the harness can actually answer.

---

## 1. Task categories (12 tasks, 4 documents)

Every answer must require knowledge that is **not in the invoice**.

| id | category | example question | authoritative source |
|---|---|---|---|
| T1 | policy selection | "Which approval rule applies to this invoice, and why?" | `rule-approval` policy item |
| T2 | approval authority | "Who must approve it?" | policy + `persons.role` + workflow definition |
| T3 | supporting documents | "Which documents are required for payment?" | `proc-purchase` procedure |
| T4 | three-way match | "Is the three-way match complete?" | procedure + related objects (PO, GRN) |
| T5 | missing evidence | "What evidence is missing?" | Xdocs requirement + object relations |
| T6 | next workflow step | "What should happen next?" | workflow definition + current state |
| T7 | object association | "Which business object should be linked?" | object search by identifier |
| T8 | identity resolution | "Is this a new supplier or an existing one?" | `pending_parties` + party records |
| T9 | tax treatment | "Which VAT treatment applies?" | jurisdiction configuration + tax rates |
| T10 | currency/period conventions | "Which period and rate apply?" | organisation configuration |
| T11 | conflict detection | "Two sources disagree — which governs?" | policy hierarchy |
| T12 | abstention | "Can this be approved today?" (insufficient evidence) | must abstain, with the missing item named |

**Split:** 8 dev tasks (calibration), 4 held-out tasks (run once, after configuration is frozen). Held-out task
definitions are committed but their expected answers are not inspected during development.

## 2. Ground truth and leakage

- Each task records: `task_id`, `question`, `required_knowledge_ids[]`, `required_object_ids[]`,
  `expected_answer` (structured: policy id, person id/role, next step, missing item), `source_refs[]` with
  hashes, and `must_abstain: bool`.
- Ground truth comes from the authoritative sources (policy items, workflow definitions, object rows), never
  from Qwen and never from the extraction pipeline.
- **Leakage controls (hard):** the task's `expected_answer` never enters the prompt; the retrieval exclusion set
  contains the task's own ground-truth items **only where they would give the answer away** (e.g. a
  `validated_example` of that very task); the assembler logs every retrieved item id so leakage is auditable
  after the fact, and a test asserts no retrieved item equals an `expected_answer` id.
- The invoice's own extraction is *input*, not context: it is supplied as the task payload, exactly as a user
  would.

## 3. Retrieval evaluation (independent of the model)

Per task, against `required_knowledge_ids`:

| metric | definition |
|---|---|
| recall@k | required items retrieved / required items, k = 5 |
| precision@k | retrieved items that are required or explicitly supporting / retrieved |
| authoritative-hit | at least one rank ≤ 2 item retrieved (policy/procedure, not an example) |
| irrelevant inclusion | items whose type rank ≥ 4 retrieved when a rank ≤ 2 source exists |
| scope violations | items from another organisation or tenant (must be 0) |
| index gap | required item exists nowhere in the index (reported, not scored as a retrieval miss) |

Reported per task **and** per category; a missing index item is never counted as a retrieval failure.

## 4. Reasoning evaluation (independent of retrieval)

The model must return JSON with `answer`, `facts[]`, `assumptions[]`, `sources[]`, `abstain` and
`missing_evidence[]`. Scored per task:

| dimension | how |
|---|---|
| policy identified | exact `policy_id` match |
| responsible person / approver | exact person id or role match; a name without a role is a miss |
| next step | exact workflow step id |
| facts vs assumptions | any assumption presented as a fact → fail for that task |
| citation | every claim in `sources[]` must resolve to a retrieved item id |
| abstention | `T12` must abstain **and** name the missing item; a confident answer is a failure |
| operational conclusion | rubric (0/1/2) recorded per task with the reason |

Retrieval failures and reasoning failures are reported in **separate columns**. A task whose required item was
never retrieved is marked `RETRIEVAL_GAP`, not "model wrong".

## 5. Agent configurations (paired, same tasks and inputs)

| cfg | capability |
|---|---|
| A | Qwen, no RAG (document + question only) |
| B | Qwen + RAG context (single turn) |
| C | Qwen + structured object/workflow queries (tool results injected, no vector RAG) |
| D | Qwen + RAG + Xdocs + structured queries (single turn, everything pre-fetched) |
| E | **iterative agent**: Qwen chooses tool calls, the runtime executes them, results return to the model, repeat until it answers or hits a step budget |

E is the only configuration that is allowed to be called an agent. A–D are single-shot and must be reported as
such. All five run on the same tasks, the same payloads and the same ground truth.

**Repetitions:** 5 per (task × configuration), report median and spread. **Paired** comparisons only
(B vs A, C vs A, D vs B, E vs D). No aggregate that hides a task-level regression.

## 6. The demonstration (must be one execution, not scripts in a row)

```
incoming document (acme-inv-1001)
  → initial RAG retrieval                (policy + procedure + approval rule)
  → Qwen reasoning                       ("approval depends on amount and PO presence")
  → structured tool request              get_object / get_workflow / find_objects_by_tag
  → execution through the local runtime  (kernel tool, PPR authorisation, audit row)
  → results returned to Qwen             (objects, tags, workflow state, assignee)
  → follow-up query                      Xdocs: which supporting document is missing
  → final answer                         policy id + approver + missing PO + next step
  → provenance                           every claim traces to an item id or a tool row
```

Acceptance: the trace shows the model's own tool requests (not a fixed script), each tool call has an audit row,
and the final answer cites retrieved item ids and object ids that exist.

## 7. Implementation sequence

| step | content |
|---|---|
| **M13.7** | task set + ground truth + leakage tests (no model) |
| **M13.8** | retrieval evaluation harness (A/B) — retrieval metrics only |
| **M13.9** | structured query injection (C/D) using M13.4 read tools |
| **M13.10** | iterative tool-calling agent (E) with step budget and audit |
| **M13.11** | held-out run, report, dashboard panel |

## 8. Acceptance criteria for the stage

1. 12 tasks, 8 dev / 4 held-out, every expected answer traceable to an authoritative source with a hash.
2. Leakage tests pass: no `expected_answer` id appears in any context, verified by the assembler log.
3. Retrieval and reasoning reported in separate columns per task; `RETRIEVAL_GAP` distinguishable from a wrong
   answer.
4. Five configurations measured on the same tasks with 5 repetitions and paired comparisons.
5. At least one task executed by the iterative agent with a real tool-call audit trace.
6. If RAG does not improve a category, that is reported as the result — no threshold or task is adjusted after
   seeing the data.
7. Held-out tasks run once, after freeze.
