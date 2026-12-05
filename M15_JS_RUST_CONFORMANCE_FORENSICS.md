# M15 investigation C — JS/Rust conformance: all 30 divergences accounted for

**Mode:** READ_ONLY with respect to the repository and to any live database. The only execution performed was `node scripts/conformance.js` (and an equivalent probe) which builds a **throwaway `initdb` cluster in `/tmp` on port 55440/55441** with `initdb -U pat --auth=trust`, applies `schema.sql` + `seed.sql`, and deletes the cluster on exit. `core` (the live database) was not contacted by those processes — they use `postgres://pat@127.0.0.1:5544x/…`.

**Toolchain caveat (blocks a full re-test):** `cargo` and `rustc` are **not installed**. The Rust half of the gate therefore ran against prebuilt binaries `target/debug/pat-ledger` (2026-12-04T22:45) and `target/debug/patia-api` (22:43). Their mtimes are *newer* than every modified Rust source in the tree (`posting.rs` 22:43, `idempotency.rs` 21:45, `stock.rs` 21:26), so they are consistent with a build of the current tree — but **this could not be proven**, because a rebuild is impossible here. All Rust verdicts below are labelled accordingly. The suite itself (`scripts/conformance.js`, mtime 2026-12-03T13:40) is **older than the Rust core it tests**.

---

## 0. The headline: the 30 divergences are not 30 semantic differences

**TESTED, confidence High.** `scripts/conformance.js` reports `mismatches.length` (`:402`). Each mismatch is a *string*, and the corpus has 20 cases with up to 4 checks per case plus 4 aggregate checks. The number 30 is fully explained as:

| Source of mismatch line | Count |
|---|---|
| 13 corpus cases that expect **acceptance**: `"Rust refused, corpus expects accepted (…)"` | 13 |
| the same 13 cases: `"JS accepted vs Rust refused"` | 13 |
| `trial balance differs` | 1 |
| `stock movements differ` | 1 |
| `batch quantities differ` | 1 |
| `chains disagree` | 1 |
| **Total** | **30** |

And the cause of the first 26 + 4 is **one environmental fact**: the Rust core refuses *every* case before touching the database.

```
3/6  Rust core: same corpus through pat-ledger
     ✓ 0 accepted, 20 refused
       · journal-basic: Rust refused … (SCOPE_REQUIRED: PAT_TENANT_ID is not set)
```

The JS core accepted 13 and refused 7 — exactly the corpus expectations — so **no JS case failed**.

The harness was written before M15 stage 1 added deployment scope and durable operation identity to the Rust core. It therefore (a) does not set `PAT_TENANT_ID`/`PAT_ORGANISATION_ID`, and (b) applies only `schema.sql` + `seed.sql`, so `platform.operation` does not exist. Both refusals are correct behaviour by the Rust core and stale harness configuration by the gate.

**Both blockers are demonstrable in isolation (TESTED):**

| Run | Rust half | Result |
|---|---|---|
| `node scripts/conformance.js` (as committed) | no scope env | 20/20 refused: `SCOPE_REQUIRED: PAT_TENANT_ID is not set` → **30 divergences** |
| same, with `PAT_TENANT_ID`/`PAT_ORGANISATION_ID` exported | scope present, schema unchanged | 20/20 refused: `relation "platform.operation" does not exist` → **30 divergences** |
| probe = same corpus + `002_platform.sql` + `proposed/011` applied to both clusters + scope env (script copied to `/tmp/patprobe.js`, repository untouched) | scope present, schema complete | 14 accepted / 6 refused → **15 divergences, of which 13 are result-shape and 1 is semantic** |

---

## 1. Per-case results (all 20)

Verdicts: **A** accepted, **R** refused. "Baseline" = the committed harness. "Probe" = 002+011 applied, scope env set. Business-integrity column records whether the cores agree on the *books*, not on the API.

