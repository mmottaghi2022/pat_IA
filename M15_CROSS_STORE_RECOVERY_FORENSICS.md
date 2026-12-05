# M15 investigation E — cross-store consistency and recovery

**Mode:** READ_ONLY. No writes to PostgreSQL, SQLite or the filesystem (the one filesystem read was `sha256` over 15 stored documents). No backup, restore, repair, reconciliation, migration or seed was executed.

**Stores in play** (verified, report D §1): PostgreSQL `core` (ledger, stock, documents-as-operations) · SQLite `pat.db` (identity, approval gate, document lifecycle, house-secretary register, configuration) · filesystem `var/documents/<yyyy>/<mm>/<dd>/<uuid>/` · PostgreSQL `platform.event_outbox` (retrieval only; **not applied live**).

---

## 0. Verdict

| Claim | Verdict | Class |
|---|---|---|
| "Writes to two stores are atomic." | **False.** There is no distributed transaction, no two-phase commit and no compensating action on any cross-store path. PostgreSQL and SQLite are always written in separate commits. | OBSERVED |
| "There is an outbox for the SQLite→PG direction." | **False.** `platform.event_outbox` exists only in `migrations/pg/002_platform.sql:170`, is **not in the live database**, and its only consumer is the retrieval/indexing worker (Rust). No accounting or document event is ever enqueued on it. | OBSERVED |
| "A crash between the two writes is recoverable by retry." | **Partly false.** On the approval path the retry is *refused* by the state machine (the row is `approved`, not `proposed`), so the operation is stuck and needs a human. | OBSERVED |
| "PostgreSQL backup + the document folder is a complete Pat_IA backup." | **False.** Identity, sessions, the approval gate, the house-secretary register and the tenant settings are in SQLite. | OBSERVED |
| "The ledger hash chain provides disaster recovery." | **False, twice over.** Live has no verifier (§report A), and a verifier can only *detect* divergence; it cannot reconstruct a lost database. | OBSERVED |
| The document-bytes ↔ SQLite link is intact | **Verified 15/15** (`sha256` recomputed outside the database) | TESTED |
| The filesystem ↔ PostgreSQL link | **Does not exist.** PG never stores a file path; it stores `document_id` strings in `jsonb` tags. | OBSERVED |
| Backup / PITR / restore tooling | **None in the repository.** `scripts/` contains bootstrap, drift and CI scripts; `pg_dump`, `pg_basebackup`, `archive_command`, restore or PITR appear nowhere except in reports. | OBSERVED |

---

## 1. Every operation that touches more than one store

| # | Operation | Store 1 (first) | Store 2 (second) | Store 3 | Same transaction? | Recovery marker after a crash? |
|---|---|---|---|---|---|---|
| E1 | **Approve a posting proposal** (`ledger/proposals.js:approve`) | SQLite `ledger_proposals.status='approved'` (+`approved_by`, `decided_at`) | PostgreSQL ledger (event + entries + stock + chain — one PG transaction) | SQLite `status='posted'` + `ledger_event_ids` | **No** | Only the SQLite `status` text; no outbox, no retry record, no reconciliation job |
| E2 | **Promote a pending object/party** (`server.js:2950-2980`) | PostgreSQL `core.items` / `core.parties` (INSERT) | SQLite `objects`/`pending_parties`.`postgres_id` + `promotion_status='promoted'` | — | **No** | none; a crash leaves a PG row with no back-pointer |
| E3 | **Document intake** (`documents/pipeline.js:183`) | filesystem `stored_name` (bytes written) | SQLite `documents` row (`sha256`, `status`) | — | **No** | SQLite row is the marker; an orphan file has no row |
| E4 | **Document action → ledger proposal** (`pipeline.js:790` `proposeFromAction`) | SQLite `ledger_proposals` (INSERT) | SQLite `document_audit` (append) | — | within SQLite: **no** explicit transaction visible at the call site | none; a proposal without an audit row (or vice versa) is possible on crash |
| E5 | **Docling conversion** (`pipeline.js` → HTTP) | external service | SQLite `document_artifacts` + WAL | — | No | `attempts` counter + `document_failures`; no external idempotency key |
| E6 | **Mail intake → document** (`mail/intake.js`) | SQLite `mail_messages`/`mail_attachments` | filesystem + SQLite `documents` | SQLite `hs_register` (house secretary) | No | `mail_intake_log` doubles as a marker |
| E7 | **Retrieval/index reconciliation** (`documents/pipeline.js:535`, `index-reconcile.js:184`) | PostgreSQL `core.documents`/claims | PostgreSQL `platform.event_outbox` | Rust worker → `rag.*` | PG-only (but the outbox table is **absent live**) | outbox `state`, `attempts`, `lease_until`, `next_attempt_at` — the only real outbox in the system |
| E8 | **Session mint / authorisation check** (`kernel/session.js`) | SQLite `sessions`/`auth_events` | (later) PostgreSQL write under `created_by = <person name>` | — | No | none — the PG write carries only a **string** actor, not a session id |
| E9 | **Jurisdiction settings change** (`settings/jurisdiction.js`) | SQLite `platform_settings` + `platform_settings_history` | consumed in memory by PG writes (FX/currency defaults) | — | No | history row (`version`, `updated_by`, `reason`) |

