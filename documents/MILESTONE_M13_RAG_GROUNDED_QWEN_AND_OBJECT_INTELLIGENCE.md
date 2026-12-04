# Milestone M13 — RAG-grounded Qwen prompt construction + business-object intelligence

Status: **proposed, not started.** Base commit `26bb925`, branch `m12-p0a-isolation`.
Nothing in this document is implemented. It exists so the next stage can be authorised with its scope,
its interfaces and its failure conditions agreed *before* code is written.

---

## 0. Why this milestone exists

M12 proved the pipeline can run end to end (Docling → v1/v2/Qwen → BGE-M3 → PostgreSQL vectors → retrieval) but
it also proved the Qwen call is **context-blind**: the model receives Docling text and a generic instruction, and
nothing else. A 0.5 B model in that position behaves as an isolated text extractor. The next question is not
"which model", it is **"what does the model know before it reads the document"**.

Separately, the platform has a business object model, workflows, people and scopes, and **no read interface**
for an agent to query them. An agent that can retrieve a policy but cannot ask "who approves this invoice" is
only half useful.

---

## 1. Current state, established by inspection (evidence, not assumption)

### 1.1 The Qwen call today

| item | actual state |
|---|---|
| File | `scripts/cognitive-benchmark.js` |
| Prompt | a **single user string**: `const QWEN_PROMPT = (text) => ...` (line 73) |
| System prompt | **none** — `/api/generate` is called with `prompt` only (line 157–158) |
| Version | `PROMPT_VERSION = "qwen-extract-v1"` (line 31) |
| Retrieval before generation | **none** — embeddings are generated *after* extraction (line ~117 onward) |
| Model | `qwen2.5:0.5b`, digest recorded per run |
| Settings | `temperature: 0`, `num_predict: 400`, `stream: false` |
| Response handling | `parseQwen()` extracts the first `{…}` and `JSON.parse`s it; failure is recorded, never repaired |
| Persistence | `/tmp/cognitive/report.json` + `extraction_experiments` (SQLite, migration 026) |

**Conclusion:** there is no RAG grounding. The presence of BGE-M3 and a `rag` schema does not mean Qwen receives
context; in the M12 run the vector index was built *from* Qwen's output, not used as its input.

### 1.2 Experimental RAG database

| item | actual state |
|---|---|
| Live database | **no `rag` schema** (confirmed twice); it must not be used for this milestone |
| Experimental cluster | disposable, created and destroyed per run; M12 used versions 2001–2004 for tenant `1111…`, org `aaaa…` |
| Durable knowledge index | **does not exist** — every run started from an empty `rag.node` |
| Embedding model | `bge-m3:latest`, digest `7907646426070047…`, 1024 dims, L2 (`‖v‖ = 1.0000`) |
| Existing knowledge categories | **none indexed** |

So Part 3 of the brief is not an "if": the knowledge base is empty, and a bootstrap is mandatory.

### 1.3 Object / tag / workflow / people surfaces

| surface | table(s) | rows today | read interface for an agent |
|---|---|---|---|
| Objects | `objects` (object_id, name, object_type, sku, uom, status, promotion_status, postgres_id) | **0** | only write tools (`create_object`, `add_spec`, `create_relation`) in `kernel/registry.js` |
| Object attributes | `object_specs` (attribute, value, unit, source) | **0** | none |
| Relationships | `object_relations` (parent, child, relation_type, quantity_per_unit) | **0** | none |
| Object tags | **no such table** — tags exist on `documents.tags`, `hs_register.tags`, `jurisdiction_bases.tags`, `skills.tags` | — | none for objects |
| Workflows | `workflow_instances` (status, current_step, total_steps, context, assigned_to, steps), `workflow_amendments` | **0** | none |
| Workflow kinds | `hs_workflow_kinds` | — | none |
| People | `persons` (role, email, is_active, credential_hash) | **22** | `PeopleModule` UI + `/api/people` (admin scope) only |
| Scope grants | `person_scopes` (person_id, scope, granted_by, reason) | **1** | none |

