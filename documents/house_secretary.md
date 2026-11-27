# House Secretary — scope & design

The house secretary is Pat's **front office**: the single custodian of every document
that enters or leaves the house. It gives each one an identity, keeps the original and
its ingested dataset together, routes it to the right desk, and traces every action it
takes.

It is **not** an accountant, an approver, or an ERP. It never posts, never approves a
payment, and never alters evidence.

```
        incoming corridor                         outgoing corridor
   scan · email · API · watched folder      invoice sent · PO issued · letter
                 │                                        │
                 ▼                                        ▼
        ┌──────────────────────────────────────────────────────┐
        │                 HOUSE SECRETARY                      │
        │  identify → custody → classify → route → link → trace │
        └───────┬─────────────────────┬────────────────────────┘
                │                     │
        ┌───────▼────────┐    ┌───────▼─────────┐
        │ documents      │    │ Xdocs           │
        │ original +     │    │ Adoc / wrdoc /  │
        │ docling json + │    │ Xdoc (typed,    │
        │ markdown +     │    │ validated,      │
        │ extraction     │    │ workflow-bound) │
        └────────────────┘    └─────────────────┘
```

## 1. What it owns, and what it must never do

| Owns | Never does |
|---|---|
Receipt identity (the register ID) | Post a ledger entry |
Physical custody of the original + ingested dataset | Approve, sign, or authorise anything |
Routing to a person, a department, or the company | Correct or "clean" extracted data |
Linking a document to the Xdoc it produced | Delete evidence or renumber an ID |
The immutable trace of its own actions | Decide an accounting treatment |

**Rule of thumb:** the secretary may *move* and *record*. It may not *decide* on money.

## 2. Corridors

| Corridor | Meaning | Direction of identity |
|---|---|---|
| `in` | Arrived at the house from outside (or from another internal desk) | from whom → to whom → when |
| `out` | Left the house: issued by us | department → person → date → place |
| `internal` | Desk-to-desk memo with no external party | from → to → when (same grammar as `in`) |

Every document in the `in` and `out` corridors **must** have a secretary ID before it
can be stored. A CAD file attached to a scooter in the attachment section is not
correspondence and does not receive one.

## 3. The ID

Two grammars, one shape: `PREFIX-FROM-TO-DATE-SEQ[-CHECK]`.

```
in      IN-<FROM>-<TO>-<YYYYMMDD>-<NNN>[-CC]       IN-ACME-CEO-20260304-001-7F
out     OUT-<DEPT>-<PERSON>-<YYYYMMDD>-<NNN>[-CC]  OUT-FIN-PN-20260306-014-3B
internal INT-<FROM>-<TO>-<YYYYMMDD>-<NNN>[-CC]     INT-WH-PROC-20260306-002-91
```

**FROM** — the counterparty. For an external party: the `core.parties` short code
(`ACME`). For an internal origin: the org code (`WH`). Derived from the name =
uppercase, letters/digits only, 3–8 chars, plus a 2-char collision suffix if two
parties normalise the same (`ACME`, `ACMX01`).

**TO** — the addressee, resolved against the **organisational chart**:

| Addressee | Token | Resolved from |
|---|---|---|
| a person | `PN` (Priya Nair), `AM`, `INK`, `JL` | `core.org_nodes.person` → code |
| a department | `FIN`, `OPS`, `WH`, `PROD`, `PROC`, `IT` | `core.org_nodes.department` → code |
| the company itself | `PAT` | the company org node `CO:PAT` |

So a document addressed to the CEO tags `CEO` in the ID — the ID itself tells you where
it belongs without opening anything:

```
IN-ACME-CEO-20260304-001      a document from Acme, addressed to the CEO, arrived 4 Mar
IN-ACME-FIN-20260304-002      …addressed to Finance
IN-ACME-PAT-20260304-003      …addressed to the company in general
OUT-FIN-PN-20260306-014       issued by Finance, by Priya Nair, on 6 Mar
```

**DATE** — arrival date for `in` (not the document's own date, which lives in the
extraction), issue date for `out`. `YYYYMMDD`, in the configured `HS_TZ`.

**SEQ** — daily sequence per corridor, zero-padded to 3 (grows to 4 past 999).
Allocated inside a transaction with `UNIQUE(corridor, date, seq)`; a collision retries,
it never reuses a number.

