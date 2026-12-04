# M12 Stage 5 — retrieval, evidence packets, governed promotion (implementation report)

**Branch:** `m12-p0a-isolation` (unmerged) · **New commits:** 1 (this stage)
**Database:** PostgreSQL only; every test ran on throwaway clusters as `pat_app`.
**Status:** the retrieval path works end to end on disposable PostgreSQL; **promotion is gated but nothing
yet produces the measurements it demands** (§F, §I).

---

## A. Executive result

**Completed and tested**

| Deliverable | State |
|---|---|
| 5.1 feedback ownership | ✅ migration 007 + 11 isolation tests |
| 5.2 retrieval engine (exact, lexical, vector, hybrid RRF, abstention) | ✅ implemented; 17 integration tests + 12 unit tests |
| 5.3 organisation-safe graph traversal | ✅ bounded, version-pinned, policy-constrained, cycle-safe |
| 5.4 evidence packets | ✅ typed provenance, canonical integrity hash, conflicts, abstention, trust labels |
| 5.5 citation resolver | ✅ scoped, version-pinned, no existence disclosure |
| 5.6 governed promotion + audit | ✅ atomic with the audit event, refuses an unmeasured version, rollback audited |
| 5.7 API integration | ✅ `POST /api/retrieval`, `GET /api/citation/:id`, context-gated |

**Incomplete**

1. **No production embedding provider.** The vector path exists (cosine over `rag.embedding`, similarity
   floor, RRF) and is exercised by a deterministic test embedder, but no local model is wired, so a real
   deployment runs lexical-only and every packet says `unavailable: ["vector: no embedding provider
   configured"]`.
2. **No evaluation harness.** `rag.eval_run` exists, `promote()` *requires* a passing held-out run, and the
   audit event records its id and metrics — but nothing yet computes precision@5/nDCG@5/abstention over a
   held-out dataset. **Promotion is therefore correctly blocked by a gate with nothing behind it.** This is
   the largest gap and the first item of Stage 6.
3. **Promotion is not exposed over HTTP.** It is a crate API (`promotion::promote`/`rollback`) used by tests;
   exposing it needs the `rag:index-admin`/`rag:promote` route and an operator decision.
4. **Adversarial-document tests not written.** Retrieved text is labelled `Trust::Untrusted` and asserted as
   such, but no test injects "ignore your instructions" content end to end through the packet.
5. **Failure/recovery coverage is partial.** Tested: refusal without a held-out pass, atomicity of
   promotion + audit, rollback. Not tested: audit-writer failure mid-promotion, concurrent candidate builds,
   embedding-provider outage during a query, source deletion between packet and citation.

**End-to-end on disposable PostgreSQL?** Yes for retrieval, graph, packets, citations and promotion — through
the real `pat_app` role, RLS, scoped transactions, policy and the API socket.

**Ready for production-readiness review?** Not yet: item 2 must exist before "measured promotion" means
anything, and item 1 must be a decision (local model, or lexical-only declared as the product behaviour).

---

## B. Architecture

| Component | Change |
|---|---|
| `patia-retrieval` (**new crate**) | the M12 engine: `packet`, `rank`, `embed`, `engine`, `citation`, `promotion`. Rationale: it is a bounded context with its own contracts, and it must not live in the HTTP layer or in the runtime; it duplicates nothing — it *uses* persistence, runtime policy and audit. |
| `patia-audit` | `canonical_json` made public (the packet hash needs the same canonicalisation the chain uses — one implementation, not two). `record()` already existed. |
| `patia-api` | `POST /api/retrieval`, `GET /api/citation/:id`; both gated by the existing context resolution; `App` gains `engine()`/`scope_ids()`; new dependency on `patia-retrieval`. |
| `patia-persistence` | `Database::scoped` is generic over the caller's error type (`E: From<DbError>`) — needed by the engine and the promotion path to keep their own error types. |
| `patia-runtime` | `Permission::from_scope` (membership scope → permission). |

**ExecutionContext propagation:** assertion → `identity::resolve` (memberships + permissions from
`platform.membership`) → `ExecutionContext` + `AccessScope` → `ScopeIds` (which now **carries the resolved
memberships**) → `Database::scoped` → RLS. The engine refuses a scope whose organisation is not among the
resolved memberships, so it cannot authorise itself (a defect the denial test found, §I).

**API contracts**

```
POST /api/retrieval          { "query": "…" }            → 200 { ok, packet } | 401 CONTEXT_REQUIRED |
                                                           403 RETRIEVAL_DENIED | 409 NO_ACTIVE_INDEX
GET  /api/citation/:node_id                              → 200 { ok, citation } | 401 | 403 |
                                                           404 CITATION_NOT_VISIBLE | 410 CITATION_UNAVAILABLE
```
No route accepts a tenant or organisation; both come from the assertion and the membership register.

---

## C. Database

| Migration | Purpose |
|---|---|
| `migrations/pg/proposed/007_feedback_ownership_and_eval.sql` (**new**) | feedback organisation ownership + write-time verification trigger + isolation policy; generated `tsvector` on `rag.node` + GIN index; `rag.eval_run` (append-only, RLS); `rag.promote()` narrowed to require a **passing held-out** run. |

