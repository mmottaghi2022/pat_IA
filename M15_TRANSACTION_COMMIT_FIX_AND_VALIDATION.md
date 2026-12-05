# M15 — transaction commit fix and validation

**Scope:** the transaction defect in `apply_scoped` and the M15 identity matrix. No Spanish accounting, no chart
changes, no unrelated migration, no worker activation, no commit, no push.

---

## 1. Baseline (measured before editing)

| Item | Value |
|---|---|
| HEAD | `9701654` *"Concurrency diagnosis: DB and service idle, so 8.2 is in the Node path; currency made mandatory"* |
| Working-tree entries | 19 (of which `documents/ACCOUNTING_DOCUMENTS_REGISTRY.md` was pre-existing and was **not** touched) |
| `commit` occurrences in `apply_scoped` | **0** |
| `rollback` occurrences in `apply_scoped` | **3** |
| M15 matrix | **2 passed / 6 failed** |
| Test DB | disposable cluster, `initdb` + `schema.sql` + `seed.sql` + `migrations/pg/002_platform.sql` + `proposed/011_operation_identity.sql` |
| Context | tenants `1111…`/`2222…`, organisations `aaaa…`/`bbbb…`, superuser `pat` |

## 2. Root cause (confirmed in the current code, not from the earlier report)

`crates/patia-accounting/src/posting.rs`, `apply_scoped`: the success path built the result, inserted
`operation_id`/`replayed`, and returned `Ok(out)` with the `Transaction` still open. `postgres`'s
`Transaction::drop` issues **ROLLBACK**. Every business write and the idempotency completion write were undone while
the caller received a success value. Measured consequence: `platform.operation` 0→0, `core.stock_movements` 1→1
across two calls that both returned `Ok(replayed:false)`.

## 3. The change

```rust
    // The business writes and the idempotency completion write are in this transaction; nothing is
    // returned as successful until they are durable. Dropping `tx` would roll all of them back while the
    // caller still received an operation id (M15 root cause).
    tx.commit().map_err(pg_err)?;
    Ok(out)
```

Why this fixes it: the commit happens **after** `claim_operation`, `dispatch` and `complete_operation`, so identity,
effect and result become durable together. `map_err(pg_err)?` propagates a failed commit as an error — the function
cannot return `Ok` unless the commit succeeded. The three `rollback()` paths are untouched (replay, conflict
re-check, and the `drop(tx)` abort). The public API of `apply_scoped` and `apply` is unchanged; no validation or
conflict handling was weakened.

## 4. Test matrix — 10/10

| Case | Test | Result | What it proves |
|---|---|---|---|
| A | `a_new_operation_persists_one_effect` | **ok** | 1 movement, 1 ledger event, 1 operation row, read on a **fresh connection** |
| B | `b_identical_replay_is_a_replay` | **ok** | `replayed:true`, same operation id, counts unchanged |
| C | `c_conflicting_payload_is_a_conflict` | **ok** | `IDEMPOTENCY_CONFLICT`, 1 row, original quantity not overwritten (12.0000) |
| D | `d_equivalent_decimal_formatting_replays` | **ok** | `4.0` ≡ `4.0000` replays, not conflict |
| E | `e_missing_key_is_rejected_before_mutation` | **ok** | `SOURCE_REFERENCE_REQUIRED`, zero rows on a fresh connection |
| F | `f_other_tenant_does_not_collide` | **ok** | identical key **text** in two tenants → 2 rows, no replay, each retry replays its own |
| G | `g_partial_receipts_blocked_by_ledger_event_index` | **ok** | identities differ; second event refused by `uq_events_source_ref_type`; **no partial effect**; first retry replays |
| H | `h_failure_after_business_mutation_leaves_no_partial_effect` | **ok** | claim succeeded, movement failed → zero residue, no operation row |
| I | `i_concurrent_identical_requests_produce_one_effect` | **ok** | 3 threads, barrier: 1 movement, 1 operation row, 2 replays |
| J | `j_purchase_and_sales_events_do_not_collide` | **ok** | same document + same event id, `receipt` vs `issue` → distinct keys, both post (10 in, 5 out) |

```
test result: ok. 10 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out
```

## 5. Fresh-connection persistence evidence

Every count assertion runs through `durable(&dsn)`, which opens a **new** `Client` and re-applies 011 (idempotent).
Nothing in the matrix reads its own uncommitted work. Case H reads the same way after the failure, proving the
rollback path still discards.

## 6. Partial-receipt identity evidence — and the blocking limitation

Derived identities (asserted in test G, not inferred):

```
key(RCPT-G-1) = stock:receipt:RCPT-G-1:<item>:<warehouse>
key(RCPT-G-2) = stock:receipt:RCPT-G-2:<item>:<warehouse>
assert_ne!(…)  // two physical events, two identities — passes
```

**The second receipt still cannot post**, and not because of the identity layer:

```
db error: ERROR: duplicate key value violates unique constraint "uq_events_source_ref_type"
DETAIL: Key (source_ref, event_type)=(PO-G1, stock_movement_receipt) already exists.
```

`schema.sql:95`: `CREATE UNIQUE INDEX uq_events_source_ref_type ON ledger.events (source_ref, event_type) WHERE
source_ref IS NOT NULL`. It is **coarser than the operation identity** — it keys on the document, not on the physical
event — and it is **not tenant-scoped**. Consequence: two partial receipts of one purchase document, or two sales
deliveries of one order, cannot both create a ledger event today. Cumulative received quantity therefore cannot reach
100 in this milestone; it reaches 40 and stops at that index. The refusal leaves **no** partial effect (asserted),
and retrying the first receipt replays it (asserted).