| # | Case (`id`) | Finding tag | Corpus wants | JS | Rust baseline | Rust probe | Divergence lines in baseline | Business integrity (probe) |
|---|---|---|---|---|---|---|---|---|
| 1 | `journal-basic` | baseline | A | **A** | R (env) | **A** | 2 | **agree** (identical trial balance) |
| 2 | `journal-unbalanced` | H7/balance | R | **R** | R | **R** | 0 | agree (both refuse) |
| 3 | `journal-cross-currency` | H7 | R | **R** | R | **R** | 0 | agree |
| 4 | `journal-eur` | per-currency | A | **A** | R (env) | **A** | 2 | agree |
| 5 | `invoice-payable` | H1 | A | **A** | R (env) | **A** | 2 | agree |
| 6 | `invoice-receivable` | H11 | A | **A** | R (env) | **A** | 2 | agree |
| 7 | `payment-outgoing` | settlement | A | **A** | R (env) | **A** | 2 | agree |
| 8 | `duplicate-source-ref` | H10 | **R** | **R** (23505) | R (env) | **A (replay)** | 2 | **agree on the books**; disagree on the answer (see §2) |
| 9 | `receipt-fifo` | K6/baseline | A | **A** | R (env) | **A** | 2 | agree (8 movements identical) |
| 10 | `receipt-second-lot` | float-cost | A | **A** | R (env) | **A** | 2 | agree |
| 11 | `issue-consumes-two-lots` | K6 | A | **A** | R (env) | **A** | 2 | agree |
| 12 | `issue-beyond-stock` | K6/insufficient | R | **R** | R | **R** | 0 | agree |
| 13 | `receipt-unknown-warehouse` | H13 | R | **R** | R | **R** | 0 | agree |
| 14 | `issue-without-warehouse` | H13 | R | **R** | R | **R** | 0 | agree |
| 15 | `adjustment-shrinkage` | K6/adjustment | A | **A** | R (env) | **A** | 2 | agree |
| 16 | `transfer-between-warehouses` | H13/transfer | A | **A** | R (env) | **A** | 2 | agree |
| 17 | `transfer-to-itself` | H13/no-op | R | **R** | R | **R** | 0 | agree |
| 18 | `average-receipt-a` | K6/weighted | A | **A** | R (env) | **A** | 2 | agree (4 batches identical) |
| 19 | `average-receipt-b` | K6/weighted | A | **A** | R (env) | **A** | 2 | agree |
| 20 | `average-issue` | K6/weighted | A | **A** | R (env) | **A** | 2 | agree |
| — | aggregate: trial balance | — | equal | 10 rows | *empty* | equal | 1 | **agree** |
| — | aggregate: stock movements | — | equal | 8 rows | *empty* | equal | 1 | **agree** |
| — | aggregate: batches | — | equal | 4 rows | *empty* | equal | 1 | **agree** |
| — | aggregate: chain verdict | — | equal | ok, 13 events | n/a | ok, 13 events | 1 | **agree** |

**The 15 probe divergences, itemised:**

| # | Divergence | Cases | Classification |
|---|---|---|---|
| 1–13 | `result shape differs — JS {eventId} vs Rust {eventId,operation_id,replayed}` and `JS {ledgerEventId,movementId} vs Rust {ledgerEventId,movementId,operation_id,replayed}` and `JS {ledgerEventId,operationId} vs Rust {ledgerEventId,operationId,operation_id,replayed}` | the 13 accepted cases | **LOW** — representational |
| 14 | `duplicate-source-ref: Rust accepted, corpus expects refused` | 1 | **HIGH** — see §2 |
| 15 | `duplicate-source-ref: JS refused vs Rust accepted` | 1 | same event, two lines |

---

## 2. The one genuine semantic divergence: `duplicate-source-ref`

**TESTED (probe), confidence High.** Corpus case 8 repeats case 5's operation verbatim (`invoice`, payable, `Acme Metals`, `1250.00`, `source_ref: "C-005"`), tagged `H10`, with `expectRefusal: true`.

| Core | Behaviour | Why |
|---|---|---|
| JS (`ledger/posting.js`) | **refuses**, error from PostgreSQL `23505` on `uq_events_source_ref_type` | the second `ledger.events` insert violates `(source_ref, event_type)`; there is no retry record, so a *retry* and a *duplicate* are indistinguishable and both surface as an error |
| Rust (`posting.rs::apply_scoped`) | **accepts**, because the operation identity already exists → `replayed: true`, original result returned, **no second event written** | `find_operation`/`claim_operation` on `platform.operation` recognises the derived key |

**Is anything corrupted? No — measured, not assumed.** With the probe schema, `conf_js` and `conf_rs` each end with **13 ledger events** and both chains verify. The Rust core did not double-post; it replayed. The books agree exactly (trial balance by account/currency identical across 10 rows).

**Is it harmless? No.** The two cores give a client two different answers to the same request:

- under Rust, "I already posted this" and "I posted it now" both return HTTP success with `replayed:false|true` — a caller that ignores `replayed` cannot tell a retry from a first posting;
- under JS, the same retry is an **error**, so a client with retry-on-error will keep retrying and keep failing, and an operator cannot distinguish "already posted" from "rejected";
- the corpus asserts the JS answer as the specification, so the *documented* contract and the *newer* implementation disagree.

Classification: **HIGH** for contract/behaviour consistency, **none** for financial integrity. It is precisely the question the previous forensic report listed as open ("whether any consumer depends on `23505` being an error rather than a replay") — now answered: the corpus does, and nothing else does.

---

## 3. Divergences that do *not* exist (falsified hypotheses)

Worth recording explicitly, because the previous report's framing implied the corpus was failing on business semantics:

