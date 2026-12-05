# M15 stage 1 — durable operation identity and database-enforced idempotency

**Status: NOT COMPLETE. Tests were written and executed against real PostgreSQL; 6 of 8 fail.** The guarantees
are therefore **not demonstrated**, and this milestone must not be signed off.

Base `9701654`. All changes **uncommitted**. No migration applied outside the disposable test cluster; nothing pushed,
no worker activated.

---

## 1. Test results — exact

```
cargo test -p patia-accounting --test operation_idempotency -- --test-threads=1
test result: FAILED. 2 passed; 7 failed   (first run)
test result: FAILED. 2 passed; 6 failed   (after harness fixes)
```

Harness defects fixed during the pass (mine, not the product's): the `tests/` directory did not exist; the runner did
not apply `002_platform.sql`, so the `platform` schema was absent; `String` parameters were bound to `uuid` casts
(fixed with `::text::uuid`); the test passed a warehouse **code** and an item **SKU** where the ledger requires uuids
(the JS tool resolves both — the test now resolves them the same way).

Failures that remain, and what they say:

| test | result | evidence |
|---|---|---|
| `new_operation_posts_once` | **FAILED** | assertion on movement/event/operation delta |
| `same_key_same_payload_replays` | **FAILED** | `assertion left == right` on the "no second effect" count |
| `altered_quantity_conflicts_and_writes_nothing` | **FAILED** | — |
| `equivalent_decimal_formatting_is_the_same_request` | **FAILED** | — |
| `missing_key_is_rejected_before_mutation` | **FAILED** | — |
| `another_tenant_does_not_collide` | **FAILED** | — |
| `partial_receipts_differ_but_their_retry_replays` | **FAILED** | `distinct physical event: left 0, right 1` — the second partial produced **no movement**, i.e. it was treated as a replay |
| `concurrent_identical_requests_produce_one_effect` | **2 passed** | the concurrency case passes |

The partial-receipt failure is the one that matters: `stock_identity` prefers `source_operation_id` for the key, and
`identity_for` passes it — yet the second receipt with a different `source_operation_id` did not produce a second
movement. Either the field is not reaching the operation (deserialisation), or the key derivation is not what the
code reads. **Unresolved.**

---

## 2. What is implemented

- `migrations/pg/proposed/011_operation_identity.sql` — **new, unapplied**: `platform.operation` with
  `UNIQUE (tenant_id, organisation_id, idempotency_key)`, FORCE RLS with a tenant+organisation policy, and a source
  index. `010` was deleted (D7).
- `crates/patia-persistence/src/idempotency.rs` — `OperationScope`, `OperationIdentity`, `canonical_decimal_scaled`
  (money scale 2, quantity/unit_cost scale 4), `canonical_request`, `fingerprint` (SHA-256), `stock_identity`,
  `find_operation`, `claim_operation`, `complete_operation`. The existing `IdempotencyKey` newtype is reused.
- `crates/patia-accounting/src/model.rs` — `Operation.source_operation_id`.
- `crates/patia-accounting/src/posting.rs` — `apply_scoped` (claim inside the business transaction, dispatch, store
  result, commit), `replay`, `identity_for`, `set_scope`, env-scoped `apply`.
- `crates/patia-accounting/src/stock.rs` — `apply_in` made `pub(crate)`.
- `crates/patia-api/src/server.rs` — scope from `ResolvedContext`; shape validation before scope.

**Fingerprint semantics (your constraint 1):** fixed. Decimal representation now follows the field's defined
precision — `"4.0"` and `"4.0000"` are the same quantity, `"999"` and `"999.00"` the same amount; more precision than
the column holds is refused rather than rounded. The earlier "textual scale is semantic" rule is gone.

**Transaction ownership (D-1):** accepted provisionally; `apply_scoped` owns the transaction, the four ledger
handlers take `&mut Transaction`, and the public `apply()` is preserved. **Not yet proven** that every handler's
writes share it — that is one of the failing tests.

---

## 3. What this pass proves and what it does not

**Proves:** the guarded path compiles, the workspace regression suite is green (298 tests), and the concurrent case
produces one effect in the run where it passed.

**Does not prove:** replay, conflict, missing-key, tenant isolation, partial-receipt distinction — six tests fail.
The only honest sentence about exactly-once business effect is: **not demonstrated**.

---

## 4. Next actions, in order

1. Instrument `identity_for` / `stock_identity` for the partial-receipt case: print the derived key and the received
   `source_operation_id` (this is a debug pass, not a speculation pass).
2. Re-check whether `source_operation_id` deserialises — `Operation` has more than one struct with `source_ref`;
   confirm the field landed on `Operation` and not a sibling.
3. Re-run the matrix; only then attempt the conflict, missing-key and tenant tests, which likely fail for the same
   root cause.
4. Conformance gate (20 cases) and `ci-retrieval` still **not run** in this pass.

## 5. Migration status

`011` present, **unapplied** except inside the disposable test cluster. No production or development database was
migrated. Nothing committed, nothing pushed.
