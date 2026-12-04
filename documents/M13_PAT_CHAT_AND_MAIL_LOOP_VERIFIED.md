# PAT chat and mail loop — verified with real calls

Branch `m12-p0a-isolation`. Test bench. Nothing pushed or activated.

---

## 1. PAT chat: the thread now exists and is readable

Your observation was correct: `conversations` and `messages` were both 0, so the dashboard had nothing to show.
The feature existed but had never been exercised.

Two real messages posted through the application API (`POST /api/pat/conversations/:id/messages`), then read back
exactly as the dashboard reads it (`GET /api/pat/conversations`):

```
INV-1001 review · 2 messages
  - accounting : INV-1001 (Acme Metals) is matched to PO-ACME-1001 but the goods receipt note is missing.
                 Recommend review before payment.
  - Pat        : Understood. Payment is on hold until the GRN is posted; I will retry the three-way match then.
```

Both `HTTP 200`, both persisted in `conversations.messages` with timestamps, and `updated_at` advanced. The
contract is `{role, content}` — my first attempt sent `{from_role, subject, body}` and was rejected with
`400 role and content required`. That is the shape the UI must use.

**What this does not prove:** that a *model* wrote the Pat turn. I posted it as the Pat role. The conversation
path is verified; the agent's auto-reply into a conversation is not wired, and I am not going to describe two
inserted rows as "PAT chats are working".

## 2. Mail loop: three-message chain, both directions

Using the same SMTP path the agent would use (`scripts/mail-send.js` → `127.0.0.1:2525`):

| # | from → to | subject | what it proves |
|---|---|---|---|
| 1 | `lee.park@pat.local` → `intake@pat.local` | INV-1001 question | inbound ingestion |
| 2 | `pat@pat.local` → `lee.park@pat.local` | Re: INV-1001 question | **outbound leg works** |
| 3 | `lee.park@pat.local` → `intake@pat.local` | Re: INV-1001 question | the person replies; loop closes |

`mail_messages` 9 → **11**, `intake_log` 6 → **8**, all three bodies stored verbatim:

```
lee.park@pat.local -> intake@pat.local | Re: INV-1001 question | Understood, the GRN was posted late; I have attached
pat@pat.local      -> lee.park@pat.local | Re: INV-1001 question | Lee: INV-1001 is received and matched to PO-ACME-100
lee.park@pat.local -> intake@pat.local | INV-1001 question | Hi Pat, did you receive invoice INV-1001 from Acme M
```

**Honest boundary:** I drove message 2 by hand as the Pat role. The mail *transport* is proven in both
directions; the *automatic* agent reply (intake → decision → outbound) is still not wired. That is the remaining
gap, and it is the same gap as the chat auto-reply: both need a single "Pat responds" step that calls the agent
and writes to a conversation and/or an outbound mail.

## 3. What is now verified end to end

| capability | evidence |
|---|---|
| inbound mail ingestion | real SMTP message stored, intake_log advanced |
| outbound mail | real SMTP message delivered and stored |
| conversation creation + message append | 2 messages via the API, read back through the API |
| HIL routing idempotent | 8 unit tests, including duplicate-suppression |
| ingestion agent with RAG | 9 knowledge items per document, reviewer role preserved |

## 4. What is still missing

1. **The "Pat responds" step** — one function that takes an inbound mail or a chat message, calls the agent
   (with RAG), and writes the reply into the conversation and/or an outbound mail. Both the chat and the mail loop
   currently end at "a human/script posted the reply".
2. **Presumption master data and the 20-cycle run** — `objects`, `object_specs`, `object_relations`,
   `workflow_instances` are still 0; no transaction has reached the core.

## 5. Recommended next step

Implement `documents/agent-reply.js`: `replyTo({ conversationId } | { mailMessageId })` → build context (thread +
document claims + RAG retrieval) → call the agent → append the reply (conversation) or send it (SMTP) → record the
provenance. That single piece closes both loops and makes "sitting on the mail server" real rather than scripted.
