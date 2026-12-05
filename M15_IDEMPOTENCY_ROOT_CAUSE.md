# M15 — idempotency root-cause investigation

Read-only investigation. No product code changed, no migration applied, no worker activated, nothing committed.

---

## 1. What is proven

| claim | evidence |
|---|---|
| `Operation` carries `source_operation_id` | `crates/patia-accounting/src/model.rs:79`, struct spans lines 31–96 |
| It is passed to identity derivation | `crates/patia-accounting/src/posting.rs:252` (`op.source_operation_id.as_deref()` as the 4th argument of `stock_identity`) |
| `stock_identity` prefers it over `source_ref` | `crates/patia-persistence/src/idempotency.rs:183` (`source_operation_id.filter(non-empty).or(source_ref)`) |
| The key therefore includes it | `idempotency.rs:186` — `stock:{movement_type}:{src}:{item_id}:{warehouse_id}` |
| `IdempotencyKey::parse` does not normalise or truncate | `idempotency.rs:20-27` — trims, bounds 8–200 chars, returns the string unchanged |
| Only one `source_ref` struct is involved | `model.rs` has `Line`, `BatchInput`, `Operation`; `source_operation_id` exists exactly once |

So **the derivation chain is correct in code**. The failing behaviour is not a dropped field on the model.

## 2. The observation that changes the diagnosis

The partial-receipt test failed on:

```
assertion `left == right` failed: distinct physical event
  left: 0
  right: 1
```

`left` is `count(*) FROM core.stock_movements` **after the second receipt**, and `right` is `after_first + 1`. For
`left` to be **0**, the **first** receipt must also have left zero movements — yet `apply_scoped(...)` returned
`Ok`, because the test reached the assertion rather than panicking on `.expect("first partial")`.

A successful `apply_scoped` that leaves no movement contradicts the flow in
`posting.rs` (`claim_operation` → `dispatch` → `stock::apply_in` → `complete_operation` → `commit`). Three
explanations fit the evidence, and they are not equivalent:

| hypothesis | what it predicts | how to discriminate (one run) |
|---|---|---|
| **H1 — the writes land in a different database than the test reads** | counts always 0; operation row also absent from the test's DB | print `current_database()` and the counts **through the same client** that posted |
| **H2 — the transaction is rolled back while `Ok` is returned** | operation row absent, no movement, yet no error | query `platform.operation` for the key through the posting client; if absent while `Ok`, commit/rollback ordering is wrong |
| **H3 — the second request replays because the key is identical** | one movement total (not zero) and `replayed: true` on the second call | print the derived key for both requests; compare |

**H1/H2 are more consistent with `left: 0` than H3 is.** H3 would leave exactly one movement, not zero. I have not
run the discriminating instrumentation, so **no root cause is proven** — and per the brief I will not label the six
failures as one cause.

## 3. Per-test status

| test | expected | actual | divergence point |
|---|---|---|---|
| `new_operation_posts_once` | +1 movement, +1 event, +1 operation | assertion failed | unknown — the same "no rows" symptom as above; needs the H1/H2 probe |
| `same_key_same_payload_replays` | second call `replayed: true`, counts unchanged | `assertion left == right` on "no second effect" | if counts are 0 both times, the assertion is comparing 0 to 0 and the failure is elsewhere in the tuple; not isolated |
| `altered_quantity_conflicts_and_writes_nothing` | `IDEMPOTENCY_CONFLICT` | failed | unknown |
| `equivalent_decimal_formatting_is_the_same_request` | replay, not conflict | failed | unknown |
| `missing_key_is_rejected_before_mutation` | `SOURCE_REFERENCE_REQUIRED`, counts unchanged | failed | unknown — this path performs **no** database write, so a failure here is independent of transactions |
| `another_tenant_does_not_collide` | second tenant posts | failed | unknown |
| `partial_receipts_differ_but_their_retry_replays` | 2 movements, retry replays | 0 movements | see §2 |
| `concurrent_identical_requests_produce_one_effect` | 1 effect | **passed** | — |

`missing_key_is_rejected_before_mutation` is the most informative failure: it asserts only that `apply_scoped`
returns the string `SOURCE_REFERENCE_REQUIRED` and that no rows were written. If it fails, either the error string
differs, or the zero-mutation assertion fails because counts are not zero — both are cheap to read from the
assertion values, which I have not captured for that test yet.

## 4. Identity model, stated explicitly

- `source_ref` — the **document** (purchase order, invoice). Shared by every line and every partial receipt of it.
- `source_operation_id` — the **physical event** (one receipt, one consumption). Distinct per partial receipt,
  stable across retries of that receipt.
- `idempotency_key` — the **operation identity**, derived: `stock:{movement_type}:{source_operation_id or source_ref}:{item}:{warehouse}`.
  It is not interchangeable with either: it *derives from* them and adds the scope dimensions that make two
  operations distinct.
- Rules: same tenant+org+key+canonical payload → replay; same key, different payload → conflict; different key →
  distinct operation even with identical `source_ref`; different tenant/org → never collide; a retry never creates a
  second ledger or inventory effect.

## 5. Minimal proposed correction (not applied)

**None proposed until the root cause is identified.** The one change I would make now is diagnostic, not corrective:
have `apply_scoped` return, in the test build, the derived key plus the database identity it wrote to — then the
three hypotheses resolve in a single run. Changing product code before that would be guessing.

## 6. Additional regression tests required

1. **Zero-movement guard**: every test asserts `count(*) > 0` after a successful post, *through the posting client*,
   so "silently wrote nothing" can never pass as success again.
2. **Derived-key assertion**: two partial receipts produce two different `idempotency_key` values (a pure unit test
   of `stock_identity`, no database needed).
3. **Same-client read-back**: read the operation row through the same connection that inserted it.
4. **Missing-key isolation**: assert the exact error string and that counts are unchanged, with counts read through
   the posting client.

## 7. Verdict

**Root cause: not proven.** The identity derivation chain is correct in code; the observed zero-row counts point at
the write/commit or the database under test rather than at the field. The six failures are **not** demonstrated to
share one cause, and the milestone remains **unaccepted**.

Recommended immediate next step: one instrumented run printing (a) the derived key for both partial receipts,
(b) `select current_database()`, (c) the movement and operation counts read through the posting client. That is a
measurement, not a redesign.
