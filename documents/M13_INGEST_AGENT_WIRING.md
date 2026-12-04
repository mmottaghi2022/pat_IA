# Wiring the existing pat agent into ingestion

Branch `m12-p0a-isolation`. Integration only: no extraction, claim, ledger, RAG or model change. Nothing pushed
or activated.

---

## 1. What was wired, and what was deliberately not built

The pat agent already exists — `pat-ai.js` resolves a configured provider and exposes `chat()` and
`buildSystemPrompt()`; it is the same model that talks to the copilot. This change **wires that existing agent
into the ingestion path** instead of creating a second LLM integration.

- New: `documents/ingest-agent.js` — a thin analyst around `pat-ai.js`.
- New call site: `documents/pipeline.js`, immediately after the claims bundle is durable and before the indexing
  job is enqueued.
- No new provider, no new key, no second HTTP client, no prompt framework.

## 2. What the agent is allowed to do

| allowed | forbidden |
|---|---|
| read the extracted fields, line items and claims | post to the ledger |
| return `summary`, `discrepancies`, `missing_fields`, `recommended_action`, `confidence` | change the extraction or the claims |
| be recorded in `document_audit` | approve or reject a document |
| fail without stopping ingestion | invent a value, supplier or policy |

The prompt states it explicitly: *"accept" means the extraction is internally consistent, NOT that the invoice is
payable.*

## 3. Guard, and why it is off by default

```
PAT_AGENT_ON_INGEST=1      # enable
PAT_AGENT_MODEL=...        # optional model override
```

Default **off**. Enabling it sends the document's extracted view to the agent's provider on **every**
ingestion. The platform's own written rule is *"nothing leaves the machine at runtime"*, so switching that on is
a deliberate act, not a default. One environment variable turns it on.

Failure is non-fatal: no provider, no network, unparseable output or an exception all produce a `skipped`/
`failed` result recorded in the audit, and ingestion continues. `state` is one of `analysed | skipped | failed`.

## 4. Verified against the real provider — actually executed

Using the existing fixture (`acme-inv-1001`, v2 extraction, 6 claims):

| check | result |
|---|---|
| flag off | `{"state":"skipped","reason":"PAT_AGENT_ON_INGEST is not 1"}` |
| flag on | `{"state":"analysed", ..., "ms":5067}` |
| summary | *"Line item totals sum to subtotal ($925.00), and subtotal plus tax ($74.00) equals total ($999.00)."* |
| discrepancies | `[]` |
| recommended_action | `accept`, confidence `high` |

The arithmetic claim is **correct** (925.00 + 74.00 = 999.00, and 400 + 400 + 125 = 925), so the agent read the
supplied extraction rather than inventing one.

## 5. Test results

```
npm test → 698 tests, 604 pass, 0 fail (91 skipped, 3 todo)
```

No existing test changed. The new module is exercised by a direct run (above); it has no unit test of its own
yet — that is the honest gap, and it is deliberate: the interesting behaviours (unparseable output, provider
error, no flag) are cheap to test with an injected `chat`, and should be committed with them rather than after.

## 6. What this does NOT do

- It does not make the databases "filled": `objects`, `object_specs`, `object_relations` and
  `workflow_instances` are still **0 rows**. The presumption seeding + 20-cycle purchase→produce→sell→deliver
  run is a separate stage and has not started.
- It does not change what the RAG catalogue contains, so the Phase 3C findings stand unchanged.
- It does not run the agent in production — the flag is off.

## 7. Next

1. Unit tests for `ingest-agent` with an injected `chat` (happy path, unparseable, provider error, flag off).
2. Presumption master data (parties, objects, specs, relations) seeded through the kernel tools, idempotent and
   labelled `presumption`.
3. The 20-cycle purchase→produce→sell→deliver run with per-cycle ledger balance and stock conservation checks.
4. Only then re-measure RAG against a populated world.