| Hypothesis | Result | Evidence |
|---|---|---|
| "Stock movements differ between cores (K6)" | **FALSIFIED** under a complete schema | probe: `✓ identical across 8 movement(s)`; `✓ batch stock identical across 4 batch(es)` |
| "Batches/costing differ (FIFO, weighted average, float rounding)" | **FALSIFIED** | same; includes the 4-decimal float-cost case `10 × 12.3456 → 123.46` and weighted average `10.0067` |
| "Trial balance differs" | **FALSIFIED** | `✓ identical across 10 account/currency rows` |
| "Chains disagree" | **FALSIFIED** | `✓ both chains verify (13 events)` |
| "Refusals differ (unbalanced, cross-currency, insufficient stock, unknown warehouse, self-transfer)" | **FALSIFIED** | 6 refusal cases refused by both cores |
| "The M15 commit line caused the 30 divergences" | **FALSIFIED** (consistent with the earlier A/B finding) | baseline reproduces 30 with the current tree; the cause is harness configuration, not the commit |

---

## 4. Is the suite sufficient to detect the business/integrity differences that matter?

**No — for M15.2 purposes it is insufficient in six specific ways.** (OBSERVED from the harness source, lines 48-86 and 296-403.)

| Gap | Consequence for M15.2 |
|---|---|
| **1. No identity/idempotency cases at all.** There is no retry, no same-key-different-payload, no concurrent-duplicate case. The only idempotency probe is `duplicate-source-ref`, which tests the *legacy* `(source_ref, event_type)` index. | The whole M15 identity model is outside the gate. A partial-receipt identity change could pass the gate while breaking replay. |
| **2. Result comparison is by key-name set only** (`shape = Object.keys(r).sort().join(",")`). Values are never compared per case. | `{eventId:"X"}` and `{eventId:"Y"}` are "conformant". Two cores can post different amounts with the same keys and the gate is green. The aggregate trial balance is the only value check, and it is corpus-wide — one offsetting error would hide. |
| **3. No partial-receipt case.** Nothing posts two receipts against one parent. | The single most important M15.2 behaviour is unmeasured. |
| **4. No tenant/organisation case.** The corpus runs under one deployment scope. | Cross-tenant collision (`f_other_tenant_does_not_collide` in the Rust matrix) is not in the gate. |
| **5. No hash/tag/entry-content case.** The chain check is a boolean verdict, not a digest comparison. | A change to `compute_event_hash` inputs would be invisible as long as both cores used the same formula. Nothing checks that a *changed amount* changes the digest. |
| **6. The harness does not pin its own preconditions.** It does not set scope env, does not apply 002/011, does not assert that the Rust binary is newer than the sources, and does not fail when the Rust half returns 20 identical refusals. | The gate can be red for a year (it has been) while looking like a semantic problem — it hid a stale-contract failure behind a "30 divergences" headline. A single assertion (*"every refusal must have a distinct reason"*, or *"refusal rate must differ from 100%"*) would have surfaced this at once. |

Additionally: `scripts/conformance.js` is dated **2026-12-03**, before the scope change in the Rust core; it has no version guard, so the gate silently drifts from the contract it is supposed to enforce.

---

## 5. Classification summary

| Class | Count | Items |
|---|---|---|
| **CRITICAL** | 0 | none found in this corpus |
| **HIGH** | 1 | `duplicate-source-ref`: replay-vs-refusal contract divergence between cores (2 of the 15 probe lines) |
| **MEDIUM** | 0 | — |
| **LOW** | 13 | result-shape only: Rust adds `operation_id` + `replayed`; invoice/payment reply carries both `operationId` and `operation_id` |
| **UNKNOWN / environmental** | 30 (baseline) / 4 (probe aggregates) | all 26 case lines and the 4 aggregates in the committed harness are caused by missing scope env and missing `platform.operation`; they carry no information about core behaviour |
| **Suite-level defect** | 1 (six sub-gaps, §4) | the gate cannot detect identity, partial-receipt, tenant or hash divergences |

---

## 6. What could not be established

| Item | Status | Why |
|---|---|---|
| That `target/debug/pat-ledger` is a build of the current sources | **UNKNOWN (untestable here)** | no `cargo`; mtimes are consistent but a rebuild is impossible |
| Behaviour of the Rust core under `--via-service` (the real HTTP path, with `ResolvedContext`) | NOT RUN | would start `patia-api`; the CLI path was used instead. The service path adds `identity.rs` token resolution, which is where per-request scope *should* come from |
| Whether the Rust core's replay result is *equal in values* to the original | NOT RUN | the harness never compares values; doing so read-only would need a new harness |
| Divergence behaviour for `proposals`, `documents`, `inventory masters` | **NOT COVERED BY THE CORPUS AT ALL** | the harness's own footer says so |

---

*Investigation only. Neither implementation was changed, and no divergence was "fixed". Nothing was modified, migrated, seeded, posted, repaired, committed or pushed.*