Anything not in this list is single-store. The JS posting itself (`ledger/posting.js:751-786` `withTransaction`) is a correct **single PostgreSQL transaction** — event, entries, movement, batch, consumption, followup and document link commit or roll back together. The cross-store hazard is not inside the posting; it is *around* it.

---

## 2. E1 in detail — the approval path, where money and evidence are split

`ledger/proposals.js:approve()` executes, in this order:

```
1  const proposal = get(id)                        // SQLite read
2  guards: status must be 'proposed'; separation of duties
3  UPDATE ledger_proposals SET status='approved', approved_by, decision_note,
        decided_at, self_approved                          ← SQLite COMMIT #1
4  const result = await core.apply(operation)              ← PostgreSQL transaction (all ledger effects)
5  UPDATE ledger_proposals SET status='posted', posted_at,
        ledger_event_ids                                   ← SQLite COMMIT #2
   on error: UPDATE ledger_proposals SET status='failed', error   ← SQLite COMMIT #2'
```

The comment in the source states the intent: *"Record the decision first: if the posting fails, the approval is still evidence that somebody authorised this, and the failure is visible rather than lost."* That is a deliberate design choice — and it is exactly what creates the unresolved window.

### Crash-window analysis (INFERRED from the code; reproducing it would require killing a process mid-write, which is a mutation and was not performed)

| Crash point | SQLite state | PostgreSQL state | Operator-visible symptom | Retry behaviour |
|---|---|---|---|---|
| before 3 | `proposed` | nothing | normal | safe |
| between 3 and 4 | **`approved`** | nothing | proposal "awaiting" nothing; no ledger effect | **`approve()` refuses**: `proposal is approved, not awaiting a decision` (409) |
| during 4 (PG aborted) | `approved` | nothing (rolled back) | same as above | same refusal |
| after 4, before 5 | `approved` | **event, entries, movement committed** | books updated, proposal not marked posted | **`approve()` refuses** — and the ledger now holds a posting whose approval record says "approved, not posted". A second attempt through any other path would be refused by `uq_events_source_ref_type` (where present) or **double-post** (live, where it is absent) |
| after 5 | `posted` | committed | consistent | replay-safe (`already: true`) |
| 5 fails | `approved` | committed | as above | as above |

**The gap is 100 % real and 0 % detected.** There is no query, job or endpoint that lists `ledger_proposals` in state `approved`, and no reconciliation between `ledger_proposals.ledger_event_ids` and `ledger.events`. The only recovery is a human editing SQLite by hand — which the read-only rules of this investigation explicitly forbid verifying.

**Second-order risk:** the manual recovery must also decide whether the already-committed PostgreSQL event should be kept. That decision has no record either.

---

## 3. E2 in detail — master-data promotion is a one-way pointer

```
PG:  INSERT INTO core.items … RETURNING item_id
SQLite: UPDATE objects SET postgres_id = <item_id>, promotion_status='promoted'
```

- Crash between: a `core.items` row exists that **no SQLite object points to**. Since `objects.postgres_id` has no unique constraint and the promotion path is keyed by the SQLite object id, the recovery is "promote again", which inserts a **second** PG item (no unique name/SKU constraint is enforced by the promotion code — `core.items` does have a `sku` unique in `schema.sql:457-471`, so the second insert would fail on SKU; but the operator sees a constraint error, not "already promoted").
- Observed today: **all 3 `objects` and both `pending_parties` rows have `postgres_id = NULL`**, so no promotion has ever completed. The failure mode is untested in practice.
- Consequence for M15.2: a receipt names `item_id` which must exist in `core.items`; the document path resolves items in SQLite. The gap is not theoretical — it is why a GRN's line items currently have no PG identity (report B §7).