This is reported as **limitation L1**, with the decision required: extend the event uniqueness to include the event
identity (a `ledger.events` migration), or require a distinct `source_ref` per physical event. **Neither was done
here** — both are schema decisions outside this task's authorisation. The test asserts the current behaviour
explicitly rather than passing vacuously, and is named so it cannot be mistaken for success.

## 7. Concurrency and failure injection

- **Concurrency (I):** three threads, `std::sync::Barrier::new(3)`, own `Client` each. Result: exactly 1 movement,
  1 operation row, all three callers returned `Ok`, exactly 2 with `replayed:true`.
- **Failure injection (H):** a well-formed operation naming a non-existent item id — identity derivation succeeds, the
  movement fails. Result: error propagated, **zero** new movement/event/operation rows, no claimed identity left
  behind.
- **Commit-failure injection:** not performed. The test harness cannot reliably force `COMMIT` itself to fail
  (requires `fsync` failure, a terminating backend, or a deferred constraint at commit). The code path propagates it
  (`map_err(pg_err)?`), but **that path is unproven by test** and is recorded as limitation L2 rather than claimed.

## 8. Full suites

| Suite | Result |
|---|---|
| M15 matrix | **10 passed / 0 failed / 0 ignored** |
| `cargo test --workspace` | **308 passed / 0 failed / 0 ignored** across all binaries (`WS_EXIT=0`) |
| `npm test` | **715 tests, 621 pass, 0 fail, 91 skipped** (`NPM_EXIT=0`) |
| `node scripts/conformance.js` | **FAILED — 30 divergences** (stock movements differ, batch quantities differ, chains disagree) |
| `npm run eval:retrieval` | **not run** — needs the retrieval corpus and a live embedding provider; unaffected by this change |

**Conformance is red, and it is not this change.** A/B measured: with the commit line removed → 30 divergences; with
it restored → **the same 30 divergences**. Identical failure signature both ways, so it is pre-existing, and fixing
it is a separate workstream. Per the "do not switch traffic" gate, conformance remains a **blocker** for any traffic
switch and is not claimed.

No test was weakened, skipped or excluded. Cases that could not be fully satisfied (G's cumulative 100) are asserted
as explicit refusals with the exact constraint name, not turned into passes.

## 9. Remaining limitations

| # | Limitation |
|---|---|
| **L1** | `uq_events_source_ref_type` (`schema.sql:95`) prevents two physical events per document; blocks partial receipts/deliveries at the ledger boundary. Decision + migration required. |
| **L2** | Commit-failure propagation is unproven (no reliable injection point). |
| **L3** | Tests connect as superuser `pat`, which bypasses RLS. Tenant scoping is proven at the identity level (F: identical key text, two rows) but row-level-security enforcement is **not** exercised. |
| **L4** | No composite atomicity across modules: M15 stage 1 owns one module's transaction (`apply_scoped`). The future sales-delivery event must commit inventory issue + advance release + revenue + COGS + valuation + idempotency completion together; `apply_in_tx` is not built. |
| **L5** | `ledger.events` uniqueness is tenant-blind (D8), so two tenants sharing a document reference collide at the ledger even though their operation identities differ. |
| **L6** | The 20-case conformance gate is red (pre-existing, 30 divergences) — not attributable to this change, still blocking. |

Transaction-boundary requirement for the future design (recorded, not implemented): the sales delivery needs **one**
transaction spanning movement, advance release, revenue, COGS, valuation and identity completion, with the identity
claimed first and completed last, and no cross-module commit.

## 10. Confirmation of what was not done

No Spanish accounting implemented: no 438, no VAT-on-advance, no revenue/COGS change, no PGC chart change, no
sales-delivery composite. No migration applied (011 remains **proposed**; the disposable test cluster is the only
place it exists). No unrelated migration, no jurisdiction change, no accounting mapping change. `documents/
ACCOUNTING_DOCUMENTS_REGISTRY.md` was **not** touched. Nothing committed, nothing pushed, no worker activated.

## 11. Final Git status

```
 M Cargo.lock
 M crates/patia-accounting/Cargo.toml          (+ rust_decimal dev-dependency, db-postgres feature)
 M crates/patia-accounting/src/model.rs        (source_operation_id)
 M crates/patia-accounting/src/posting.rs      (set_scope, apply_scoped, commit line)
 M crates/patia-accounting/src/stock.rs
 M crates/patia-api/src/server.rs
 M crates/patia-persistence/Cargo.toml
 M crates/patia-persistence/src/idempotency.rs
 M documents/ACCOUNTING_DOCUMENTS_REGISTRY.md  (pre-existing, untouched by this task)
 D migrations/pg/proposed/010_stock_idempotency.sql
?? crates/patia-accounting/tests/operation_idempotency.rs
?? migrations/pg/proposed/011_operation_identity.sql
?? M15_*.md  (reports: root cause, commit fix, orchestration audit/design, implementation report)
?? M16_SPANISH_CUSTOMER_ADVANCE_GAP_ANALYSIS.md
?? documents/ADVISORY_PREPAYMENTS_PARTIAL_DELIVERY.md
```

## Verdict

The commit defect is **fixed and demonstrated**: an operation's identity, business effect and result are durable
together, read on a fresh connection, under replay, conflict, missing key, tenant scoping, failure and concurrency.
**M15 is not fully complete**: the shared partial-event mechanism works at the identity layer but is **blocked at the
ledger by L1**, and composite atomicity (L4) remains by design. Separately tracked and untouched: the Rust runtime
terminology audit, M16 Spanish advances, and the PGC/IFRS chart decision.
