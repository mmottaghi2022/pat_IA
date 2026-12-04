# Mail Log in the dashboard — the loop is observable without a mail client

Branch `m12-p0a-isolation`. Read-only view. Nothing pushed or activated.

---

## 1. What was added

**Backend** — `GET /api/mail/log?limit=N` (max 200), authenticated by the existing session middleware, `SELECT` only:

```json
{"read_only": true,
 "totals": {"messages": 16, "inbound": 2, "outbound": 6, "unprocessed": 0},
 "by_classification": [{"classification":"unknown_sender","n":8},{"classification":"production_report","n":5},{"classification":"other","n":3}],
 "messages": [{"from_addr":"pat@pat.local","to_addr":"lee.park@pat.local","subject":"…","classification":"unknown_sender","processed":1,"snippet":"…"}]}
```

**Frontend** — a new **Mail Log** module in the existing dashboard (same React/Babel shell, no new framework):
polls every 5 s, shows a stale badge past 15 s, and renders received time, from, to, subject, classification,
processed/attachments and a 90-character body snippet. Pat's own messages are tinted, and the footer states that
nothing here can be edited or deleted.

## 2. Verified against the running service

```
GET /api/mail/log (bearer token) → 200
  read_only: true
  totals: 16 messages · 2 inbound · 6 from Pat · 0 unprocessed
  by classification: unknown_sender 8 · production_report 5 · other 3
GET /api/mail/log (no token)     → 401
```

The data is the real mailbox, including the test messages and Pat's replies.

## 3. Why this replaces Mail.app

Mail.app needed `APPEND` (with a literal), `STATUS`, `UID STORE`, `IDLE` and STARTTLS — a full IMAP implementation.
I attempted `APPEND` and it **broke the connection handler**, so I reverted it rather than ship a regression; the
server is back to the last working state (the eight commands Mail.app sends for *reading* all return OK).

The dashboard answers the actual need: **see every email, and what Pat did with it**, with no client-fidelity work
and no risk to the running system.

## 4. What the log already shows — two real defects

1. **Pat's outbound messages are classified `unknown_sender`** (8 of 16). Intake cannot match `pat@pat.local` to a
   person, so every reply Pat sends is logged as an unknown sender. It does not loop (the reply script only selects
   `to_addr LIKE 'intake@%'`), but it fills the log with noise that will hide genuine unknown senders.
2. **Non-ASCII subjects are mojibake**: `"Mail loop test â Pat speaking"`. No RFC 2047 encoding on send, no decoding
   on store.

## 5. Open items

- Give `pat@pat.local` an org-chart identity (or skip own-outbound in intake) so the classification is meaningful.
- RFC 2047 encode/decode headers.
- **mail → followup** and **workflow → mail notification** still do not exist.
- Presumption master data and the 20-cycle purchase→produce→sell→deliver run remain not started.
