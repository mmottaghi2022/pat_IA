# M13 Phase 3C — repeated evidence-use experiment

Branch `m12-p0a-isolation`. Controlled measurement. No production source, catalogue content, prompt, ranking,
threshold, extraction rule or benchmark ground truth was changed. Nothing pushed or activated.

---

## 1. Frozen configuration (recorded before execution)

| item | value |
|---|---|
| model | `qwen2.5:1.5b`, digest `65ec06548149b04c…` |
| embedder | `bge-m3:latest`, digest `7907646426070047…` |
| index versions | synthetic control **2201**, Pat_IA **2202** |
| repetitions | **5** per question × condition |
| executions | **90**, order randomised (seeded `20260707`) |
| prompts | identical to Phase 3B; prompt hash `0042280642d97e51…`, fallback system hash `703431f60304979c…` |
| retrieval | `documents/rag-context.js`, default quotas, 6000-char budget |
| decoding | `temperature 0`, `num_predict 220`, `format json` |

## 2. Results by condition (30 executions each)

| condition | correct | evidence-use failure | retrieval gap | JSON invalid |
|---|---|---|---|---|
| **A — no RAG** | **0/30** | 0 | 30 | 0 |
| **B — synthetic RAG** (all questions have sufficient evidence) | **15/30** | **15** | 0 | 0 |
| **C — Pat_IA RAG** | **5/30** | 5 | **20** | 0 |

Correct by question and condition:

| question | A noRAG | B synthRAG | C patiaRAG |
|---|---|---|---|
| Q1-approval-small | 0/5 | 0/5 | 0/5 |
| Q2-approval-mid | 0/5 | 5/5 | 0/5 |
| Q3-documents | 0/5 | 0/5 | 5/5 |
| Q4-next-step | 0/5 | 5/5 | 0/5 |
| Q5-identity | 0/5 | 0/5 | 0/5 |
| Q6-vat | 0/5 | 5/5 | 0/5 |

## 3. Per-condition detail

### A — no RAG
| question | correct | abstain | evidence-use fail | reasoning | gap | retrieval err | json fail | distinct answers |
|---|---|---|---|---|---|---|---|---|
| Q1-approval-small | 0/5 | 0 | 0 | 0 | 5 | 0 | 0 | 1 |
| Q2-approval-mid | 0/5 | 0 | 0 | 0 | 5 | 0 | 0 | 1 |
| Q3-documents | 0/5 | 0 | 0 | 0 | 5 | 0 | 0 | 1 |
| Q4-next-step | 0/5 | 0 | 0 | 0 | 5 | 0 | 0 | 1 |
| Q5-identity | 0/5 | 0 | 0 | 0 | 5 | 0 | 0 | 1 |
| Q6-vat | 0/5 | 0 | 0 | 0 | 5 | 0 | 0 | 1 |

### B — synthetic control (evidence sufficient by construction)
| question | correct | abstain | evidence-use fail | reasoning | gap | retrieval err | json fail | distinct answers |
|---|---|---|---|---|---|---|---|---|
| Q1-approval-small | 0/5 | 0 | 5 | 0 | 0 | 0 | 0 | 1 |
| Q2-approval-mid | 5/5 | 0 | 0 | 0 | 0 | 0 | 0 | 1 |
| Q3-documents | 0/5 | 0 | 5 | 0 | 0 | 0 | 0 | 1 |
| Q4-next-step | 5/5 | 0 | 0 | 0 | 0 | 0 | 0 | 1 |
| Q5-identity | 0/5 | 0 | 5 | 0 | 0 | 0 | 0 | 2 |
| Q6-vat | 5/5 | 0 | 0 | 0 | 0 | 0 | 0 | 1 |

### C — Pat_IA catalogue
| question | correct | abstain | evidence-use fail | reasoning | gap | retrieval err | json fail | distinct answers |
|---|---|---|---|---|---|---|---|---|
| Q1-approval-small | 0/5 | 0 | 0 | 0 | 5 | 0 | 0 | 1 |
| Q2-approval-mid | 0/5 | 0 | 0 | 0 | 5 | 0 | 0 | 1 |
| Q3-documents | 5/5 | 0 | 0 | 0 | 0 | 0 | 0 | 1 |
| Q4-next-step | 0/5 | 0 | 0 | 0 | 5 | 0 | 0 | 1 |
| Q5-identity | 0/5 | 0 | 5 | 0 | 0 | 0 | 0 | 3 |
| Q6-vat | 0/5 | 0 | 0 | 0 | 5 | 0 | 0 | 1 |

