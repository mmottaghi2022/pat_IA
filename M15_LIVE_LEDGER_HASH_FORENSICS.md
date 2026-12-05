# M15 investigation A — the LIVE ledger hash mechanism, established exactly

**Mode:** READ_ONLY. No code, schema, migration, test, config or database was modified. No migration, seed, posting, repair or reconciliation was executed. Every SQL statement issued was a `SELECT` inside a session with `default_transaction_read_only=on`.

**Baseline**

| Item | Value |
|---|---|
| Repository root | `/Users/mehdimottaghi/projects/pat_IA` |
| Branch / HEAD | `m12-p0a-isolation` / `970165476c4059048ba4e8190b13cfee2333148c` |
| Working tree | 23 entries (13 modified/added, 10 untracked) before this investigation; **not** reset, stashed or switched |
| PostgreSQL | 18.6 (Postgres.app), database `core` on `127.0.0.1:5432`, session `TimeZone=Europe/Madrid` |
| SQLite | 3.54.0; `pat.db` (3.4 MB, WAL 2.4 MB) and `var/pat.db` (0 bytes) |
| Node | v22.23.2 |
| Rust | **unavailable** (`cargo`/`rustc` not on PATH); prebuilt `target/debug/pat-ledger` dated 2026-12-04 22:45 |
| Database classification | `core` = **live** (the app's `DATABASE_URL` target, 13 events, real history). Conformance/test clusters = **disposable** (created per run in `/tmp`). No uncertain store was touched. |

---

## 1. Summary — what the live ledger actually does

**OBSERVED, confidence High.** The live `core` database contains a *pre-refactor* hash mechanism that is materially different from the one declared in `schema.sql`. It is not "unchained": it is **chained over four fields and nothing else**, and **nothing in the repository verifies it**.

| Question | Live answer |
|---|---|
| What is hashed? | `prev_hash || event_id || event_type || event_timestamp::TEXT` (§3) |
| Are entries hashed? | **No** — accounts, debit, credit, currency and tags are outside the digest |
| Are `source_ref`, `created_by`, `description`, `status`, `confidence` hashed? | **No** |
| How is the predecessor chosen? | `SELECT hash FROM ledger.events ORDER BY created_at DESC LIMIT 1`, no tiebreaker, **no lock** |
| Is there a chain table? | **No** — `ledger.chain`, `append_chain()`, `verify_chain()` are absent |
| Does anything verify these values? | **No consumer anywhere** in JS or Rust (§7) |
| Do the stored hashes verify? | **Yes — 13/13**, but only when `event_timestamp::TEXT` is rendered in the session timezone `Europe/Madrid` (§6) |
| Is `prev_hash` linkage intact? | **Yes — 13/13** |

Two decisive consequences:

1. **The live hash is inert.** A hash with no verifier and no consumer detects nothing. `ledger.entries` is protected by trigger-based immutability, not by this chain, and a *new* entry line can be inserted into an already-posted event on the live schema (§5.4).
2. **Verification is timezone-dependent.** The digest covers `event_timestamp::TEXT`, and the text rendering of a `timestamptz` depends on the session `TimeZone`. Recomputing in UTC re-verifies **0 of 13** rows. Any future verifier, export or independent audit that runs in a different timezone will report a false tampering alarm.

---

## 2. What exists in the live database (exact inventory)

**OBSERVED, confidence High.** Catalog queries against `core`:

| Object | Live definition |
|---|---|
| `ledger.compute_event_hash()` | trigger function, **no arguments** (§3.1) |
| `ledger.block_mutation()` | raises `'Ledger records are immutable — insert a correcting event instead'` |
| `ledger.check_event_balance()` | per-currency balance rule |
| `ledger.check_normal_balance()` | account normal-balance rule |
| Indexes on `ledger.events` | `events_pkey` **only** |
| Indexes on `ledger.entries` | `entries_pkey`, `idx_entries_event`, `idx_entries_account`, `idx_entries_tags` (GIN) |
| Triggers | `trg_check_normal_balance` (BEFORE INS/UPD accounts, `accounts`), `trg_block_entries_mutation` (BEFORE UPD/DELETE entries), `trg_check_event_balance` (CONSTRAINT AFTER INSERT entries, `DEFERRABLE INITIALLY DEFERRED`), `trg_block_events_mutation` (BEFORE UPD/DELETE events `WHEN OLD.status='posted'`), `trg_compute_event_hash` (BEFORE INSERT events) |
| Extensions | `plpgsql 1.0`, `pgcrypto 1.4` |
| Row counts | `ledger.events` 13 · `ledger.entries` 26 · `ledger.accounts` 24 · `core.stock_movements` 1 · `core.batches` 1 · `core.documents` 40 · `core.followups` 3 |

**Absent live, present in `schema.sql`** (verified by absence from `pg_proc`, `pg_trigger`, `pg_class`, `pg_indexes`, `information_schema`):

`ledger.chain`, `ledger.append_chain()`, `ledger.verify_chain()`, `trg_append_chain`, `ledger.assert_event_has_entries()` + `trg_assert_event_has_entries`, `ledger.block_closed_event_entries()` + `trg_block_closed_event_entries`, `uq_events_source_ref_type`, `ledger.fx_rates`, and the eight `ledger.entries.fx_*` / `amount_func` columns.

---

## 3. The exact live hash formula

### 3.1 Function definition (verbatim, `pg_get_functiondef`)

```sql
CREATE OR REPLACE FUNCTION ledger.compute_event_hash()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
    last_hash TEXT;
BEGIN
    SELECT hash INTO last_hash FROM ledger.events ORDER BY created_at DESC LIMIT 1;
    NEW.prev_hash := COALESCE(last_hash, 'GENESIS');
    NEW.hash := encode(digest(NEW.prev_hash || NEW.event_id::TEXT || NEW.event_type || NEW.event_timestamp::TEXT, 'sha256'), 'hex');
    RETURN NEW;
END;
$function$
```

This is **not** the function of the same name in `schema.sql:303`, which takes `p_event_id UUID`, returns `TEXT`, and hashes the entry lines. Same name, different signature, different semantics: `ledger.compute_event_hash()` (trigger, 0 args) vs `ledger.compute_event_hash(uuid)` — a name collision across schema versions, not a version of the same function.

### 3.2 Formula

```
prev_hash(row₁) = 'GENESIS'
prev_hash(rowₙ) = hash(rowₘ) where m = argmax created_at over rows visible at INSERT time
hash(row)       = sha256_hex( prev_hash ‖ event_id::text ‖ event_type ‖ event_timestamp::text )
```

- `‖` is PostgreSQL text concatenation; there is **no delimiter** between fields.
- `event_timestamp::text` is rendered with the session `DateStyle` and `TimeZone` (here `2026-09-09 17:53:01.399793+02`).
- Trigger timing: `BEFORE INSERT FOR EACH ROW`, statement-level visible; no advisory lock; no `seq`; no uniqueness on `prev_hash` or `hash`.

### 3.3 Field-by-field: protected vs unprotected

| Field | In the live digest? | Consequence |
|---|---|---|
| `event_id` | **yes** | identity covered |
| `event_type` | **yes** | coverable, but with no delimiter (`'a'||'bc'` == `'ab'||'c'`) |
| `event_timestamp` | **yes** (as text) | covered, but timezone-dependent |
| `prev_hash` | **yes** | ordering covered |
| `source_ref` | **no** | the reference the ledger is reconciled by is not protected |
| `created_by` | **no** | actor not protected |
| `description`, `status`, `confidence` | **no** | status transitions invisible to the digest |
| `ledger.entries.*` (account, debit, credit, currency) | **no** | **amounts are not protected by any hash** |
| `ledger.entries.tags` | **no** | not protected (same as `schema.sql`) |
| `created_at` | **no** | the ordering key itself is unprotected |

Contrast with the declared design (`schema.sql:303-330`), which hashes
`event_id|event_type|source_ref|created_by|event_timestamp` **+** `string_agg(code|debit|credit|currency ORDER BY code, debit, credit, currency, entry_id)`. The declared version covers amounts and the actor; the live version covers neither.

**Documented contradiction (CONTRADICTED, confidence High).** `schema.sql:279-289` states: *"The first version hashed (prev_hash, event_id, type, timestamp) — no amounts, no accounts, no actor… `ledger.events.prev_hash/hash` are legacy columns and stay empty for new events; the authoritative chain is `ledger.chain`."* The live database **is** that first version, and its `prev_hash`/`hash` are **not** empty: 13/13 rows are populated by the trigger. Either the refactor was never deployed, or the live database is a different deployment than the one the file describes. Both readings mean: **statements about "the schema" are meaningless without naming the target.**

---

## 4. How the predecessor is selected, and where it can go wrong

**OBSERVED (definition) + INFERRED (failure modes), confidence High/Medium.**

1. *No serialization.* Two concurrent transactions that INSERT before either commits both see the same last row and both chain to it. Nothing in the live schema detects a duplicate `prev_hash`; `verify_chain()` does not exist live. Fork is silent.
2. *Tie on `created_at`.* `created_at DEFAULT now()` is the **transaction start** timestamp, so every event inserted in one transaction shares it identically. `ORDER BY created_at DESC LIMIT 1` with a tie is non-deterministic (plan/row-order dependent). A transaction that inserts three events can chain event #3 to event #1 and skip #2 — with no error.
   - **Evidence that ties already exist in the live data:** events `7db31357-b545-4873-b182-d3ff03898a13` (`vendor_invoice`) and `e1b1638b-320e-4ffd-9b3c-bb0cb83f45b3` (`price_variance`) both carry `created_at = 2026-09-09 22:33:46.830215+02`. With two rows the result is unambiguous; with three it is not.
3. *Commit order ≠ timestamp order.* Because `created_at` is the transaction start, a later-starting transaction that commits first becomes the visible tail; an earlier-starting transaction inserting afterwards chains to it, producing a chain whose `created_at` ordering disagrees with its linkage. Any consumer that sorts by `created_at` (as this very analysis must) may see a different order than the one hashed.
4. *Backfill.* Any row inserted with a later `created_at` physically appended later is chained by commit visibility, not by timestamp; no record of that divergence is stored.

None of this was reproduced by mutation (authorization forbids it). The mechanism above is read directly from the function body; the tie in `created_at` is a live observation.

---

## 5. Immutability: what the live triggers really block

| Operation | Live behaviour | Evidence |
|---|---|---|
| `UPDATE ledger.events` where `OLD.status='posted'` | **refused** | `trg_block_events_mutation … WHEN (OLD.status='posted')` |
| `UPDATE ledger.events` where `OLD.status IN ('draft','validated')` | **allowed**, hash **not recomputed** (trigger is `BEFORE INSERT` only) → a posted-after-edit event carries a digest of its pre-edit `event_type`/`event_timestamp` | trigger definition; app inserts status directly (`ledger/posting.js:30,44,48-51`) so this path is currently unused, but the database does not prevent it |
| `DELETE ledger.events` where `status='posted'` | **refused** | same trigger |
| `DELETE ledger.events` where `status<>'posted'` | allowed | same |
| `UPDATE`/`DELETE ledger.entries` | **refused for all rows** (no status predicate) | `trg_block_entries_mutation` |
| **`INSERT ledger.entries` into an already-posted event** | **ALLOWED** (only the deferred balance trigger runs) | no `trg_block_closed_event_entries` live; that guard exists only in `schema.sql:400-412` |
| `INSERT ledger.events` with `status='posted'` and **no entries** | **ALLOWED** | `trg_assert_event_has_entries` absent live; 0 such rows today, so the hole is latent, not realised |
| Disable a trigger / act as superuser | bypasses everything | trigger-based, not privilege-based |

**Impact if correct (High):** the live ledger's *financial* integrity rests entirely on "rows are never updated or deleted, and entries always balance". A reader who trusts the `hash`/`prev_hash` columns to protect amounts is trusting a digest that does not include them.

---

## 6. Independent verification, performed outside the database

**Method (OBSERVED / TESTED, confidence High).** No database function was invoked (the only verifier is a function that does not exist live, and invoking a function is a state-changing risk in principle). Instead:

1. `SELECT event_id, event_type, event_timestamp::text, created_at::text, prev_hash, hash FROM ledger.events ORDER BY created_at, event_id` (13 rows) in the default session timezone.
2. In Python, `sha256(prev_hash + event_id + event_type + event_timestamp_text)` per row.
3. Compare with the stored `hash`; compare `rowₙ.prev_hash` with `rowₙ₋₁.hash`.
4. Repeat step 1 with `PGOPTIONS='-c timezone=UTC'` and `-c timezone=America/New_York'`, and recompute.

**Results**

| Rendering of `event_timestamp` | Rows | Recomputed hash matches | `prev_hash` linkage |
|---|---|---|---|
| `Europe/Madrid` (server default) | 13 | **13/13** | **13/13** |
| `UTC` | 13 | **0/13** | n/a |
| `America/New_York` | 13 | **0/13** | n/a |

First and last rows for reference (no secrets, no PII):

| # | `event_id` | `event_type` | `source_ref` | `prev_hash` | `hash` |
|---|---|---|---|---|---|
| 1 | `451d7fba-…-2d3c33c54807` | `opening_balance` | `manual` | `GENESIS` | `91efc2cc…4fc47` |
| 13 | `a57e8f6a-…-2679c28533b6` | `manual` | `FX-FIX-1004-EUR2` | `0f4bc703…241cd3` | `84c4c4fe…7b0b59` |

**Interpretation (Observed).** The live hashes *are* internally consistent with the live function. That does not make them meaningful: they cover four fields, nothing consumes them, and they are not reproducible in any other timezone.

**What could not be verified read-only, and what would be required:** whether the digest was computed under a *different* `DateStyle`/`TimeZone` at insert time (it was: the rows verify in Madrid time, and the database default is Madrid); whether any row was ever rewritten while non-posted and re-chained (impossible to tell — the digest would have been stale, and nothing recorded the edit); and whether any entry line was appended to a posted event (no audit table for `ledger.entries` exists). Proving any of these would require mutation or a WAL/audit source that does not exist.

---

## 7. Consumers of the live hash: none

**OBSERVED, confidence High.** Repository-wide search for `prev_hash` in JavaScript and Rust:

- JS matches are **all SQLite chains and unrelated tables**: `documents/audit.js:28,45,53,64` (`document_audit`), `documents/house_secretary.js` (`hs_trace`), `server.js:274,323,337` (SQLite `objects`/`approvals`/`skill_versions`/`pat_traces` DDL), `server.js:699,805,3003` (INSERTs into those SQLite tables).
- Rust: no match on `ledger.events` hashes (`patia-api` reads `ledger.chain`/`verify_chain` in `crates/patia-api/src/server.rs`, which live does not have).
- `ledger/posting.js` and `crates/patia-accounting/src/posting.rs` never read `prev_hash` or `hash`.
- No verification endpoint, CLI, report or dashboard touches them.

**Therefore the live hash values are write-only artefacts.** No decision anywhere depends on them; a tampered amount would not change any behaviour, because no behaviour consults the digest.

---

## 8. Can the current code even post to the live database?

**OBSERVED, confidence High — no.** This is the most important structural fact for M15.2.

| Path | Requirement | Live state |
|---|---|---|
| JS `postJournalEntry` (`ledger/posting.js:53-73`) | `INSERT INTO ledger.entries (…, amount_func, fx_rate, fx_rate_date, fx_rate_type, fx_rate_source, fx_boundary, fx_realised, fx_pair)` | those **8 columns do not exist** live → every journal posting raises `42703 column … does not exist` |
| Rust `post_event` (`crates/patia-accounting/src/posting.rs:97-134`) | `platform.operation` (011, proposed); `PAT_TENANT_ID`/`PAT_ORGANISATION_ID`; `trg_assert_event_has_entries`, `ledger.chain`, `uq_events_source_ref_type` | `platform` schema absent; env scope required; guards absent |
| `verify_chain()` health check (`crates/patia-api/src/server.rs`) | `ledger.chain` | absent |

**Conclusion:** `core` is a **legacy/abandoned database**, not a running target of the current tree. It is the historical artefact of an earlier code state (2026-09-09 data), and its hash mechanism is the one that code state had. Two corollaries:

1. Its hash values are **forensically interesting, operationally irrelevant**.
2. Any migration or backfill that starts from live must first decide whether these 13 events are *books to be preserved* (in which case their hashes cannot be re-derived under a new formula without a version marker) or *pilot data to be abandoned*.

---

## 9. Side-by-side: live vs `schema.sql` vs test clusters

| Aspect | Live `core` | `schema.sql` (declared) | Disposable cluster (schema.sql + seed + optional 002/011) |
|---|---|---|---|
| Digest inputs | prev, id, type, timestamp | id, type, source_ref, created_by, timestamp **+ entry lines** | as `schema.sql` |
| Where stored | `ledger.events.prev_hash/hash` | `ledger.chain.content_hash/prev_hash/hash` (+seq) | `ledger.chain` |
| Predecessor | `ORDER BY created_at DESC LIMIT 1`, unlocked | `ORDER BY seq DESC` under `pg_advisory_xact_lock(hashtext('ledger.chain'))` | as schema |
| Verifier | **none** | `ledger.verify_chain()` (holes, linkage, content) | available; exercised by `scripts/conformance.js` step 6 |
| Uniqueness of event | `event_id` only | `+ uq_events_source_ref_type (source_ref, event_type) WHERE source_ref IS NOT NULL` | present |
| Posted-with-no-entries | allowed | refused (`assert_event_has_entries`) | refused |
| Extra lines on a chained event | allowed | refused (`block_closed_event_entries`) | refused |
| Timezone sensitivity | **yes** | **yes** (`event_timestamp::TEXT` in the same expression) | yes |
| FX columns on entries | absent | present | present |

Note the last-but-one row: **the timezone dependency is not a live-only defect.** `schema.sql:326` uses `e.event_timestamp::TEXT` inside the digest too, so the declared chain has the same portability defect; it is only *tested* in one timezone (`scripts/conformance.js` runs in the ambient session timezone). This is an inheritance risk for any M15.2 hash decision, not a migration artefact.

---

## 10. Findings register (this investigation)

| ID | Finding | Class | Severity | Confidence | Impact if correct |
|---|---|---|---|---|---|
| A1 | Live ledger hashes cover only `prev_hash, event_id, event_type, event_timestamp`; amounts, accounts, actor and `source_ref` are unhashed | OBSERVED | **High** | High | Any claim that live hashes protect the books is false; a changed amount leaves the digest valid |
| A2 | No verifier and no consumer of the live hashes exists | OBSERVED | **High** | High | The mechanism is inert; tampering is undetectable by design, not by accident |
| A3 | Hash depends on `event_timestamp::TEXT`, i.e. on session `TimeZone`; 13/13 verify in Europe/Madrid, 0/13 in UTC | TESTED | **High** | High | A future verifier in another timezone reports every historical row as tampered; exports and audits are not reproducible |
| A4 | Predecessor chosen by `ORDER BY created_at DESC LIMIT 1` without lock or tiebreaker | OBSERVED | **High** | High | Concurrent posts fork the chain silently; ties already exist in live data |
| A5 | `INSERT` of new `ledger.entries` into a posted/chained event is not blocked live | OBSERVED | **High** | High | A posted event can acquire extra lines; nothing in the live schema notices |
| A6 | Posted event with zero entries is not blocked live | OBSERVED | Medium | High | Latent invisible hole in the books (0 occurrences today) |
| A7 | `UPDATE` on a non-posted event does not recompute the digest | OBSERVED | Medium | High | A draft edited then posted carries a stale digest |
| A8 | `schema.sql:279-289` declares `prev_hash/hash` legacy and empty; live populates them via trigger | CONTRADICTED | Medium | High | Documentation and deployment disagree about the integrity model |
| A9 | Current JS/Rust postings cannot run against live (missing `fx_*` columns; missing `platform` schema) | OBSERVED | **Critical for planning** | High | Live is not the deployment target; "live" cannot be used to validate M15.2 behaviour |
| A10 | Declared chain (`schema.sql`) has the same timezone-dependent digest | OBSERVED | Medium | High | The defect would be inherited by any new chain built from this file |

---

## 11. What this investigation could not establish (and why)

| Question | Status | Missing evidence / what would be needed |
|---|---|---|
| Whether the 13 live events are business records to be preserved or disposable pilot data | **UNKNOWN** | An owner decision. The rows are real (`opening_balance`, `vendor_invoice INV-88213`, `payment_outgoing`), but the code that wrote them is not the current code |
| Whether any live row was ever re-hashed after an edit | UNKNOWN | Requires an audit trail on `ledger.events` that does not exist |
| Whether a fork ever occurred in a live crash window | UNKNOWN | Would need WAL/PITR archives; none exists in the repository |
| Whether entries were ever appended to a posted event live | UNKNOWN | Same: no audit of `ledger.entries` |
| Behaviour under concurrency | INFERRED | Reproducing a fork requires concurrent writes to the live DB — forbidden. The mechanism is read from the function body; nothing was mutated to test it |

---

*Investigation only. No schema change, no migration and no hash change is proposed or implied here. Nothing was modified, migrated, seeded, posted, repaired, committed or pushed.*