**Consequences for the plan:**

1. `object.search/get/tags/relationships` and `workflow.*` read tools **do not exist**; `people.*` exists only as an
   admin HTTP endpoint, not as a scoped agent tool.
2. **Object tags do not exist as data.** Tag intelligence must start by *modelling* tags (a table, or a typed
   namespace over `object_specs`), not by querying them.
3. The object/workflow tables are empty in `pat.db`. A demonstration of "invoice → tags → workflow → approver"
   therefore **cannot** use production data; it needs an explicitly labelled fixture dataset, seeded through the
   existing write tools, and reported as synthetic.
4. `documents.tags` already exists — the cheapest honest route is to make document tags first-class, and add an
   object tag model only where the object model actually needs it.

---

## 2. Scope of M13

Two workstreams that share one evaluation harness but **do not** block each other:

- **WS-1 — RAG-grounded Qwen** (Parts 1–7): knowledge bootstrap, context assembly, A–E comparison.
- **WS-2 — Object/tag/workflow/people intelligence** (additional requirement): typed read tools, relationship
  traversal, a demonstrated multi-step query.

WS-2 must not be implemented by giving Qwen SQL or direct table access. Both workstreams expose **typed tools**
whose calls are authorised by PPR and audited.

---

## 3. WS-1 — RAG-grounded Qwen

### 3.1 Knowledge model (before any indexing)

Every knowledge item carries: `knowledge_id`, `type`, `tenant`, `organisation` (nullable = tenant-shared),
`source_id`, `source_revision`, `source_hash`, `effective_from`, `validation_status`, `provenance`,
`index_version`.

Closed `type` vocabulary, with **authority rank** used by the prompt builder:

| type | rank | may the model treat it as a rule? |
|---|---|---|
| `authoritative_policy` | 1 | yes |
| `organisation_configuration` | 1 | yes |
| `document_procedure` | 2 | yes (process, not amounts) |
| `reference_material` | 3 | context only |
| `supplier_profile` / `customer_profile` | 3 | context only |
| `validated_example` | 4 | **no** — an example is not a rule |
| `historical_observation` | 5 | **no** |
| `human_correction` | 4 | no (it is a correction of one case) |
| `experimental_hypothesis` | 6 | **no**, and must be labelled as such in the prompt |

Rule: **rank 4–6 items may never be phrased as instructions** in the assembled prompt; they are quoted as
evidence. The prompt builder enforces this by construction (separate sections with different framing), not by
asking the model to be careful.

### 3.2 Bootstrap sources that legitimately exist

Discoverable in the repository today: field definitions and extraction rules (`documents/extract.js`,
`documents/claims.js`, docs), document procedures (`documents/*.md`), registry/jurisdiction vocabulary
(`regulators/vocabulary.json`, `registry.json`, `settings/jurisdiction.js`), tax-rate data (`tax/rates.js`),
and the verified fixtures **for other documents only**. Each must be classified and its provenance recorded.

Explicitly not legitimate: invented policies, model outputs, and the ground truth of the document being
evaluated. **Leakage control:** the bootstrap takes an `exclude_document_ids` set; the assembler additionally
refuses any context item whose `source_id` equals the document under evaluation. This is a hard filter with a
test, not a convention.

### 3.3 Bootstrap command

```
node scripts/rag-bootstrap.js --dsn <experimental pg> --tenant … --organisation … \
     --index-version <n> --exclude-doc acme-inv-1001 --dry-run
```

Steps: discover → classify → hash → canonical text → embed (BGE-M3, batched) → insert `rag.node` +
`rag.embedding` → verify dims/model identity → verify source→node traceability → write a bootstrap report.
Idempotent on `(index_version, node_id)`; a failed embedding **fails the command**, it is not skipped.

### 3.4 Context assembler

`documents/rag-context.js` (new), used by the benchmark only:

```
assemble({ document, claims_hint, room }) ->
  { system_prompt, system_hash, items: [{knowledge_id, type, rank, score, rank_in_list, source_ref}],
    user_payload, payload_hash, budget: {used, limit} }
```