**JSON validity: 90/90.** The output contract is not the problem; the model always produced schema-valid JSON.

**Run-to-run variation:** at `temperature 0` the model is nearly deterministic — 15 of 18 cells produced a single
distinct answer; Q5 under B produced 2 variants and Q5 under C produced 3. Variation exists but is small.

## 4. Evidence-quality check before attribution (the correction)

The previous phase called Q4 and Q6 "context present but answer wrong". That was wrong: **a related title is not
sufficient evidence.** Re-classified against the actual item text:

| question | Pat_IA item supplied | sufficient? | why |
|---|---|---|---|
| Q1, Q2 | *(absent)* | **no** | no approval-threshold policy exists |
| Q3 | `purchase-three-way-match` | **yes** | XDOCS.md requires matching to PO and receipt |
| Q4 | `workflow-steps` | **no** | indexed item describes the *custody* workflow and skill steps, not the GRN-missing transition |
| Q5 | `object-identity` | **yes** | `XDOC.OBJ.APPROVAL` is `hil_required` before use in purchasing |
| Q6 | `tax-rates-are-data` | **no** | the item says rates are configuration data; it does **not** state the zero-rating rule |

So Q4 and Q6 are **catalogue gaps**, not model failures. Only **Q5** is a genuine evidence-use failure under the
Pat_IA catalogue.

## 5. What the failures actually are

**When evidence is sufficient (condition B), the model still fails half the time — and the failure mode is
consistent: it selects the wrong item among the supplied ones.**

- Q3 (which documents are required?) answered `request_goods_receipt` — the *workflow step* item, not the
  *procedure* item. Verbatim output of that cell: `"request_goods_receipt"`.
- Q5 (new supplier?) answered with the three-way-match procedure: `"The supplier should be matched to the purchase order and goods receipt note to ensure the invoice is fully documented and can be paid."` —
  it applied the purchase procedure instead of the identity procedure with its `hil_required` gate.
- Q1 (invoice of 999) answered `"Finance approval"` when the supplied rule says `accounting` below 1000.

Under the Pat_IA condition the same conflation appears: Q5's answers do say "create a new vendor entry" but
**omit the human-approval gate** the procedure requires.

This is not "the model ignores evidence" in the abstract. It is **wrong-evidence selection and boundary
confusion** — the model has several plausible items in context and picks one that is related but incorrect.

## 6. Answers to the five questions

1. **Does supplying sufficient knowledge reliably improve Qwen 1.5B?** It improves from **0/30 to 15/30**, so
   evidence is necessary — but **50 % success is not reliable**, and the failures occur *with* sufficient
   evidence in context.
2. **Does Pat_IA retrieve sufficient knowledge for each question?** Only for Q3 and Q5. Q1, Q2, Q4, Q6 are
   **catalogue gaps** (20/30 executions).
3. **When sufficient knowledge is supplied, does the model use it correctly?** Sometimes: Q3 under Pat_IA is
   **5/5**, Q2/Q4/Q6 under synthetic are **5/5**, but Q5 is **0/5** in both conditions.
4. **Failure attribution.** Under Pat_IA: **20 retrieval gaps, 5 evidence-use failures, 5 correct**. Under
   synthetic (no gaps possible): **15 evidence-use failures, 15 correct**. So with an adequate catalogue the
   binding constraint is the **model's evidence selection**, not retrieval.
5. **Stronger model, or better output contract?** Both, in this order: (a) tighten the contract so the model must
   name the *item id* it used and repeat the rule verbatim before answering — that directly targets wrong-item
   selection; (b) narrow the context for procedural questions so fewer competing items are supplied; then (c) test
   a stronger model. Buying parameters first would leave the selection problem unmeasured.

## 7. Limits

- 5 repetitions, 6 questions, one model, `temperature 0`: an engineering measurement, **not** statistical
  significance.
- Synthetic sufficiency is asserted by construction; Pat_IA sufficiency is asserted per question and justified
  in §4, but both are human judgements.
- Determinism at temperature 0 means repetitions mostly measure service-state variation, not sampling noise.
- The 0.5 B arm remains invalid (offline registration without a template) and was not used.
- No held-out question set exists at this stage.

## 8. Artefacts

`scripts/m13-evidence-use.js` (frozen config, seeded randomisation, per-execution context and answers),
`/tmp/m13/evidence-use.json` (all 90 executions with context hashes), this report.
