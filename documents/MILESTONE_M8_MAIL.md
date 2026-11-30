# M8 — Local Mail: one catch-all mailbox, and Pat decides what it means

**Status: built.** SMTP + IMAP on loopback, SQLite-backed, intake running with the
backend. 12 tests over real sockets.

---

## 1. The decision that shaped everything

There is **one mailbox**. Nobody gets a workstation address, an `invoice@` alias, or
a folder per station. Every message — from anyone, to anyone — lands in the same
place, because the address of the *receiver* carries no information worth encoding.

Identity is the **sender's personal address** (`lee.park@pat.local`), resolved against
`persons.email`. The **workstation is not in the address**; it is named *inside* the
message, in the same line the paper form has always had:

```
Workstation: LASER-01
Date: 2026-12-01
Work order: WO-2026-0150
Item: SC-S1-100
Produced: 60
Scrapped: 1
Machine minutes: 700
Labour minutes: 1400
Operator: Lee Park
```

So Pat has to answer three questions, and it answers them in this order:

| # | Question | Source | If it cannot be answered |
|---|----------|--------|--------------------------|
| 1 | **Who is speaking?** | `persons.email` | `unknown_sender` — stored, acted on by nobody |
| 2 | **What are they saying?** | the body, parsed deterministically | `other` / `document` / `production_report` |
| 3 | **May they say it?** | `work_center_authority` | `not_authorised` — stored, refused, logged |

An address that is not in the org chart cannot book hours. That is the whole point of
one mailbox: authority is not something a mailbox confers, it is something the org
chart grants.

## 2. The org chart defines the summary and the signature

Two roles per station, and they must be different people:

```sql
work_center_authority (work_center_code, person_name, kind CHECK (kind IN ('reporter','validator')), ...)
```

- **reporter** — may submit a report for that station. `scripts/seed-org-mail.js`
  provisions the floor as it is actually staffed: Lee Park reports on all three
  stations, Tom Reyes validates them.
- **validator** — signs the day off. `validateReport()` refuses a validator who is not
  provisioned for that station, and refuses the case where the reporter is the
  validator (the seed script treats that as a configuration error, not a shortcut).

`summarise({date})` is therefore a *per-station* picture, because stations are what
people report on and what costs are absorbed in:

```json
{ "stations": [{ "work_center": "LASER-01", "reported": 1, "validated": 1,
                 "pending": 0, "rejected": 0, "units_produced": 60,
                 "machine_minutes": 700, "labor_minutes": 1400,
                 "validators": ["Tom Reyes"] }],
  "plant": { "stations_reporting": 1, "total_conversion_cost": "226333", "lines": [ ... ] },
  "awaiting_validation": 0, "complete": true }
```

`complete` is false while anything is pending: a day is not signed off because the
clock passed midnight, only because every report on it has a signature.

Plant totals are priced with `workcost.costOfScaledMinutes` — the same function the
work order uses — so the summary can never disagree with `actualCost()`. Money stays
in BigInt minor units until it is printed.

## 3. A claim is not a measurement

The pipeline is deliberately two-step:

```
SMTP → mail_messages → intake → mail_reports (pending_validation) → validator → booking → cost
```

Nothing is booked on arrival. `validateReport()` rebuilds the report text from the
stored fields, calls `production.ingestProductionReport()`, and only then writes
`booking_id` / `work_order_id` back onto the report. A rejected report keeps
`booking_id = NULL` forever.

Live check (2026-12-01, LASER-01, 60 units):

```
reporter signing his own claim → HTTP 403  "Lee Park is not a validator for LASER-01"
operations lead signing it     → validated · booking 697d898e… · 2,263.33 USD · 37.72 /unit
       700 min × 40/h               =   466.67
       1400 min × 25/h × 2 people   = 1,166.67
       (700+1400) min × 18/h        =   630.00
```

## 4. Refusals are evidence

`mail_intake_log` records every decision, including the ones that do nothing:

```
unknown_sender   auditor@elsewhere.test   → not in the org chart
not_authorised   sam.okafor@pat.local     → Sam Okafor is not provisioned to report on
                                            LASER-01 (reporters: Lee Park)
```

