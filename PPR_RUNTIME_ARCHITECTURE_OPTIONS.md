# PPR runtime architecture options

Read-only analysis. No selection is made here; the decision gate is `PPR_RUNTIME_ARCHITECTURE_DECISION_GATE.md`.
Ratings: 1 = worst, 5 = best, judged against the evidence in documents 1–4.

## Option A — make `patia-runtime` the actual central application runtime

Runtime owns connections, transactions, lifecycle, recovery coordination; everything else becomes a module.

| Criterion | Rating | Reasoning |
|---|---|---|
| Implementation complexity | **1** | would require building what the capability map lists as absent: connection registry, lifecycle, recovery state, readiness, job coordination, and then porting Node onto it |
| Transaction safety | **4** | one owner for transaction construction is the cleanest path to enforceable boundaries |
| Testability | **2** | today it is only reachable by tests; making it central means testing the whole platform through one seam |
| Operational complexity | **3** | one process to supervise, but it becomes a single point of failure and a deployment bottleneck for a JS-first codebase |
| Rust/Node interoperability | **1** | the Node server (`server.js`, ~4 100 lines) would either need an RPC to the runtime for every write or a rewrite |
| Migration risk | **1** | highest; touches every write path simultaneously |
| Long-term maintainability | **4** | genuinely coherent if completed |

## Option B — keep `patia-runtime` as policy/config library; add a separate coordination layer

Introduce a service (Rust or Node) that owns schema migration, connection/bootstrap, and recovery — but not business
transactions.

| Criterion | Rating | Reasoning |
|---|---|---|
| Implementation complexity | **3** | smaller than A: a migration runner + readiness + recovery state, no business logic |
| Transaction safety | **3** | does not change who owns transactions; solves schema drift and operational visibility, not atomicity |
| Testability | **4** | a narrow service is easy to test |
| Operational complexity | **3** | one more process, but bounded |
| Rust/Node interoperability | **4** | both sides can call it without being rewritten |
| Migration risk | **3** | additive; can be introduced beside the current start scripts |
| Long-term maintainability | **3** | fixes operations, leaves the dual-posting and cross-store problems untouched |

## Option C — modular monolith with explicit persistence/transaction ownership (runtime stays a library)

Each business operation has exactly one owning module, one explicit transaction, and one explicit store; the runtime
stays a policy/config library.

| Criterion | Rating | Reasoning |
|---|---|---|
| Implementation complexity | **4** | no new process; work is per-operation: name the owner, delete the duplicate, move the SQLite-owned state that belongs to a posting into the same transaction |
| Transaction safety | **4** | enforceable *because* ownership is per-operation and stated; M15 already demonstrates the pattern (`apply_scoped` = one tx, identity + effect + result) |
| Testability | **5** | each module testable against its own database; M15's 10-case matrix is the template |
| Operational complexity | **5** | nothing new to supervise; the existing start script keeps working |
| Rust/Node interoperability | **4** | the ledger service already speaks HTTP with a token; ownership can move operation-by-operation rather than by rewrite |
| Migration risk | **4** | incremental, one operation at a time, with the conformance gate as the guard |
| Long-term maintainability | **4** | depends on discipline: "one owner per operation" must be written down and enforced by tests |

## Cross-cutting constraints that disqualify shortcuts

- **No second queue, no second DB, no 2PC** (established project rule) — so the SQLite↔PostgreSQL boundary can only be
  resolved by *moving* state or by an outbox in the same store, never by coordination middleware.
- **`ledger.compute_event_hash` covers `source_ref`** — any identity change that alters `source_ref` semantics breaks all
  historical hashes.
- **PostgreSQL has no production migration runner** — options A/B/C all require one before any schema change is safe.
- **Conformance is red (30 divergences)** — dual execution (`shadow`, `rust` modes) is unsafe until parity is proven, so
  whichever option is chosen must keep the mode switch honest or remove it.
