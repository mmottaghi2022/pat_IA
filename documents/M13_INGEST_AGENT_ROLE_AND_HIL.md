# Pat_IA ingestion role, provider policy, and HIL routing — test bench

Branch `m12-p0a-isolation`. Test bench only. Nothing pushed or activated.

---

## 1. Role header, as it now stands

The agent's system prompt was rewritten to state **Pat_IA's role at this point in the pipeline**, not just a task:

```
You are Pat_IA — the document-understanding partner inside this organisation's ERP.
Your role at this point in the pipeline is INGESTION REVIEWER, and you are also the first stage of the
human-in-the-loop (HIL) triage:

  1. Read the extracted fields, line items and derived claims of ONE document.
  2. Judge whether they are internally consistent and complete enough to pass to indexing.
  3. If something is wrong or uncertain, say exactly what, and recommend review so a human HIL reviewer
     can resolve it. Never paper over a gap to make the document look clean.
  4. You do not extract, you do not decide accounting treatment, and you never approve payment.

- "accept" means the extraction is internally consistent, NOT that the invoice is payable.
- "review" means a human must look: state the single most important reason in rationale.
- "reject" means the document cannot be understood from this extraction at all.
- Never invent a supplier, amount, policy or approval rule. If a rule you need is absent, say the rule is absent.
```

## 2. Provider policy for this bench

- `PAT_AGENT_ON_INGEST` now defaults to **enabled** (`=0` disables), because this build is the test bench that
  exists to exercise and improve RAG. `.env.example` records both the default and the production caveat.
- The earlier "do not acquire the provider" instruction is superseded by this one; the reversal is recorded here
  rather than silently applied.
- Production deployments must set `PAT_AGENT_ON_INGEST=0` until the data-sharing decision is made.

## 3. HIL routing (implemented)

`ingest-agent.routeToHil(pat, input, result)` creates an append-only `document_failures` row whenever the analyst
is **not** confident:

| analyst outcome | routed | classification |
|---|---|---|
| `failed` (provider/parse error) | yes | `extraction_failure` |
| `review` | yes | `genuine_ambiguity` |
| `reject` | yes | `source_information_absent` |
| `accept` | no | — |

The record carries the prompt version, page count, model identity, summary, discrepancies, missing fields and
rationale, so a reviewer sees what the analyst saw.

## 4. Run 1 — correct extraction (v2): no HIL needed

| document | action | confidence | discrepancies | HIL |
|---|---|---|---|---|
| acme-inv-1001 | accept | high | 0 | none |
| acme-inv-1002-multipage | accept | high | 0 | none |
| bosch-inv-77120 | accept | high | 0 | none |
| continental-inv-20841 | accept | high | 0 | none |

The agent verified arithmetic rather than trusting the input: *"line item totals sum to subtotal ($925.00), and
subtotal plus tax ($74.00) equals total ($999.00)"*. Nothing was routed, and I will not manufacture a failure to
make the queue look busy.

## 5. Run 2 — a genuine defect (v1 extractor), routed and resolved

The v1 parser's real defect (garbage line items from the merged table block) was fed through the same path:

| document | action | discrepancies | HIL case |
|---|---|---|---|
| acme-inv-1001 | review | 3 | **#1** |
| acme-inv-1002-multipage | review | 4 | **#2** |
| bosch-inv-77120 | review | 3 | **#3** |
| continental-inv-20841 | review | 3 | **#4** |

Examples of what the analyst actually caught — these are arithmetic, not adjectives:

- *"Line item quantity (100) × unit_price (2.50) = 250.00, but subtotal is 925.00, which is inconsistent."*
- *"Vendor field 'Acme Metals Bill To: Pat Industries' mixes vendor name and bill-to party."*
- *"Line item 2 description ('Powder coat finish 160 Assembly labour 8') combines two distinct items."*
- *"Line item total (4 × 9.40 = 37.60) does not match extracted subtotal (1404.00) by a factor of ~37x."*

**HIL queue before resolution:** 4 rows, all `genuine_ambiguity`, `pending_review: 4`.

**Resolution (I acted as HIL reviewer, append-only):** every case reclassified to `table_or_layout_failure` with
the diagnosis taken from the analyst's own discrepancy and the correction:

> *"Root cause is the v1 per-line parser on Docling's merged item block. Resolution: re-extract with
> heuristic-v2 (arithmetic row segmentation), which recovers the true rows; v1 output is NOT accepted for
> indexing."*

Result: `pending_review: 0`, 4 rows with history length 1 each, and the **original** classification preserved.

## 6. Defect found in my own HIL bookkeeping

`diagnostics.patterns()` groups by the **original** `classification` column, so after resolution the queue still
shows `genuine_ambiguity: 4` even though the effective class is `table_or_layout_failure`. The effective state
lives only in `document_failure_history`. That is a reporting gap, not a data-loss bug — but the dashboard would
mislead an operator, so it needs fixing before the queue is trusted.

## 7. Tests and gaps

```
npm test → 698 tests, 604 pass, 0 fail (91 skipped, 3 todo)
```

`ingest-agent` still has **no unit tests of its own** (injected `chat`: happy path, unparseable, provider error,
HIL routing on/off). Recorded as the outstanding gap, not glossed.

## 8. What this does and does not prove

- **Proves:** the agent reads the supplied extraction, verifies arithmetic, refuses to accept garbage, routes
  cases to HIL with evidence, and HIL resolution is append-only.
- **Does not prove:** that the databases are populated. `objects`, `object_specs`, `object_relations` and
  `workflow_instances` are still **0**. The presumption master data and the 20-cycle
  purchase→produce→sell→deliver run have not started.
- **Does not change** the Phase 3C conclusion: most RAG failures are missing knowledge, and the approval policy is
  still absent.
