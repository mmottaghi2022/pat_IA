# M13 Phase 3B — synthetic control knowledge vs the Pat_IA catalogue

Branch `m12-p0a-isolation`. Controlled experiment only. **No production source touched, no benchmark ground
truth changed, no model changed, nothing activated or pushed.**

The question you raised: is the failure the **vector DB / prompt**, or the **model**? This separates them by
running the same questions three ways: no retrieval, retrieval from a **clearly labelled synthetic control
catalogue**, and retrieval from **Pat_IA's own catalogue**.

---

## 1. Design

| | |
|---|---|
| Synthetic control | `tests/fixtures/m13/synthetic-knowledge.json` — 8 items, marked `synthetic: true`, `validation_status: synthetic_control`, source path `SYNTHETIC CONTROL (generated)`. **Never indexed into a Pat_IA source.** |
| Pat_IA catalogue | the 12 real items from `rag-bootstrap.discover()` (policies, procedures, configuration, reference) |
| Retrieval | `documents/rag-context.js` — real bge-m3 (1024-d, L2), PostgreSQL under `pat_app`, RLS active, index versions 2201 (synthetic) and 2202 (Pat_IA) |
| Configurations | `noRAG` (question only) · `synthRAG` · `patiaRAG` |
| Models | `qwen2.5:1.5b` (registered) and `qwen05:local` (0.5 B restored offline from its blob) |
| Questions | 6 knowledge-required questions; 4 are answerable from the Pat_IA catalogue, 2 (approval) are not |
| Scoring | does the answer contain the expected policy fact; separately, **was the expected knowledge item actually in the context** |

Note the synthetic pack deliberately *contains* the approval thresholds that Pat_IA does not have. That is the
point: it is a capability control, not a proposal for a real policy.

---

## 2. Results — `qwen2.5:1.5b`

| question | noRAG | synthRAG | patiaRAG |
|---|---|---|---|
| Q1-approval-small | ❌ gap | ❌ ctx✓ | ❌ gap |
| Q2-approval-mid | ❌ gap | ✅ ctx✓ | ❌ gap |
| Q3-documents | ❌ gap | ❌ ctx✓ | ✅ ctx✓ |
| Q4-next-step | ❌ gap | ✅ ctx✓ | ❌ ctx✓ |
| Q5-identity | ❌ gap | ❌ ctx✓ | ❌ ctx✓ |
| Q6-vat | ❌ gap | ✅ ctx✓ | ❌ ctx✓ |

**noRAG 0/6 · synthRAG 3/6 · patiaRAG 1/6 · json valid 18/18**

### Retrieval succeeded, the answer still failed — the important split

| Q1-approval-small | synthRAG | yes | no | Finance |
| Q1-approval-small | patiaRAG | NO (gap) | no | The approval rule for a supplier invoice of 999.00 EUR is the New Obje |
| Q2-approval-mid | synthRAG | yes | yes | Finance |
| Q2-approval-mid | patiaRAG | NO (gap) | no | The vendor must approve a supplier invoice of 5417.28 EUR. |
| Q3-documents | synthRAG | yes | no | request_goods_receipt |
| Q3-documents | patiaRAG | yes | yes | Purchase Order (XDOC.PO), Goods Receipt (WRDOC.GRN), and Vendor Invoic |
| Q4-next-step | synthRAG | yes | yes | request_goods_receipt |
| Q4-next-step | patiaRAG | yes | no | match invoice to PO and receipt |
| Q5-identity | synthRAG | yes | no | The supplier should be matched to the corresponding purchase order and |
| Q5-identity | patiaRAG | yes | no | The supplier should be matched to the existing records or added to the |
| Q6-vat | synthRAG | yes | yes | zero |
| Q6-vat | patiaRAG | yes | no | The VAT treatment applicable to an EU cross-border supply with a valid |

This is the distinction that matters: for several rows the correct knowledge item **was in the context** and the
model still answered wrongly. Retrieval is not the only defect.

## 3. Results — `qwen05:local` — INVALID, not a result

| question | noRAG | synthRAG | patiaRAG |
|---|---|---|---|
| Q1-approval-small | ❌ gap | ❌ ctx✓ | ❌ gap |
| Q2-approval-mid | ❌ gap | ❌ ctx✓ | ❌ gap |
| Q3-documents | ❌ gap | ❌ ctx✓ | ❌ ctx✓ |
| Q4-next-step | ❌ gap | ❌ ctx✓ | ❌ ctx✓ |
| Q5-identity | ❌ gap | ❌ ctx✓ | ❌ ctx✓ |
| Q6-vat | ❌ gap | ❌ ctx✓ | ❌ ctx✓ |

**noRAG 0/6 · synthRAG 0/6 · patiaRAG 0/6 · json valid 0/18**

Every call returned in 2–5 ms with non-JSON output. This model was re-registered offline from its weight blob
after the store lost the manifest, and the resulting model has **no prompt template** — it is degenerate. These
numbers must be read as `INVALID_MODEL_REGISTRATION`, **not** as "0.5 B cannot do it". Re-pulling
`qwen2.5:0.5b` properly is the only way to get a 0.5 B baseline.

## 4. What this says about your two concerns

**The vector DB is a real ceiling — but not the only one.**

- With the synthetic catalogue, retrieval put the right item in context in **5 of 6** questions, and the 1.5 B
  answered **3/6** correctly (vs **0/6** without retrieval). So the retrieval path works and knowledge helps.
- With the Pat_IA catalogue, the two **approval** questions show `NO (gap)`: the item genuinely does not exist,
  so those failures are `RETRIEVAL_GAP`, not model failures.
- But `Q4-next-step`, `Q5-identity` and `Q6-vat` had the correct item in context under `patiaRAG` and the model
  still got them wrong. **Retrieval present ≠ answer used.** The 1.5 B does not reliably ground its answer in
  the evidence it is handed.

**The prompt is adequate but not sufficient.** The same system prompt produced 0/6 without evidence and 3/6
with it, so the prompt can carry retrieved rules; it cannot make a 1.5 B model reason over them reliably.

## 5. Limits

- n = 1 per cell, 6 questions: a signal, not a measurement.
- Synthetic knowledge is invented; it proves model capability, never that Pat_IA has the knowledge.
- The 0.5 B arm is invalid (template loss), so no small-model comparison exists yet.
- No repetitions, no held-out set, no variance estimate.

## 6. Next, in order

1. Re-pull `qwen2.5:0.5b` properly so the 0.5 B baseline is real (template intact).
2. Repeat this experiment with 3–5 repetitions per cell before drawing conclusions about the 1.5 B.
3. Only then M13.8 acquisition — with the caveat that the acquisition tool does not exist yet, and that a model
   which ignores evidence it was given will not be rescued by a better retrieval loop.