**Feedback ownership.** `organisation_id UUID` (nullable) + `organisation_verified BOOLEAN NOT NULL DEFAULT
false`. New rows must be verified (BEFORE INSERT trigger), so the unresolved state cannot recur; historical
rows stay `NULL/false` and are readable only by a tenant-wide reader — never attributed to an organisation
that happens to ask. The append-only trigger (005) is what prevents ownership being changed later. Feedback
consumption stays in its own table and inherits the feedback's boundary through an `EXISTS` predicate; there
is no duplicated ownership column to drift.

**Policies.** `rag_feedback_isolation` (read: owned via `may_read_organisation`, unresolved via the
tenant-wide flag; write: own organisation + verified + `may_write_organisation`),
`rag_feedback_consumption_isolation`, `rag_eval_tenant_isolation`.

**Indexes/constraints.** `idx_rag_feedback_org`, `idx_rag_node_search` (GIN), `uq_rag_one_active_per_scope`
(from 005, exercised again by the promotion tests), unique feedback idempotency key (from 005).

**No live migration was applied.** 007 is under `proposed/` and is applied only by `scripts/ci-retrieval.sh`.

---

## D. Retrieval

| Method | Implementation | Notes |
|---|---|---|
| exact | node id, source id, or label equality | ranked like any method, so it fuses rather than dominating |
| lexical | PostgreSQL FTS (`to_tsvector('simple', …)`, `websearch_to_tsquery`, `ts_rank`) | `simple` deliberately: business text with SKUs and Spanish/Dutch terms; a stemmer would change matches silently |
| vector | cosine over `rag.embedding`, per-version model, similarity floor 0.15 | availability reported per packet; no provider ⇒ reported unavailable, not silently empty |
| hybrid | Reciprocal Rank Fusion (k=60) | ranks, not scores: the audit rejected mixed-scale weights; k and all limits live in `RetrievalConfig` and its digest is recorded in every packet |
| graph | recursive CTE over `rag.edge`, `max_depth`, `graph_limit` | edges are RLS-bounded, so a hop into another organisation returns no row |
| abstention | `Evidence` / `NoEvidence` / `InsufficientEvidence{best,floor}` / `ConflictingEvidence` / `OutOfScope` / `Failed` | conflicts are detected when two items cite the same record at different `source_rev`; the packet keeps both |

Reproducibility: the packet is sealed with SHA-256 over a canonical JSON of its content (index version,
config digest, query, items, outcome). Two identical runs produce an identical `packet_id` — asserted, not
claimed. `signature: "NOT_VERIFIED"` is recorded in every packet.

---

## E. Evidence

* **Packet schema:** `Packet { packet_version, packet_id, tenant, organisation, actor, request, index_version,
  configuration_version, config, config_digest, query, items, outcome, unavailable, integrity }`.
* **Provenance (typed):** `DocumentPage{document_id,page,self_ref,sha256}` · `DbRecord{table,primary_key,row_version}`
  · `Registry{registry_id,layer}` · `Procedure{skill_id,version}` · `SignedOutcome{source_table,source_id,actor,authority}`.
  A database fact cites a row, never a page (audit D7).
* **Trust:** `Untrusted` / `Internal` / `Signed`, labelled per item; retrieved text is never an instruction.
* **Integrity:** canonical-JSON SHA-256; explicitly *not* a signature.
* **Organisation isolation:** packets are built inside one scoped transaction; every item is re-read under the
  policy; the assembler records what it saw (`organisation_id` per item) and a test asserts another
  organisation's evidence never appears.
* **Citations:** resolve inside the caller's scope and the citation's own index version; `NotVisible` for both
  "not yours" and "does not exist"; `Unavailable` when the version is no longer retained.

---

## F. Governance

* **Promotion conditions implemented:** version state machine, `eval_snapshot` present, **a passing held-out
  `rag.eval_run` for that version**, and the audit event written **in the same transaction** via
  `patia_audit::record` — if the audit insert fails, the promotion rolls back. The database function refuses
  to fabricate a chain event; the service writes it.
* **Audit payload:** previous version, new version, eval run id, its metrics, authorising actor, authority,
  `signature: NOT_VERIFIED`.
* **Rollback:** retained versions only, audited, previous version recorded, historical versions never mutated.
* **Evaluation:** **not implemented** beyond the schema and the gate. No metrics are computed; no dev/held-out
  datasets exist for M12; no thresholds are proposed because proposing thresholds without measurement is the
  practice the audit forbade. This is stated rather than papered over.

---

## G. Test results (all on throwaway PostgreSQL, application suites as `pat_app`)

