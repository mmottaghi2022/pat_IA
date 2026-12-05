# PPR runtime architecture decision gate

Read-only. This is a gate, not an approval: nothing here authorises implementation.

## 1. Evidence summary (what forces the decision)

| # | Fact | Confidence |
|---|---|---|
| 1 | `PlatformRuntime` is instantiated only by tests; no production path constructs it | **O** |
| 2 | Its connection serves config load + audit only; the config snapshot is consumed by no production request | **O/C** |
| 3 | Four independent PostgreSQL connection owners; **no production migration runner for PostgreSQL** | **O/RV** |
| 4 | Two owners for the same business operations, selected by `PAT_LEDGER_CORE`; reversals remain JS-only by explicit note | **O** |
| 5 | The document/Xdoc layer is SQLite (`documents/xdocs.js`: 18 `prepare(`, 0 `pool.query`); posting is PostgreSQL → **cross-store operation with no coordination** | **O** |
| 6 | Rust path: one transaction, identity + effect + result, proven by a 10-case matrix | **T** |
| 7 | Node path: one PostgreSQL transaction, **no identity record**; retry duplicate-prevention depends on an index that is **absent in the live DB** | **T/RV** |
| 8 | Partial receipts blocked by `(source_ref, event_type)` where present; partial receipts **double-post** where absent | **T/RV** |
| 9 | JS↔Rust parity unproven: conformance 30 divergences (A/B-proven independent of the M15 fix) | **T** |

## 2. Gate questions — all must be answered before choosing

1. **Which operations are single-owner by decree**, and where is that written down so a test can enforce it?
2. **Who owns PostgreSQL schema/migration** — and does the live DB get migrated before any identity change?
3. **Does the SQLite→PostgreSQL move happen before or after operation ownership is consolidated?** (Moving state first
   breaks the current document flow; consolidating first leaves the cross-store window open a little longer.)
4. **Is `PAT_LEDGER_CORE=shadow` allowed to remain** while conformance is red?
5. **What is the smallest operation that can be moved to a single owner end-to-end** (candidate: goods receipt, because
   both implementations exist and M15 already exercises it)?
6. **Does the runtime keep a DB connection at all** if nothing consumes its snapshot?

## 3. Smallest coherent architectural change

The evidence supports **Option C** — not because it is the smallest to describe, but because it is the only one that
does not require capabilities the repository demonstrably lacks.

**"One operation, one owner, one transaction, one store."** Concretely, in order:

1. **Name the owner per operation** in one table (this document set already is that table) and make the mode switch
   explicit: an operation not yet ported must refuse `rust` mode rather than silently run in JS.
   *Evidence it is needed: `ledger/core.js:155` — reversals still JS in `rust` mode.*
2. **Add the production PostgreSQL migration path** (a runner that applies `schema.sql` + `migrations/pg/*` once,
   recorded in `platform`), because today only CI scripts apply the schema and the live DB has drifted.
   *Evidence: live has no `platform`, no `ledger.chain`, no `uq_events_source_ref_type`.*
3. **Give the Node posting path the same identity contract as Rust** (`operation` row before the effect, replay on
   duplicate) so a retry is answered identically by both cores. This removes the "refusal vs double-post" divergence
   and makes the ledger index a backstop rather than the sole guard.
4. **Move the document state that belongs to a posting into the same store and transaction** — not all of SQLite,
   only the fields whose truth changes when a posting happens (approval state, ledger event link). This closes the
   cross-store window without a big-bang migration.
5. **Then** the partial-receipt identity decision (the nullable event identity) — last, because it touches hashed data
   and must come after a migration runner exists.
6. **Keep `patia-runtime` as a library** (policy, context, permissions, audit). Either delete its database handle or
   give it a documented single consumer (config load at boot), so the repository stops implying a central runtime that
   does not exist.

## 4. Is Rust already positioned?

**Partially, and asymmetrically.**

- **Positioned:** the ledger service already has the best transaction story in the codebase (single transaction,
  identity + effect + result, tested), an HTTP contract with a token, a scope resolved from `ResolvedContext`, and a
  `/health` that reports database, chain and config. `apply_scoped` is the reference implementation of Option C for one
  operation.
- **Not positioned:** it owns no schema lifecycle, no connection registry, no shutdown handling, no policy enforcement
  for the CLI/worker paths, and it can execute only a subset of operations (reversals are JS-only; document lifecycle is
  SQLite). Its `PlatformRuntime` is test-only, and it cannot coordinate the cross-store write the document flow needs.

So: **Rust is the right home for the *operation* contract, not yet for the *platform*.** Reorganising is required
before Rust can be the centre — specifically items 1–4 above, which are about ownership and migration discipline, not
about writing more Rust.

## 5. What this gate does not authorise

No schema change, no migration application, no pool move, no runtime refactor, no deletion of the SQLite layer, no
`shadow`-mode use in production, no M15.2 design. Approval of items 1–4 is a precondition for any of those.