---

## 4. E3 in detail — filesystem ↔ SQLite, the only link that is verified

**TESTED, confidence High.** For each of the 15 `documents` rows, the stored file was located under `var/documents/` and `sha256` recomputed outside the database:

```
documents: 15 total, sha256 verified 15, missing file 0, mismatched 0
```

`var/documents` contains **47 files** (originals + page artifacts + `quarantine/`), of which 15 are document originals with rows. The remaining 32 are artifacts referenced by `document_artifacts` (45 rows) or the quarantine directory.

**But the ordering is file-first, row-second** (`pipeline.js` writes bytes, then INSERTs the row). A crash between the two leaves an **unreferenced file** — harmless but permanent; there is no sweeper for orphans (the `documents_check` script verifies the reverse direction: rows whose file is missing).

**And the link is per-store:** PostgreSQL has no knowledge of `stored_name`. Its only tie to a document is a `document_id` string inside `ledger.entries.tags` / `core.documents.payload`. So:
- restore PG only → ledger rows point at `document_id`s that no longer resolve to a file or a SQLite row;
- restore SQLite only → documents exist with no ledger evidence of what was posted from them;
- restore the filesystem only → every `documents.sha256` mismatches.

---

## 5. What the outbox covers (and what it does not)

**OBSERVED, confidence High.** `platform.event_outbox` is defined in `002_platform.sql:170-187` with `state`, `attempts`, `lease_until`, `next_attempt_at`, `(topic, idempotency_key)` uniqueness — a well-formed outbox. Its users:

| Producer | Topic | Consumer |
|---|---|---|
| `documents/pipeline.js:535` | indexing/job enqueue for a claim | Rust `patia-retrieval/src/jobs.rs` (`claim`, `lease`, `retry`, `fail`, `requeue`) |
| `documents/index-reconcile.js:184` | same | same |
| `crates/patia-retrieval/src/jobs.rs:217` | same | same |

**No accounting, document-lifecycle, approval or master-data event uses it.** The mechanism exists and is exercised — just not for the paths that matter here. That is the cheapest available piece of infrastructure for closing E1/E2 later, and it is **not deployed live** (report D §0).

---

## 6. Recovery scenarios, store by store

| Scenario | What survives | What is lost / inconsistent | Detectable? |
|---|---|---|---|
| **PostgreSQL restored alone** (PITR to T) | ledger, stock, batches, `core.documents` operations | every approval record after T (SQLite not restored); every `tags.document_id` whose document was created after T resolves to nothing; `created_by` strings may name people that no longer exist | **No** — nothing validates `source_ref`/`tags.document_id` against the document store |
| **SQLite restored alone** | identity, sessions, proposals, documents, hs register, settings | all ledger/stock effects; `ledger_proposals.ledger_event_ids` point at events that no longer exist | **No** — no FK, no verifier |
| **Filesystem restored alone** | document bytes | `documents.sha256` rows mismatch → `auditfile.js`/`index-reconcile.js` would flag tampering (a *false* alarm indistinguishable from real tampering) | Yes, but ambiguously |
| **All three restored to different points in time** | nothing consistent | proposals without postings, postings without proposals, documents without artifacts, ledger tags pointing at unknown documents | **No cross-store consistency check exists** |
| **Full restore to one point in time** | consistent, *if* all three are quiesced at the same instant | no quiesce procedure, no snapshot ordering, no recorded RPO/RTO | — |
| **Recovery from a corrupted SQLite WAL** | unknown | `pat.db-wal` is 2.4 MB and the main file is 3.4 MB — the WAL holds a large fraction of recent state; a WAL loss is a data loss | — |

**No RPO/RTO is documented anywhere in the repository.** The only recovery test that exists is `tests/recovery.test.js` (document-lifecycle recovery, 7 tests per the M15 matrix), which is application-level, not database-level.

---

## 7. Can the resulting state be reconstructed?

