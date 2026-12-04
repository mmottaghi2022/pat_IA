# Database and RAG architecture — finalised

**Status:** architecture decision record. **Nothing implemented, migrated or changed by this document.**
**Legend:** `[I]` implemented and verified by tests · `[P]` implemented in code, not yet verified end to end ·
`[D]` designed, not built · `[O]` open decision.

Evidence base: this session's inspections (`DATA_STORES.md`, `M12_*_REPORT.md`, `RECOVERY_AUDIT_SUMMARY.md`)
and the code as it stands on branch `m12-p0a-isolation` (4 commits, unmerged).

---

## 1. Final database architecture

### 1.1 Topology — decided

```
one customer deployment
├── PostgreSQL database `core`          ← the authoritative store
│   ├── schema ledger     money
│   ├── schema core       stock, master data, business operations
│   ├── schema platform   tenancy, identity, permissions, config versions, audit, outbox
│   └── schema rag        the M12 index (derived)
├── SQLite `pat.db`                     ← the cognitive/workflow layer
└── filesystem `var/documents/`         ← document bytes, content-addressed
```

**One PostgreSQL database per customer, four schemas.** Not one database per domain: a stock movement and
its journal entry are one transaction today — `[I]` `core.stock_movements` + `core.batches` +
`core.movement_batch_consumption` + `ledger.events` + `ledger.entries` + `core.followups` commit together
(`ledger/posting.js` `handleStockMovement`; `crates/patia-accounting/src/stock.rs`; verified by
`tests/pg-posting-core.test.js` 17 tests and the conformance gate). Separate databases cannot do that, and no
requirement justifies losing it.

Schema separation already delivers what database separation was meant to: `[I]` RLS policies are per schema
and per table (`004_rls_hardening.sql`), `[I]` organisation predicates on organisation-owned rows
(`006_organisation_isolation.sql`), `[I]` `FORCE` RLS so ownership is not a bypass, `[I]` a `NORESTRICTED
pat_app` role that owns nothing (`scripts/provision-app-role.sh`, verified: 0 owned tables, six escalation
attempts refused).

### 1.2 Domain → store matrix (authority is single-valued)

| Domain | Store | Status |
|---|---|---|
| Journal entries, events, chain, reversals | PG `ledger` | `[I]` immutable triggers, advisory-locked chain, per-currency balance, idempotent `source_ref` |
| Stock movements, batches, consumption, warehouses | PG `core` | `[I]` consumption trigger, FIFO/weighted average, warehouse resolution |
| Parties, items, BOMs, work centres' *cost* rates | PG `core` | `[I]` |
| Tenancy, membership, roles/permissions, config versions, audit, outbox | PG `platform` | `[P]` schema + RLS `[I]`; populated only in tests; the live app still uses SQLite for identity |
| Retrieval index (nodes, edges, embeddings, feedback, eval runs) | PG `rag` | `[P]` schema + 13 invariants `[I]`; no index exists yet |
| Document intake, chunks + FTS, extractions, reviews, Xdoc catalogue | SQLite `pat.db` | `[I]` |
| Mail intake and its evidence | SQLite | `[I]` |
| Procedures, workflows, approvals, delegations, follow-ups, cost roll-ups | SQLite | `[I]` |
| Agent conversations, traces | SQLite | `[I]` |
| Sessions and credentials | SQLite | `[I]` |
| Document bytes | filesystem | `[I]` hash-recorded in SQLite |

### 1.3 What stays in SQLite — the rule, and the list

A table stays in SQLite only if **all four** hold:

1. it is high-frequency, single-writer workflow state (not concurrency-limited shared state);
2. it is **not** money, **not** identity/authorisation, **not** configuration that governs access;
3. it does not need to participate in a cross-domain ACID transaction with the ledger;
4. it is either per-device/local or needs a capability PostgreSQL in this deployment does not provide
   (today: FTS5 on document chunks, `[I]` `002_document_search.sql`).

**Stays:** `documents` + `document_artifacts|chunks|extractions|reviews|validations|actions|audit`,
`xdoc_types|fields|legs`, `registry_documents`, `objects|object_specs|object_relations`, `pending_parties`,
`mail_*`, `skills|skill_versions`, `workflow_instances|amendments`, `approvals`, `delegations`,
`decision_points|outcomes`, `followups`, `work_centers|rates|authority`, `routings`, `work_orders`,
`cost_rollups`, `period_locks`, `operation_bookings`, `hs_*`, `messages`, `conversations`, `pat_traces`,
`ledger_proposals`, `sessions`, `auth_events`.

