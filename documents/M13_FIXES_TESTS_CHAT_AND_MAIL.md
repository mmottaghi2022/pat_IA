# HIL dedupe, ingest-agent tests, PAT chat check, and the mail loop

Branch `m12-p0a-isolation`. Test bench. Nothing pushed or activated.

---

## 1. Fixed: HIL routing is now idempotent

`routeToHil` looks up an existing case for `(document_id, "ingest.review", VERSION)` before inserting. Re-processing
a document now returns the **same** failure id instead of multiplying queue entries — the defect recorded last
stage (`#1–#4`, `#6–#8`, `#9–#12` for the same four documents). A new analyser version is still a new case, which
is correct: the observation genuinely differs.

## 2. Tests: `tests/ingest-agent.test.js` — 8 pass, 0 fail

| test | pins |
|---|---|
| `PAT_AGENT_ON_INGEST=0` disables | no model call at all |
| enabled by default on the bench | the test-bench policy |
| claims carry `source_text` + `kind` | the payload bug that made the agent wrongly report unprovenanced claims |
| valid answer → `analysed` | happy path |
| unparseable output → `failed` | never an `accept` |
| provider exception → `failed` | never throws into ingestion |
| review/reject/failed route; accept does not | correct classifications |
| routing is idempotent | the fix in §1 |

```
node --test tests/ingest-agent.test.js → 8 tests, 8 pass
```

## 3. Your dashboard question: "I didn't see pat chats" — you were right, and the reason is data, not rendering

The chat feature **exists**: `GET/POST /api/pat/conversations` (`server.js:1703/1712`) and message inserts
(`server.js:1691`). But:

```
conversations 0 · messages 0      (before this stage)
```

**No conversation had ever been created**, so the dashboard had nothing to show. I had never exercised this path —
that is a real gap in my earlier "it works" reporting.

Exercised now, against the running service with a real session:

```
POST /api/pat/conversations {"persona_role":"accounting","persona_name":"Pat","thread_label":"INV-1001 review"}
→ HTTP 201, conversation_id bdd45fba-679a-4f1d-9860-4c849820865e
GET  /api/pat/conversations → returns it
conversations 1 · messages 0
```

So: the path works, the dashboard will now show one conversation — but **messages are still 0**, because creating a
conversation does not create a message. The chat is an empty thread until something posts into it. Populating it
requires the message endpoint the UI uses; I have not wired a producer for that, and I will not pretend a chat is
"done" on the strength of one empty conversation row.

## 4. Mail loop: partially executed, for real

Mail server is listening on `2525` (SMTP) and `1143` (IMAP). Sent a real message as a person:

```
node scripts/mail-send.js --from lee.park@pat.local --to intake@pat.local \
  --subject "INV-1001 question" --body "Hi Pat, did you receive invoice INV-1001 from Acme Metals?"
→ sent (70 bytes)
mail_messages 8 → 9 · mail_intake_log 5 → 6
```

So ingestion of an inbound mail is **verified**. What is **not** verified: the agent's *outbound* reply to that
person. The reply path (intake → decision → outbound message) has not been driven end-to-end by me, and "sit on the
mail server and reply as the recipient" would need that outbound leg plus a second inbound message from the person.

## 5. Still not done (unchanged and stated plainly)

- `objects`, `object_specs`, `object_relations`, `workflow_instances` remain **0** — presumption master data not
  seeded, 20-cycle purchase→produce→sell→deliver not started.
- No transaction has reached the core; the analyst agent is read-only by design.
- PAT chat has one empty conversation; no message producer wired.

## 6. Next, in order

1. Post a real message into the PAT conversation (the endpoint the UI uses) and confirm it renders — closing the
   "chats not visible" question with data rather than a row count.
2. Drive the outbound mail leg so the person→Pat→person loop is complete.
3. Kernel execution context + presumption master data, then the 20 cycles.