**CHECK** — optional 2-char checksum over the preceding tokens, so a mistyped ID from a
phone call is detectable. Also lets anyone validate an ID without a database.

**The ID is immutable. The Xdoc is a TAG, added after ingestion — never an ID rewrite.**

> **Decision 1 — RESOLVED: immutable.** An ID gets printed on the paper, quoted in an
> email, indexed in a register and written on a cheque stub. Appending to it later would
> give one document two identities and break every earlier reference — the same mistake
> as mutating a ledger row.
>
> Every object in Pat carries a tag; a document is no different. After ingestion the
> secretary tags it (see §3b). Display form: `IN-ACME-CEO-20260304-001 ▸ AP-INV-2026-0007`.

### 3b. The Xdoc is a tag on the document

After the ingestion process finishes, the document is tagged — the ID string never
changes:

```json
{
  "hs_id": "IN-ACME-CEO-20260304-001",
  "tags": {
    "xdoc":    "ADOC.PUR.INVOICE",
    "xdoc_no": "AP-INV-2026-0007",
    "event":   "vendor_invoice",
    "party":   "Acme Metals",
    "desk":    "FIN"
  }
}
```

Tags live in the same three places the system already uses for tagging:

| Where | Field | Carries |
|---|---|---|
| Attachment section | `documents.tags` (new JSON column, same shape as the operations envelope) | `xdoc`, `xdoc_no`, `hs_id`, classification |
| Secretary register | `hs_register.tags` | the same set, plus `desk` |
| Ledger | `ledger.entries.tags` + `ledger.events.source_ref` | when the Xdoc posts |

**Tagging is additive and versioned.** A re-tag (wrong Adoc, corrected number) appends a
new `xdoc_tagged` trace event with `tag_version = n`; it never rewrites the previous tag.
Every object keeps the full tag history, exactly like `pat_traces`.

## 4. Prerequisite: codes on the org chart

The ID derives tokens from the org chart, so stable codes must exist (they do not yet):

```sql
ALTER TABLE core.org_nodes ADD COLUMN code TEXT;            -- CEO, FIN, WH, PAT…
ALTER TABLE core.org_nodes ADD COLUMN location TEXT;        -- HQ, WH-North, …
ALTER TABLE core.parties   ADD COLUMN short_code TEXT;      -- ACME, BOSCH, CONTI…
```

Seeded from the roster the system already has — `persons` (8: Alex Morgan `ceo`,
Ink `hil`, Jane Lee `finance`, Priya Nair `accounting`, Tom Reyes `operations`,
Sam Okafor `warehouse`, Lee Park `production`, Pip `procurement`) plus the company node.
`core.org_nodes` exists but is **not seeded** in `seed.sql`, so the secretary must
tolerate an empty org chart and fall back to `persons`. Until a code exists, the secretary
derives one deterministically (initials + 2-char suffix) and marks it `provisional`, so
intake is never blocked by missing master data.

## 4b. Xdoc ↔ event: every event is an Xdoc

Verified against the posting engine (`server.js:855`, `postJournalEntry`): every posting
inserts exactly **one `ledger.events` row plus N `ledger.entries` rows**, with
`source_ref` already carrying the business reference and `entries.tags` carrying context
(`vendor`, `customer`).

So the relationship is fixed in both directions:

| Direction | Rule |
|---|---|
| Xdoc → event | An Adoc/wrdoc posts **at most one** ledger event. `ledger.events.source_ref` = the Xdoc number; `event_type` = the type's `event_type`; `entries.tags` gains `{xdoc, xdoc_no, hs_id}` |
| event → Xdoc | **Exactly one.** No ledger event may exist without an Xdoc behind it |
| non-posting Xdoc | `XDOC.PO`, `XDOC.CONTRACT`, `WRDOC.TRANSFER`, `ADOC.RECON.BANK` create **no** event — they carry data (commitment, terms, location, reconciliation) but move no value |

This means the catalog needs one more column when we build it: **`xdoc_types.event_type`**
(`ADOC.PUR.INVOICE → vendor_invoice`, `ADOC.SAL.INVOICE → sales_invoice`,
`ADOC.PAY.OUT → payment`, `WRDOC.GRN → goods_receipt`, …). The event vocabulary already
exists in `ledger.events.event_type`; the catalog must name which one it produces rather
than leaving the posting engine to infer it.

**Outgoing correspondence that carries data is an Xdoc too** (decision 4): a purchase
order, a sent invoice, a delivery notice, a letter that commits a term. A message that
carries no data (a greeting, a scheduling note) is a message, not a document.