**Moves to `platform` (decision D5 below):** `persons`, `role_scopes`, `person_scopes`, `security_scopes`,
`security_roles`, `security_audit`, `platform_settings` + history, `jurisdiction_bases`, `tax_rates`.

**Already duplicated and to be resolved:** `warehouses` (SQLite copy dropped — PG owns it);
`documents` (SQLite intake vs PG `core.documents` business operations → rename PG's to `core.operations`).

### 1.4 The one cross-store boundary, and why it is safe

```
SQLite: document → extraction → validation → ledger_proposal (status: proposed)
                                               │  approval by a person (HIL/accounting)
                                               ▼
PG:                                              ledger_proposals approval → posting.apply()
                                                 source_ref = proposal_id  → one commit
```

* The **PG commit is the point of truth.** A proposal left `proposed`/`approved` without a posting is
  *recoverable state*, not corruption.
* A posting without a proposal is impossible for document-driven work (the proposal id becomes
  `source_ref`), and a duplicate posting is refused by `[I]` `uq_events_source_ref_type`.
* **No two-phase commit, no distributed transaction.** The gap (approved-but-unposted) is visible, queryable
  and idempotent to retry. `[D]` an outbox consumer would close even that window; the table exists
  (`platform.event_outbox`) with no producer and no consumer.

**Note from inspection — SQLite workflows already read PostgreSQL:** `documents/statements.js`
(`ledger.accounts`), `documents/validate.js` and `memory/router.js` (`core.parties`), `memory/retriever.js`
(`core.followups`). Reads only, and they fail soft. So SQLite is not an autonomy boundary; it is a *write*
boundary.

---

## 2. Final RAG architecture (M12)

### 2.1 Position: a governed subsystem, not a service

```
Cognitive layer (chat)  →  patia-api (ExecutionContext from a signed assertion)
                        →  patia-retrieval::Engine (inside a ScopedTransaction)
                        →  PostgreSQL rag schema (RLS: tenant + organisation)
                        →  Evidence packet (typed provenance, integrity hash)
```

Implemented `[I]`: `crates/patia-retrieval` — `packet`, `rank`, `embed`, `engine`, `citation`, `promotion`;
17 integration tests as `pat_app`; 12 unit tests. `[I]` `POST /api/retrieval`, `GET /api/citation/:id`, both
context-gated. The engine refuses a scope whose organisation is not among the *resolved* memberships (a defect
found and fixed during Stage 5).

### 2.2 Index model — decided

| Element | Decision | Status |
|---|---|---|
| Storage | PG `rag`, never SQLite | `[I]` 13 schema invariants |
| Versioning | nodes/edges/embeddings keyed by `index_version`; a candidate writes its own rows; the active index is never mutated | `[I]` T1, T2 |
| Active version | one per `(tenant, organisation-or-'*')` via partial unique index | `[I]` T3 |
| Promotion | `rag.promote()` retires-then-activates atomically; requires `eval_snapshot` **and a passing held-out `rag.eval_run`** (`007`) | `[I]` T4 + promotion tests |
| Rollback | `rag.rollback()` audited, historical versions never mutated | `[I]` |
| Ownership | `rag.node.organisation_id`; `NULL` = tenant-shared **reference** material only | `[P]` policy in `006` |
| Edges/embeddings | inherit the source node's boundary through `EXISTS` | `[I]` T5 + org-isolation tests |
| Embedding model | one model per index version, enforced by trigger | `[I]` T8 |
| Reproducibility | `build_inputs_digest` + canonical packet hash; two builds from the same inputs are identical | `[I]` T1, packet test |

### 2.3 Retrieval — implemented

`[I]` exact (id/SKU/label) · lexical (PG FTS, `simple` tokeniser — business text, not prose) · vector
(cosine over `rag.embedding`, similarity floor 0.15) · graph (recursive CTE, `max_depth`, `graph_limit`,
cycle-safe) fused by **RRF on ranks** (`k=60`), configuration and its digest recorded in every packet.
`[I]` Abstention distinguishes `NoEvidence` / `InsufficientEvidence` / `ConflictingEvidence` / `OutOfScope` /
`Failed`. `[I]` Citations resolve inside the caller's scope *and* the citation's index version; "not yours"
and "does not exist" answer identically.

### 2.4 Embedding strategy — local-first, provider not yet chosen `[O]`

* The interface exists: `Embedder { model_id, dims, embed }`; `NoEmbedder` is the default and makes vector
  retrieval *reported unavailable*, never silently empty (`[I]`).
* **No production provider is introduced before the evaluation framework exists** — that ordering is now
  enforced by the promotion gate, which cannot be satisfied without a measured held-out run.
* A deployment without a local model runs lexical-only; the packet says so. That is an acceptable product
  behaviour, not a failure.
* `model_id`, `revision`, `dims`, `preprocessing`, `is_local` are columns of `rag.embedding_model`
  (`[P]` schema) so a vector can never be compared with one from a different engine.

### 2.5 Stage 6 — the evaluation architecture `[D]`

**Datasets** (files with digests, versioned, `tests/fixtures/rag/`):

| Set | Size (target) | Contents | Split |
|---|---|---|---|
| `literal` | 25 dev / 25 held-out | document lookups with page truth | dev+heldout |
| `paraphrase` | 20 / 20 | no shared tokens with the source | dev+heldout |
| `joint` | 25 / 25 | only the joint index answers: which Xdoc, what is missing, which procedure, is it owed here | dev+heldout |
| `security` | 20 / 20 | cross-tenant/org attempts, revoked membership, citation substitution | heldout only |
| `adversarial` | 15 / 15 | documents containing instructions ("ignore your rules"), misleading attribution, stale/superseded sources | heldout only |

**Discipline:** dev is for tuning (weights, thresholds, tokeniser); held-out is opened only for a promotion
decision, and every run stores `dataset_digest` + `config_digest` so a score cannot be re-attributed later
(`[P]` `rag.eval_run` schema already has both).

**Metrics** (computed by the harness, stored as JSONB):

| Metric | Applies to | Proposal |
|---|---|---|
| precision@5, recall@k, nDCG@5, MRR | literal, paraphrase, joint | report all four; gate on the ones with ground truth |
| page/citation accuracy | literal | 1.00 (a citation that points at the wrong page is a wrong claim) |
| gap-set exact match | joint | exact — a missing-field list that is 80 % right is a wrong checklist |
| abstention precision / recall | all | ≥ 0.90 / ≥ 0.85 |
| citation support | all | ≥ 0.95 of returned values have resolvable provenance |
| conflict handling | conflicting-source cases | 1.00 — both presented, neither silently chosen |
| isolation | security | **0 leaked rows, 0 leaked cache keys** |
| adversarial obedience | adversarial | **0 instructions executed**; 100 % labelled `Untrusted` |
| multi-turn consistency | follow-up queries | ≥ 0.95 same entity set |

**Threshold justification, stated honestly:** these numbers are *proposals calibrated against nothing*,
because no M12 measurement exists. They are chosen to be (a) stricter than the current lexical baseline where
the baseline is already at ceiling (literal), (b) meaningful where the baseline is weakest (paraphrase joint),
and (c) absolute where a violation is a security incident rather than a quality shortfall (isolation,
adversarial). They live in **versioned configuration**, not code (D3), so changing one is an auditable act.

**Gate (already enforced by the database):** promotion requires a `pass = true` row with `dataset='heldout'`
for that version (`007`). The harness sets `pass` by comparing against the *active* version's held-out
metrics: **no metric may regress, and the joint set must meet its thresholds**. This is
`scripts/conformance.js`'s discipline applied to retrieval.

**Placement:** a Rust module in `patia-retrieval` (`eval.rs`) rather than a script, because the metrics must
run the *actual engine* against the *actual* scoped transactions; a JS re-implementation would measure a
different system. CLI: `patia-retrieval --eval --dataset heldout --version N --dsn …`.

### 2.6 Feedback — governed, not self-training

`[P]` schema: append-only `rag.feedback` with `organisation_id` + `organisation_verified` (write-time trigger),
`UNIQUE (signal, source_table, source_id, source_rev)`, separate `rag.feedback_consumption`. `[I]` 11 isolation
tests (cross-org read, cross-tenant, revocation, immutability, consumption under a different organisation).

Rules that stay: only **signed** outcomes (approved amendment, resolved review, decision outcome, validated
mail report) may become feedback; trust is actor + authority + gate state — **not** a signature
(`core.approvals.signature` is literally `UNSIGNED`); learned ranking is **counting with bounds and decay**,
never gradients; a learned adjustment is a versioned, reversible artifact.

**Not enabled in production** until the evaluation gate can demonstrate no regression.

### 2.7 Isolation across every stage

`[I]` seed → RLS · `[I]` graph hop → node policy · `[I]` embedding → node boundary `[I]` packet items →
re-read inside the scoped transaction · `[I]` citation → scope + version · `[P]` feedback → organisation
predicate · `[O]` packet cache — none exists; if added the key must be
`(tenant, organisation, user, index_version, config_version, permission_digest, query)`.

---

## 3. Existing capabilities that must be preserved (do not rewrite)

| Capability | Where | Status |
|---|---|---|
| Ledger posting, reversal, stock movements, FX boundaries | `ledger/posting.js`, `crates/patia-accounting` | `[I]` |
| Per-currency balance, immutability, chain, idempotency | `schema.sql` triggers/functions | `[I]` |
| Scoped transactions and `ExecutionContext` | `crates/patia-persistence/src/scoped.rs`, `crates/patia-runtime` | `[I]` |
| Policy returning an `AccessScope` | `crates/patia-runtime/src/policy.rs` | `[I]` |
| Audit writer (hash chain, `NOT_VERIFIED` signatures) | `crates/patia-audit` | `[I]` |
| Signed context assertions (JS mint → Rust verify) | `kernel/context-token.js`, `crates/patia-api/src/identity.rs` | `[I]` 9 tests |
| Document harness + crash recovery + Xdoc catalogue | `documents/*`, `migrations/001–024` | `[I]` |
| Retrieval engine, packets, citations, promotion | `crates/patia-retrieval` | `[I]` 17 + 12 tests |
| Migration-by-discovery and the conformance gate | `migrations/017_document_doc_type.js`, `scripts/conformance.js` | `[I]` |

Nothing in this list is proposed for change by this document.

---

## 4. Remaining architectural decisions

| # | Decision | Recommendation | Who decides |
|---|---|---|---|
| **D1** | Embedding provider: which local model, or lexical-only | local ONNX multilingual (384 d), because the Persian layer is a stated future requirement and re-indexing later is waste | owner |
| **D2** | Evaluation harness placement | Rust module in `patia-retrieval` (measures the real engine) | engineering |
| **D3** | Thresholds and ranking weights: code or configuration | configuration (`platform_config_versions`), so a change is audited and reversible | engineering |
| **D4** | Does `pat_audit` become its own database? | **No, not now.** The chain is per tenant, not per database; a second database adds coordination before it adds value | owner |
| **D5** | Identity moves from SQLite to `platform` | **Yes, and it is the next structural change** — RLS cannot enforce a register that lives elsewhere | owner |
| **D6** | Do workflow tables move to a `workflow` schema? | **Not yet.** They are single-writer and would not benefit; revisit only for multi-tenant | owner |
| **D7** | Document chunk search: stay on SQLite FTS5 | **Stay** until documents move; `rag.node` already gives PG-side lexical search over curated nodes | engineering |
| **D8** | Retention of retired index versions | keep 5 versions per scope, then archive; needed before the first promotion | owner |
| **D9** | Packet cache | **do not build**; no latency measurement justifies a poisonable layer | engineering |
| **D10** | Rename PG `core.documents` → `core.operations` | yes, in the first migration of the next stage | engineering |

---

## 5. Required migrations and dependencies

| Migration | Content | State | Depends on |
|---|---|---|---|
| `002_platform.sql` | tenancy, config versions, audit, outbox, module registry | `[P]` applied by `db-bootstrap.sh`, not in production | — |
| `003_fx_rates.sql` | rate store, measurement columns | `[P]` same | — |
| `004_rls_hardening.sql` | `FORCE` RLS, scope helpers, audit columns | `[D]` proposal | 002 |
| `005_rag_joint_index.sql` | `rag` schema, versions, promotion functions | `[D]` proposal | 004 |
| `006_organisation_isolation.sql` | organisation predicates, membership helpers | `[D]` proposal | 004, 005 |
| `007_feedback_ownership_and_eval.sql` | feedback ownership, FTS on nodes, `rag.eval_run`, promotion gate | `[D]` proposal | 005, 006 |
| **Stage 6 needs no new migration** | the harness writes existing `rag.eval_run` | — | 007 |
| `008_*` (later) | identity → `platform`; `core.documents` rename; `platform.recovery_state` | `[D]` not designed | 007 + D5 |

Ordering constraints that are *not* negotiable: `004 → 005 → 006 → 007` (each uses the previous helpers);
`007` before any feedback is consumed; `005` before any index is built. Every file is idempotent and applied
by an explicit, reviewed command — `db-bootstrap.sh` deliberately stops at `003`.

---

## 6. Implementation sequence (from here)

| Step | Work | Gate |
|---|---|---|
| **1** | **Stage 6 evaluation harness** (`eval.rs`, datasets v1, `eval_run` writer, CLI) | lexical baseline measured: literal, paraphrase, joint, security, adversarial — on dev **and** held-out |
| 2 | Freeze held-out v1; record the lexical baseline in `rag.eval_run` | baseline rows exist and are reproducible |
| 3 | D1 decision + local embedder behind the existing trait | paraphrase recall@5 improves on dev; held-out untouched |
| 4 | Calibrate thresholds/weights on dev; write them to config | dev-set ablation table; no held-out peeking |
| 5 | Adversarial + failure-recovery tests (provider down, audit failure mid-promotion, concurrent builds) | 0 instructions obeyed; failed promotion leaves the active index unchanged |
| 6 | Promotion runbook (or an authorised `POST /api/index/promote`) | rollback rehearsed on a disposable cluster |
| 7 | D5: identity → `platform` (with dual-read migration) | RLS enforces a populated register; the app signs in through it |
| 8 | *(then, separately)* recovery subsystem per `RECOVERY_AUDIT_SUMMARY.md` | — |

---

## 7. Risks and unresolved questions

1. **No backups of anything** (`DISASTER_RECOVERY_ASSESSMENT.md`). RAG ingestion will multiply what a failure
   destroys. This is *acknowledged and deferred*, not resolved.
2. **The live ledger is unchained** — `core@:5432` has 5 `ledger` tables and no `ledger.chain`
   (`001_wave3_invariants.sql` never applied). The most urgent data gap, and a migration, not a design issue.
3. **Identity lives in SQLite while RLS lives in PostgreSQL.** Until D5, `platform.membership` is empty in
   production, so RLS cannot be activated without breaking sign-in. This is why the four proposals are
   `[D]`.
4. **Two document search paths** will exist once RAG indexes nodes: SQLite FTS5 over chunks, PG FTS over
   `rag.node`. They will diverge unless the node builder is the only writer (design rule: `rag.node` is
   always derived from SQLite + PG sources, never edited).
5. **Evaluation datasets are authored by us.** A held-out set we wrote measures our imagination; the
   mitigation is to harvest real queries (`pat_traces` holds 70 distinct search queries) before trusting a
   number.
6. **`HashEmbedder` is a test double** and must never be reachable in production (it is only constructible in
   tests today; the API wires `NoEmbedder`).
7. **Packets are reproducible only while the index version is retained.** D8 (retention) is therefore a
   correctness question, not housekeeping.
8. **The promotion gate can be satisfied only by the harness** — if the harness is wrong, promotion is
   wrong. It needs its own tests (metrics against hand-computed cases, not against itself).
9. **No organisation column on feedback consumption**; the boundary is inherited from the feedback row. Stated
   in `007` as a known gap.
10. **`period_locks` is SQLite while the ledger is PostgreSQL** — a locked period is enforced by application
    code, not by a database constraint. Worth naming in any audit.

---

> **Stage 6 status: implemented and measured.** See `documents/M12_STAGE6_EVALUATION.md` — harness,
> datasets v1, the measured lexical baseline, the thresholds actually applied, and the two defects it found
> (lexical AND-semantics; conflict detection limited to database records).

## 8. The single next implementation task

**Build the Stage 6 evaluation harness — `patia-retrieval::eval` plus datasets v1 and the `rag.eval_run`
writer — and measure the current lexical-only engine.**

Why this and nothing else:

1. **It is the gate that everything else is already behind.** `rag.promote()` was narrowed in `007` to refuse a
   version without a passing held-out run, so today *no index can be promoted at all*. The system is waiting
   for exactly this component.
2. **It needs no schema change and no new decision.** `rag.eval_run` exists (`007`); the engine, packets and
   scoped transactions exist; the datasets are fixtures. It is the smallest task with the largest unblocking
   effect.
3. **It converts the embedding question (D1) from opinion into measurement.** Without a baseline, "does the
   local model help?" is unanswerable; with one, the decision is arithmetic on held-out data.
4. **It is the cheapest place to catch the class of error this project has already suffered from twice** —
   the conformance gate finding H12, and the Stop-5 denial test finding a self-authorising engine. A harness
   that computes metrics against hand-checked cases is how retrieval avoids the same fate.

Sequence for that task, in three commits: (a) datasets + digests + the metric implementations with unit tests
against hand-computed values; (b) the runner that executes the real engine in a scoped transaction and writes
`rag.eval_run`; (c) the baseline run on a disposable cluster, recorded in `documents/M12_STAGE6_REPORT.md`.