- retrieval: query built from document type + identifiers + detected product/currency terms; top-k per
  category with a **per-type quota** (policy ≤ 3, procedure ≤ 2, examples ≤ 2, profiles ≤ 2);
- bounded budget (characters, default 6000) with deterministic truncation and an explicit
  `truncated: true` flag;
- retrieved text is wrapped as **data** (`<evidence type="…" authority="…">…</evidence>`), never as instruction;
- missing categories are reported (`missing: ["authoritative_policy", …]`) rather than silently empty.

### 3.5 Configurations A–E (identical documents, model, settings)

| id | prompt | purpose |
|---|---|---|
| A | current prompt, no RAG | baseline (reproduce M12 numbers) |
| B | + general document-processing knowledge | does procedure context help? |
| C | + organisation policies/configuration | does authority context help? |
| D | + supplier profiles and validated examples | does case context help or mislead? |
| E | + all, relevance-filtered under the budget | the realistic configuration |

Metrics per document and aggregate with sample size: header-field exactness, vendor/number/date/currency,
monetary source-text preservation, line-item P/R, false extractions, missing fields, provenance completeness,
JSON validity, output tokens, latency, context precision/recall, irrelevant-context inclusion, repeatability
(3 runs at temperature 0).

**Hypothesis to test, not assume:** more context improves headers and *degrades* line items (distraction). The
experiment must be able to report "RAG made it worse".

### 3.6 Acceptance criteria (WS-1)

1. Bootstrap indexes ≥ 5 knowledge types with provenance and hashes, on a disposable cluster, reproducibly.
2. Readiness probes show, per category, the retrieved item and rank — or "unavailable".
3. At least one invoice is processed with a **RAG-grounded** call whose assembled prompt, context IDs and raw
   response are inspectable and reproducible (prompt hash + seed fixed settings).
4. Leakage test fails the build if any item from the evaluated document appears in its own context.
5. A–E results reported per document; no aggregate that hides a per-document regression.
6. If RAG context does not improve extraction, the report says so and no default changes.

---

## 4. WS-2 — Object, tag, workflow and people intelligence

### 4.1 Model gaps to close first

1. **Object tags do not exist.** Proposal: `object_tags(object_id, namespace, tag, assigned_by, assigned_at,
   source)` plus `tag_definitions(namespace, tag, category, description, semantics, scope, defined_by)`.
   Categories: `descriptive | classification | workflow_state | responsibility | authorisation_hint`.
   `authorisation_hint` is **not** a permission — the definition says so and PPR remains the decider.
2. **Workflow read model** exists (`workflow_instances.steps`, `assigned_to`, `status`) but has no typed reader.
3. **People/roles** exist; responsibilities must be derived from `persons.role` + `person_scopes` + workflow
   assignment, and never inferred as approval authority.

### 4.2 Typed read tools (proposal, reusing existing naming style)

| proposed tool | returns | source |
|---|---|---|
| `find_objects` | id, type, status, name | `objects` |
| `get_object` | object + specs | `objects`, `object_specs` |
| `get_object_tags` | tag + definition + category | `object_tags`, `tag_definitions` |
| `find_objects_by_tag` | object ids | `object_tags` |
| `get_object_relations` | parents/children with relation_type | `object_relations` |
| `get_workflow` | status, current_step, steps, assigned_to | `workflow_instances` |
| `get_workflow_history` | amendments, approvals | `workflow_amendments` |
| `find_people` | name, role, active | `persons` (minimal fields only) |
| `get_responsibilities` | scopes + assignments | `person_scopes`, workflow assignment |

All `mode: "read"`, all tenant/organisation-scoped, all audited (`tool_calls` with actor, args hash, row counts,
never row contents). Writes (workflow transition, approval) stay on existing PPR commands — **no new write path**.

### 4.3 Multi-step demonstration (synthetic, labelled)