## 5. The register

`hs_register` — one row per secretarial document.

| Field | Notes |
|---|---|
`hs_id` | Immutable, the ID above. `UNIQUE`. |
`corridor` | `in` / `out` / `internal` |
`direction_party_id` | `in`: sender (`core.parties`); `out`: recipient |
`from_code`, `to_code` | The tokens, kept denormalised so old IDs stay readable if master data changes |
`to_person` / `to_department` / `to_company` | Resolved addressee (exactly one set) |
`received_at` / `issued_at` | Timestamp + the `YYYYMMDD` used in the ID |
`place` | `HQ`, `WH-North`, … from `hs_places` (immutable, §5b); for `out` the place of issue |
`created_by_person`, `created_by_department` | Required for `out` |
`subject` | Short human description (from the cover/envelope, then the extraction) |
`document_id` | FK → `documents` (the original + artifacts). Null only between receipt and store. |
`classification` | Source type (`invoice`, `contract`, …) |
`xdoc_ref` | `ADOC.PUR.INVOICE` / `AP-INV-2026-0007` once emitted |
`tags` | JSON tag set (§3b), versioned |
`workflow_instance_id` | the workflow this document triggered (§6) — required before `filed` |
`state` | §6 |
`handling` | `auto_filed` / `forwarded` / `held` / `returned` |
`rule_id`, `rule_version` | Which routing rule decided, so "why did it do that" is answerable |
`assignee` | Person or department holding it now |
`checksum` | SHA-256 of the original (must equal `documents.sha256`) |

Supporting tables: `hs_places`, `hs_rules` (decision rules as data, versioned,
HIL-approved), `hs_sequences` (`corridor`, `date`, `last_seq`), `hs_trace` (§8).

### 5b. Places — dedicated, immutable

`hs_places` is its own append-only table. There is no UPDATE and no DELETE:

```sql
place_code    TEXT,          -- HQ, WH-N, WH-S, PORT01
name          TEXT,
org_node_id   UUID,          -- optional link to the org chart
valid_from    TIMESTAMPTZ,
valid_to      TIMESTAMPTZ,   -- null = current
superseded_by TEXT           -- set on the OLD row when a place is renamed
```

Renaming a place inserts a new row and closes the old one, so a document issued in 2026
still resolves to the name the place had in 2026. The register stores `place_code`, never
a free-text place.

## 6. Lifecycle

```
received → identified → stored → ingested → linked → workflow_open → closed
                                             ↘ forwarded ────────────↗
                                             ↘ held ──→ forwarded | returned
                                             ↘ rejected (duplicate / malware / unreadable)
```

**Every document triggers a workflow — no exceptions** (decision 7). Registration is
refused unless the Xdoc type has a bound workflow, and the register row stores
`workflow_instance_id`. Where a type has no skill yet (sales invoice, journal, shipment),
a system-default **`Document Custody`** workflow is bound: *secretary registers → desk
acknowledges → close*. The invariant holds even before the domain skills exist, and
swapping in a real skill later is a catalog change, not a schema change.

**A document is `closed` when its workflow finishes** — never by timeout and never by a
manual "done". If the workflow is reopened, the document reopens (`reopened`) with the
same `hs_id`; the ID is never reissued.

| Transition | Trigger | Reversible |
|---|---|---|
`received` | bytes arrive on `in`: ID allocated, checksum taken | — |
`identified` | addressee + sender resolved against the org chart | yes |
`stored` | original written immutably; artifacts registered | no |
`ingested` | conversion + extraction + validation complete | no (re-conversion allowed) |
`linked` | validated Xdoc proposed; reference recorded | yes (supersede) |
`filed` | auto action completed, no human needed | yes (forward later) |
`forwarded` | routed to a desk with a reason | yes |
`held` | needs a human: ambiguity, failure, threshold | yes |
`returned` | sent back to the sender / re-uploaded correctly | no |
`rejected` | duplicate of an existing document, malware, unreadable | no |

**Duplicate rule:** same SHA-256 → the existing register row is reused, a
`duplicate_receipt` event is appended, and **no new ID is issued**. One document, one
identity, however many times it arrives.

## 7. Auto-act vs forward

Rules are data (`hs_rules`), evaluated in order, first match wins. Each records the
version that decided, so a rule change is auditable.

