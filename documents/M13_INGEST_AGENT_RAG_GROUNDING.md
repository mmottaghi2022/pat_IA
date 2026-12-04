# Ingestion agent: RAG grounding, and what "reach the core" still requires

Branch `m12-p0a-isolation`. Test bench. Nothing pushed or activated.

---

## 1. The gap you identified — confirmed, and now closed

`ingest-agent` was receiving **extraction only**: no organisational knowledge, even though the whole point of the
M13 design is that the model reviews a document *against* Pat_IA's rules. Phase 3C had tested RAG in a separate
question harness, **not inside ingestion** — so "have you tested the RAG output?" had the honest answer **no, not
in this path**. It does now.

### What changed

`analyse(input, { rag: { client, indexVersion } })` retrieves through `documents/rag-context.js` — the same path
as the rest of the platform: real bge-m3, PostgreSQL, `pat_app` role, RLS, authority-ranked framing, 6 000-char
budget. The retrieved knowledge is injected as **data**, while the **reviewer role and JSON contract stay ours**.

Per execution the result now carries:

```
rag: { items: [{ id, type, authority_rank, score, source }], truncated }
```

so every review can be traced to the exact knowledge that was or was not supplied.

## 2. Two defects of mine, found by running it

1. **Role replaced by the extraction prompt.** My first RAG wiring set `system = evidence.system`, which is the
   *extraction* role from `rag-context`. The agent then returned extraction JSON with **no `recommended_action`**
   — action `undefined` on all four documents. Fixed by keeping the reviewer prompt and appending the retrieved
   context as evidence (`context_text`, newly exposed by `rag-context`).
2. **Claims payload omitted `source_text`.** The agent dutifully reported "the claims lack source_text spans" —
   correct, because *I* had dropped the field when serialising the payload. Fixed: claims now travel with
   `source_text`, `kind` and `page`, which is what the provenance policy (rank 1) demands anyway.

Both were wiring bugs, not model failures — and both were invisible until the agent was given real knowledge.

## 3. Execution — 4 documents, real retrieval, real provider

| document | action | confidence | RAG items | HIL |
|---|---|---|---|---|
| acme-inv-1001 | review | medium | 9 | #9 |
| acme-inv-1002-multipage | review | medium | 9 | #10 |
| bosch-inv-77120 | review | medium | 9 | #11 |
| continental-inv-20841 | review | high | 9 | #12 |

Example retrieval (acme-inv-1001), authority-ranked and traced to source files:

```
document_procedure:row-segmentation@0.521      authoritative_policy:claim-provenance@0.405
document_procedure:purchase-three-way-match@0.514   authoritative_policy:money-exact-decimal@0.387
document_procedure:vendor-boundary@0.473       organisation_configuration:jurisdiction-bases@0.364
reference_material:tax-rates-are-data@0.438    organisation_configuration:workflow-steps@0.361
```

The agent used the knowledge rather than reciting it: for Bosch it noted *"claims have provenance. No purchase
order or goods receipt references are extracted"* — the three-way-match procedure is what makes that a finding.

**It is conservative by design**: all four were routed to `review` rather than `accept`, because none of them
carries a PO or goods-receipt reference. That is correct behaviour for an invoice that cannot yet be matched, and
it is exactly the HIL case the platform wants.

## 4. New defect found: HIL routing is not idempotent

Every ingestion run creates **new** `document_failures` rows (`#1–#4`, then `#6–#8`, then `#9–#12`). Re-processing
the same document therefore duplicates its HIL queue entries. The diagnostics mechanism is append-only by design,
but routing needs a dedupe key — `(document_id, requirement_id, processing_version)` — so a re-run updates rather
than multiplies. Not fixed yet; recorded.

## 5. "Let the transaction reach the core and the system must run as real"

This is **not** satisfied by the ingestion agent, and it should not be: the agent is read-only on purpose. Making
transactions reach the core means executing the kernel write tools with a real PPR context:

| capability | status |
|---|---|
| read-only ingestion review with RAG | **working** (this report) |
| writes through kernel tools (`create_object`, `create_party`, `create_relation`) | **available, not yet executed by me** |
| `record_invoice` / `record_payment` / `record_production_report` / `start_workflow` reaching the ledger | **available, not yet exercised end-to-end** |
| presumption master data (objects, specs, relations, stock) | **not started** — still 0 rows |
| 20-cycle purchase→produce→sell→deliver | **not started** |

So the honest status is: the **document** side now runs for real with RAG; the **transaction** side has not been
driven yet. It requires the kernel execution context (actor + scopes + audit), which is the next piece of work —
and it is the prerequisite for "the system must run as real", not something the analyst agent can do.

## 6. Tests

```
npm test → 698 tests, 604 pass, 0 fail (91 skipped, 3 todo)
```

`ingest-agent` still has no unit tests of its own — now with three concrete behaviours worth pinning: RAG present
vs absent, role preserved when evidence exists, and claims payload completeness.

## 7. Next, in order

1. HIL routing dedupe key (small, prevents queue inflation).
2. Unit tests for the three behaviours above.
3. Kernel execution context + presumption master data, then the 20-cycle run — the first time a transaction
   reaches the core.
4. Re-measure RAG on the populated world.