A control that leaves no trace cannot be audited. This is also why `mail_inbox`
exposes the log: "who tried what" is legitimate reading for Pat; *acting* on it is not.

## 5. Transport, stated honestly

- **SMTP** (`127.0.0.1:2525`): EHLO/HELO, MAIL FROM, RCPT TO (catch-all — every
  recipient is accepted), DATA, RSET, NOOP, QUIT. No AUTH, no TLS. It is loopback-only
  by construction; there is no internet-facing listener and no relay.
  `PARAM`/`SIZE` beyond the greeting, pipelining and DSN are not implemented.
- **IMAP** (`127.0.0.1:1143`, `pat`/`pat`): CAPABILITY, NOOP, LOGIN, LIST,
  SELECT/EXAMINE, FETCH (FLAGS, UID, RFC822.SIZE, ENVELOPE, BODY[]), SEARCH
  (ALL/UNSEEN), STORE +FLAGS, CLOSE, LOGOUT. Enough for Apple Mail or Thunderbird to
  open the mailbox and read. **Not** a general IMAP implementation: no UID FETCH, no
  IDLE, no APPEND, no MOVE, no per-folder mailboxes.
- Raw MIME is stored verbatim in `mail_messages.raw` (evidence); attachments are
  stored as BLOBs with their SHA-256 (`mail_attachments`).
- `PAT_MAIL=0` disables both listeners (tests do this); `PAT_SMTP_PORT` /
  `PAT_IMAP_PORT` move them.

## 6. Attachments go through the same harness

An attachment is not a special path. `processMessage()` calls
`pipeline.accept(buffer, {filename, mime}, {uploadedBy: "mail:" + sender.name})`, so:

- the document gets a House Secretary ID and the full conversion/validation/retention
  treatment described in `DOCUMENT_INGESTION.md`;
- `uploaded_by` is the **sender**, not `api` — custody follows the person who sent it;
- `mail_attachments.document_id` links the mail row to the document, so "which email
  brought this invoice" is answerable.

## 7. Files

| File | Role |
|------|------|
| `migrations/013_mail.sql` | `persons.email`, `work_center_authority`, `mail_messages`, `mail_attachments`, `mail_reports` |
| `migrations/014_mail_intake_log.sql` | `mail_intake_log` (split out so databases already at 013 pick it up) |
| `mail/server.js` | MIME parse, storage, SMTP server, IMAP server |
| `mail/intake.js` | sender/authority resolution, classification, validation gate, daily summary |
| `mail/index.js` | `start()` for both listeners |
| `scripts/seed-org-mail.js` | addresses + authority grants, idempotent |
| `scripts/mail-send.js` | put a message on the local SMTP server as a person |
| `tests/mail.test.js` | 12 tests over real sockets and real SMTP/IMAP transactions |

HTTP surface (`/api/ingest`): `GET /mail`, `GET /mail/log`, `GET /mail/summary`,
`GET /mail/:messageId`, `POST /mail/process`, `GET /mail/reports/:reportId`,
`POST /mail/reports/:reportId/validate`, `GET|POST /authority`.

Kernel tools: `mail_summary` (read), `mail_inbox` (read). There is deliberately **no
tool that validates a report** — the signature is a human act, and giving the agent
the ability to phone it in would defeat the control the whole milestone exists for.

## 8. What is not done yet

- No outbound mail. Pat does not send notifications; anything leaving the company must
  be a House Secretary `OUT-` register entry with a delivery receipt, not an SMTP send.
- No SPF/DKIM verification. On a loopback catch-all there is no upstream to distrust,
  but if a relay is ever introduced, `Authentication-Results` must be checked *before*
  the sender is resolved — otherwise a forged `From:` becomes an authority claim.
- No IMAP `IDLE`, so intake is triggered by SMTP arrival and `POST /mail/process`
  rather than by mailbox flags.
- Validators are named people, not roles. If Tom Reyes is on leave, the day is blocked
  — which is correct behaviour, and an escalation path is a policy decision, not a code
  one.