| # | Condition | Action |
|---|---|---|
1 | checksum already in the register | `auto_filed` as duplicate · no new ID |
2 | file fails validation, scan, or bounds | `rejected` |
| 3 | addressee unresolved after markers + rules | `forwarded` → `PAT` (company desk), `held` |
| 4 | new/unapproved vendor, or vendor mismatch | `forwarded` → Procurement (`PROC`) |
| 5 | amount above the configured threshold | `forwarded` → Finance (`FIN`), `hil_required` |
| 6 | no PO/GRN match for an invoice | `forwarded` → Procurement (`PROC`) |
| 7 | validation passed and Xdoc unambiguous | `auto_filed` + linked (`AP-INV-…`) |
8 | bank statement | `auto_filed` → reconciliation queue (`FIN`) |
9 | contract / legal | `forwarded` → CEO (`CEO`) |
10 | anything else | `forwarded` → `PAT` |

**What "acts automatically" means in v1 — deliberately narrow and reversible:**

* allocates the ID, stores, dedupes, checksums;
* classifies and resolves addresses;
* tags the validated Xdoc reference (§3b) — a tag, not a posting;
* opens the triggering workflow and files it in the right custody folder;
* **delivers the package** to the receiving desk: the Xdoc plus a copy of the original
  as an attachment (§9), and notifies them.

**Never automatic in v1:** proposing an Xdoc that would post, changing extracted values,
resolving a review item, approving, or sending anything to a supplier. Those are always
a forward with a reason — "the secretary may move and record, not decide on money".

## 8. Tracing

`hs_trace` — append-only, hash-chained, same convention as `document_audit`,
`approvals` and `pat_traces`.

Events: `received`, `id_allocated`, `address_resolved`, `stored`, `ingest_dispatched`,
`ingested`, `validated`, `xdoc_linked`, `rule_matched`, `forwarded`, `held`,
`duplicate_receipt`, `returned`, `rejected`, `filed`, `reopened`.

Every row records: `hs_id`, `event`, `actor` (`hs` service or a person), `rule_id` +
`rule_version` when a rule fired, `detail` (JSON), `prev_hash`, `hash`, `created_at`.

Three questions this must answer months later:

1. **Where is it now, and who has it?** → `state` + `assignee`.
2. **Why did it go there?** → `rule_matched` with the rule version.
3. **Has it been touched since arrival?** → chain verification; the original's checksum
   is compared to `documents.sha256` at every custody hand-off.

## 8b. Delivery: the Xdoc plus a copy of the original

When the secretary forwards or files a document, the recipient receives a **package**, not
a pointer (decision 6):

| Part | Content |
|---|---|
| 1. The Xdoc | type, payload, resolved legs, workflow reference, `hs_id` |
| 2. A copy of the original | byte copy attached to the delivery, filename `<hs_id>.<ext>`, with **its own SHA-256** |
| 3. The trace excerpt | who handled it, which rule fired, when |

Each delivery is a row (`hs_deliveries`) recording recipient, timestamp, the copy's
checksum and the trace hash at hand-off. Why a copy and not a link: the recipient's
evidence must stay verifiable even if the custody store is later re-organised, and
"what exactly did they receive" must be answerable years later — a link answers neither.
The copy is immutable; it is a duplicate of the original, never a re-render.

## 9. Integration

The secretary **does not re-implement** conversion or extraction — it calls the existing
harness.

| Concern | Reused |
|---|---|
Conversion, artifacts, extraction, validation, review | `documents/pipeline.js` (unchanged) |
Evidence store (original + `document.json` + `document.md` + page images) | `documents/` + `document_artifacts` |
Typed internal document + legs + workflow | `documents/xdocs.js` |
Authority + audit for every tool call | `kernel/execute.js` (scope `hs`) |

New endpoints (mirroring `/api/ingest` conventions):

```
POST /api/hs/in               receive (ID + store) and dispatch ingestion
POST /api/hs/out              register an outgoing document (dept, person, place)
GET  /api/hs/registry         filter by corridor, state, assignee, date, party
GET  /api/hs/:hs_id           one register entry + its trace
POST /api/hs/:hs_id/forward   { to, reason }
POST /api/hs/:hs_id/link      { xdoc_type, xdoc_number }
GET  /api/hs/:hs_id/trace     the chain
GET  /api/hs/trace/verify     chain integrity
```