| Target | Reconstructable from what survived? | Source | Limitation |
|---|---|---|---|
| Ledger events + entries | **Yes** — they *are* the record | PG | — |
| Ledger hash chain (declared design) | Yes, from events + entries **if** `ledger.chain` exists and the canonicalisation is unchanged | `compute_event_hash(uuid)` | Live has no chain; the formula is timezone-sensitive (report A §6) |
| Ledger hash chain (live design) | Yes for 13 rows, only in Europe/Madrid | `prev_hash/hash` | inert, no verifier (report A) |
| Stock movements | **Yes** — authoritative, not derived | PG | Stock is *not* reconstructable from the ledger, and was never intended to be |
| Batch balances | Derived: `Σ consumption` triggers, or the `inventory_subledger_balance` view | PG | one batch, one consumption today |
| Partial-receipt accumulation | Only by `SUM(quantity) WHERE source_ref = ?` | PG | only correct if `source_ref` is the parent (report B §6) |
| Approval ↔ posting link | **No** if either store is restored to a different point | SQLite `ledger_event_ids` | no cross-store check |
| Document → ledger link | Partially: `tags.document_id` in PG, `documents` in SQLite, `sha256` on disk | all three | breaks if any one is restored alone |
| House-secretary trace | Yes within SQLite (`verifyChain()`), but it cannot be re-chained against a different `documents` table | `documents/house_secretary.js:186` | chain uses `JSON.stringify` |
| Audit export | Yes — `auditfile.js` exports a text dump with its own `sha256` and a `verify()` | `documents/auditfile.js:34,104,118` | it verifies the *export*, not the database |
| Identity/authorisation history | SQLite only (`auth_events` 997 rows, `security_audit` 18) | — | lost with SQLite |

---

## 8. Findings register (this investigation)

| ID | Finding | Class | Severity | Confidence |
|---|---|---|---|---|
| E1 | Approval is committed to SQLite before the ledger posting, with no outbox and no compensating step; a crash leaves `approved` + committed posting | OBSERVED (code) / INFERRED (windows) | **Critical** | High |
| E2 | `approve()` refuses to resume an `approved` proposal → the stuck state has no supported exit | OBSERVED | **High** | High |
| E3 | Nothing lists or reconciles `status='approved'` proposals, or compares `ledger_event_ids` with `ledger.events` | OBSERVED (absence, scoped search of `ledger/`, `server.js`, `scripts/`, `crates/`) | **High** | High |
| E4 | Master-data promotion writes PG first, SQLite pointer second, with no unique/back-pointer guarantee; 0 of 5 rows ever promoted | OBSERVED | High | High |
| E5 | The only well-formed outbox (`platform.event_outbox`) serves retrieval only and is absent from the live database | OBSERVED | **High** | High |
| E6 | Document bytes ↔ SQLite integrity link is intact (15/15) but file-first/row-second leaves orphan files with no sweeper | TESTED / OBSERVED | Low | High |
| E7 | No backup, PITR, restore, quiesce or RPO/RTO artefact exists in the repository | OBSERVED | **Critical for recovery readiness** | High |
| E8 | `pat.db-wal` (2.4 MB) holds a large fraction of recent state; WAL loss is silent data loss | OBSERVED | Medium | Medium |
| E9 | The ledger chain (live or declared) can at best *detect* divergence; it reconstructs nothing | OBSERVED | — (corrects a documented claim) | High |

---

## 9. What this investigation could not establish

| Question | Status | Missing evidence |
|---|---|---|
| Whether a crash in the E1 window ever occurred in practice | UNKNOWN | no logs, no history of `ledger_proposals.status='approved'` timestamps vs `ledger.events.created_at` beyond the 175 rows (would need a per-row join across stores, which is a read-only exercise but not conclusive about crashes) |
| Whether the PostgreSQL and SQLite files are backed up today, outside the repository | UNKNOWN | no backup configuration in the repo; the macOS host may have Time Machine (not inspected — out of scope and not evidence of a tested restore) |
| Real RPO/RTO | UNKNOWN | no document, no drill |
| Whether an external reconciliation exists | UNKNOWN | none found in `ledger/`, `scripts/`, `server.js`, `crates/` |
| Whether a partial-write test would reproduce the `approved`-stuck state | **BLOCKED** | requires killing the process between two commits — a mutation not authorised here. The state machine makes it deterministic from the code: the guard is `if (proposal.status !== "proposed") throw` |

---

*Investigation only. No repair, reconciliation, backup, restore or migration was performed or is proposed as approved. Nothing was modified, committed or pushed.*