| Suite | tests | pass | fail | skip | todo |
|---|---|---|---|---|---|
| JavaScript (full, `npm test`) | 648 | 561 | 0 | 84 | 3 |
| Rust (workspace, `cargo test`) | 160 | 160 | 0 | 0 | 0 |
| **feedback ownership + isolation** (`tests/feedback-org.test.js`) | 11 | 11 | 0 | 0 | 0 |
| **retrieval / graph / packet / citation / promotion** (`patia-retrieval/tests/retrieval.rs`) | 17 | 17 | 0 | 0 | 0 |
| retrieval unit tests (packet 4, rank 5, embed 3) | 12 | 12 | 0 | 0 | 0 |
| API retrieval + citation + context (`patia-api/tests/context.rs`) | 11 | 11 | 0 | 0 | 0 |
| tenant isolation (regression) | 15 | 15 | 0 | 0 | 0 |
| organisation isolation (regression) | 9 | 9 | 0 | 0 | 0 |
| RAG schema invariants (regression) | 13 | 13 | 0 | 0 | 0 |

`scripts/ci-retrieval.sh`: **all Stage 5 groups passed**. `ci-isolation`, `ci-context`, `ci-org-isolation`,
`ci-rag-schema`: all PASS. JS skips (84) are the PostgreSQL-gated suites with no DSN plus the pre-existing
docling/corpus gates; they run in the harnesses.

No test expectation was weakened. Four were corrected because the tightened policy made the old assertion
wrong, and each is named in §I.

---

## H. Changed files

| Path | Purpose |
|---|---|
| `migrations/pg/proposed/007_feedback_ownership_and_eval.sql` | feedback ownership, FTS index, `rag.eval_run`, promotion gate |
| `crates/patia-retrieval/{Cargo.toml,src/{lib,packet,rank,embed,engine,citation,promotion}.rs}` | the engine |
| `crates/patia-retrieval/tests/retrieval.rs` | 17 integration tests as `pat_app` |
| `crates/patia-audit/src/lib.rs` | `canonical_json` exposed |
| `crates/patia-persistence/src/scoped.rs` | generic `scoped()` over the caller's error |
| `crates/patia-runtime/src/permissions.rs` | `Permission::from_scope` |
| `crates/patia-api/src/server.rs` | retrieval + citation routes, `engine()`, `scope_ids()` |
| `crates/patia-api/Cargo.toml` | `patia-retrieval` dependency |
| `crates/patia-api/tests/context.rs` | API-level retrieval/citation tests; fixture permissions |
| `tests/feedback-org.test.js` | 11 feedback isolation tests |
| `scripts/ci-retrieval.sh` | the Stage 5 harness (four databases, 007, `pat_app`) |
| `Cargo.toml`, `Cargo.lock` | workspace member |

---

## I. Remaining risks (and the defects found while building this)

**Architectural / security**

1. **No evaluation harness** (§F) — the promotion gate is honest but unfed.
2. **No production embedder** — vector retrieval is capability-tested, not deployed; an operator must choose a
   local model (or accept lexical-only and say so).
3. **`rag.feedback` unresolved historical rows** are tenant-wide-readable by design; they must never be used
   to influence an organisation's index, and the consumer must filter on `organisation_verified`.
4. **Packet cache does not exist** — when added it needs `(tenant, organisation, user, index_version,
   config_version, permission_digest, query)`; the audit already requires it.
5. **Promotion is crate-level only** — no HTTP surface, so an operator needs a reviewed script.

**Defects this stage found in its own code (all fixed, each with a test)**

1. **The engine authorised itself.** `ScopeIds` carried only the organisation, and the engine passed
   `&[organisation]` as the membership list, so `policy::authorise` always agreed. Fixed by carrying the
   *resolved* memberships and refusing a scope whose organisation is not among them.
2. **Citation hydration read the wrong columns.** The citation query's column order differed from the node
   hydrator, so `kind` was read out of `index_version`. One shared column list now.
3. **Feedback policy ignored membership.** It compared `organisation_id` to the declared organisation without
   consulting `platform.membership`, so a revoked member kept reading — caught by the revocation test.
4. **`may_read_organisation(NULL)` is true** (shared reference material), which made unresolved historical
   feedback visible to every organisation; the feedback policy now handles the NULL case explicitly.
5. **Two test-side assumptions had to change** because the tightened policy made them false (a tenant-wide
   scope seeing every organisation's settings; a fixture that shared one active index version across suites).
   Both are documented in the tests.

---

## J. Production boundary confirmation

**NO.** No production database role, schema, migration, index, credential or configuration was changed.
Migration 007 exists only under `migrations/pg/proposed/` and is applied only by `scripts/ci-retrieval.sh`;
`pat_app`, the RAG schema and every fixture live in throwaway clusters. No index was activated. The branch is
unmerged.

---

## K. Approval request

**Not requested:** production activation of anything.

**Needed before M12 can be called ready (Stage 6), in order:**

1. **An evaluation harness** over dev and held-out sets producing `precision@5`, `nDCG@5`, recall, abstention
   precision/recall, citation support, conflict handling, temporal correctness, tenant/organisation isolation
   and adversarial-document handling — storing runs in `rag.eval_run`. Without it, promotion cannot happen
   legitimately.
2. **A decision on the embedding provider**: which local model, or an explicit acceptance of lexical-only.
3. **Adversarial and failure-recovery tests** (§A items 4–5).
4. **A reviewed promotion runbook** (script) if promotion is to be used before it has an HTTP surface.

Each of these needs a decision or an approval that is not mine to take.