Because `objects` and `workflow_instances` are **empty**, the demonstration seeds a synthetic invoice object,
two tags with definitions, a workflow instance, a PO and a GRN relation, and two people — through the existing
write tools, marked `source: "m13-fixture"`. Then the agent performs:

```
invoice → object → tags (+definitions) → workflow state → responsible person → approver
        → related PO/GRN → Xdocs gap → vector RAG policy → evidence-grounded recommendation
```

Every step records the tool call, the rows returned (ids only), and the authorisation decision. The output is a
**recommendation**, never a transition.

### 4.4 Acceptance criteria (WS-2)

1. Every listed tool exists, is read-only, and rejects cross-tenant/cross-organisation access (tested with two
   orgs, one of which must see zero rows).
2. Tag meaning comes from `tag_definitions`, and a test proves an unknown tag is reported as *undefined*, not
   interpreted from its name.
3. A workflow query cannot transition state; a test asserts no write occurs.
4. The multi-step demonstration runs end to end on labelled synthetic data, with a tool-call audit trail.
5. No people field beyond name/role/active is exposed in the demonstration output.

---

## 5. Sequencing (each step shippable and reviewable)

| step | content | gate |
|---|---|---|
| **M13.0** | this document; no code | approval |
| **M13.1** | `rag-bootstrap.js` + knowledge classification + leakage filter | bootstrap report on disposable cluster |
| **M13.2** | readiness probes + `documents/rag-context.js` assembler with quotas/budget | assembled prompt for 4 invoices, hashes |
| **M13.3** | A–E experiment runner + report | per-document results, regression visible |
| **M13.4** | object/tag model migration + typed read tools + tests | isolation + audit tests |
| **M13.5** | multi-step demonstration on labelled fixtures | tool-call trace |
| **M13.6** | dashboard: readiness, context, prompt, comparison, tool-call viewer; browser test | screenshot/automation evidence |

M13.1–M13.3 do not depend on M13.4–M13.5. If either workstream slips, the other still delivers.

---

## 6. Risks and how they are handled

| risk | control |
|---|---|
| RAG context makes extraction **worse** (distraction) | A–E includes a no-RAG control; regressions reported per document |
| Leakage of the evaluated document's ground truth | `exclude_document_ids` + hard filter + failing test |
| A historical example becomes a "rule" | authority ranks; rank ≥ 4 cannot be framed as instruction |
| Small model ignores instructions | schema validation + raw output recorded; failures counted, not repaired |
| Tags mistaken for permissions | `authorisation_hint` category is inert; PPR decides; tested |
| Empty object tables producing a fake demo | synthetic fixtures labelled `m13-fixture`, reported as synthetic |
| Experimental prompt leaking into production | new module used only by the benchmark; v1 extractor untouched |
| Context budget blow-up on 8 GB machine | character budget + quotas; measured latency/token counts |

---

## 7. Explicit non-goals

- No fine-tuning of Qwen or BGE-M3; indexing is not training.
- No production activation of the RAG prompt, no change to extraction-v1 default, no ledger changes.
- No RRF/threshold tuning, no baseline edits.
- No new vector database, no second queue, no external inference.
- No agent autonomy over workflow transitions or accounting posts.
- No invented policies, suppliers, tags or people.

---

## 8. What the final report must contain (so it cannot be padded later)

Original prompt (verbatim) and its file/line; RAG status before/after; database inspection; knowledge items
discovered vs indexed vs retrieved vs **actually placed in the prompt**; BGE-M3 identity and dims; readiness
probe ranks; the **assembled prompt for each of the four invoices**; A–E numbers per document with sample size;
leakage test result; tool-call audit for the multi-step demo; latencies; full test results; and a list of
everything that stayed NOT_EVALUABLE, with the reason.

---

## 9. Recommendation

Authorise **M13.1 → M13.3 first**. They answer the question that matters ("does retrieved organisational
knowledge make a 0.5 B extractor better or worse?") with data, and they do not depend on the object model.
WS-2 should follow immediately after, because the object/workflow gap is a *product* gap, not an AI one: the
data model exists, the read interfaces do not.