Kernel tools (scope `hs` — only the secretary holds it, per the authority gate built in
Slice A): `hs_register_outgoing`, `hs_forward`, `hs_lookup`, `hs_status`,
`hs_link_xdoc`. Pat may *read* (`hs_lookup`, `hs_status`) but may not forward or file —
that keeps the front office's authority separate from any persona's.

## 10. Edge cases

| Case | Behaviour |
|---|---|
Same document arrives twice | Same `hs_id`, `duplicate_receipt` event, no second conversion |
Two documents same day same sender | Different `SEQ` |
Addressee is a person who left | Resolve to their department, `held`, reason recorded |
Addressee is a supplier (mis-routed outgoing) | `received` again in the `in` corridor with the same `document_id`; link, don't duplicate |
Unreadable scan (no text layer) | `held`, reason `no_text_layer` — never guessed |
Amount is in a foreign currency | Stored with its currency; conversion is an accounting decision, not a secretary one |
ID quoted wrongly on the phone | `CHECK` chars catch the typo before a search |
Backlog import of historical papers | `hs_id` allocated with the *arrival* date; the original document date is kept in the extraction |

## 11. v1 scope / non-goals

**In:** `in` and `out` corridors, ID allocation, custody, classification, address
resolution from the org chart, rule-based routing, Xdoc linking, trace, register queries.

**Out (v1):** email/IMAP ingestion, physical mail tracking, signature capture,
`internal` corridor automation, multi-company ledgers, archival retention policy,
outbound notification to suppliers.

## 12. Acceptance criteria

1. An incoming PDF gets an ID matching `IN-<FROM>-<TO>-<YYYYMMDD>-<NNN>` before any
   conversion starts, and the original's SHA-256 appears in both the register and
   `documents`.
2. A document addressed to the CEO tags `CEO`; a department tags `FIN`; no addressee
   tags `PAT` and is forwarded to the company desk.
3. The same file arriving twice yields **one** ID and a `duplicate_receipt` trace event.
4. An outgoing document requires department, person, date and place — an entry missing
   any of them is refused.
5. After ingestion, the register row carries the Xdoc reference, and the ID is unchanged.
6. Every automatic action has a `rule_matched` event naming the rule **and** its version.
7. `GET /api/hs/trace/verify` reports an intact chain after any sequence of actions.
8. The secretary cannot post to the ledger: its tools are scope `hs`, and no persona
   holds that scope.
9. After ingestion the document carries an `xdoc` tag and the `hs_id` is byte-identical
   to the one issued at receipt.
10. No document can be registered without a bound workflow, and it is `closed` only when
    that workflow completes.
11. A delivery contains the Xdoc **and** a copy of the original whose SHA-256 matches the
    custody record.

## 13. Decisions — resolved

| # | Decision | Resolution |
|---|---|---|---|
| 1 | ID mutability | **Immutable.** The Xdoc is a tag applied after ingestion (§3b); the ID is never rewritten |
| 2 | Timezone | **Server time** — no `HS_TZ` |
| 3 | Sequence scope | **Per corridor per day**, transactional, gap-free |
| 4 | Do outgoing data-carrying messages count as documents? | **Yes** — if they carry data they are Xdocs. Verified: each event is an Xdoc, one event per Xdoc (§4b) |
| 5 | Place codes | **A dedicated immutable SQL table** (`hs_places`), append-only (§5b) |
| 6 | What the secretary hands over | **The Xdoc plus a copy of the original as an attachment** (§8b) |
| 7 | When is a document closed | **When the workflow it triggered finishes.** Every document must trigger a workflow; unbound types get the `Document Custody` default (§6) |

### Still open

| # | Question | Recommendation |
|---|---|---|
| 8 | Does every Xdoc need a `ledger.events` row, or only ledger-bearing ones? | Only ledger-bearing. Non-posting Xdocs (PO, contract, transfer, reconciliation) exist as register + Xdoc records with their own trace |
| 9 | Orders (Adsocs/`order`) use the same catalog, or a separate one? | Same catalog, `family: operations` — they are Xdocs that post nothing |

## 14. Next

The Adoc detail list you have prepared replaces/extends the 9 accounting defaults in
`documents/xdoc-catalog.js`. When you hand it over I will diff it against the catalog and
mark every difference explicitly (added type, changed required field, changed leg,
different workflow binding) rather than silently overwriting — the catalog is seeded data,
and a human-owned row is never clobbered.
