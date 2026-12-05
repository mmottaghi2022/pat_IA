# M15 — root cause: the business transaction is never committed

Read-only. No product code changed, no migration applied, nothing committed or pushed.

---

## 1. H1 / H2 / H3 verdict

| hypothesis | verdict | evidence |
|---|---|---|
| **H1** writes land in another database | **disproved** | diagnostic printed `DB=core PORT=60617`; harness probe inserted + committed through the same client, visible `same_client=1 fresh_client=1` |
| **H2** rolled back while `Ok` returned | **CONFIRMED** | `apply_scoped` returns `Ok(replayed:false)` twice; `core.stock_movements` 1→1, `platform.operation` 0→0 |
| **H3** identical keys → replay | **disproved** | derived keys differ: `stock:receipt:RCPT-D-1:<item>:<wh>` vs `stock:receipt:RCPT-D-2:<item>:<wh>`, and `replayed` is `false` on both |

## 2. The exact point where the movement is lost

`crates/patia-accounting/src/posting.rs`, `apply_scoped`:

```
let mut tx = client.transaction()?;      // opens
set_scope(&mut tx, scope)?;
claim_operation(&mut tx, ...)?;          // INSERT platform.operation   <- written, then lost
let value = dispatch(&mut tx, op)?;      // INSERT movement + ledger event <- written, then lost
complete_operation(&mut tx, ...)?;       // UPDATE result                 <- written, then lost
let mut out = value.clone();
... obj.insert("replayed", false);
Ok(out)                                  // <- no tx.commit()
```

`tx` goes out of scope and `postgres`'s `Transaction::drop` issues **ROLLBACK**. Every insert and update is undone,
and the caller receives a success value containing an `operation_id` that does not exist.

This is a one-statement defect: **the success path never calls `tx.commit()`.** The two early paths roll back
deliberately (correct); the error paths drop `tx` and abort (correct). Only the happy path is wrong.

## 3. Why the six tests fail

| test | effect of the missing commit |
|---|---|
| `new_operation_posts_once` | no movement/event/operation rows at all |
| `same_key_same_payload_replays` | first call persists nothing, so the second finds nothing to replay → `replayed:false` |
| `altered_quantity_conflicts_and_writes_nothing` | no row exists to conflict with → `expect_err` panics |
| `equivalent_decimal_formatting_is_the_same_request` | same: nothing persisted, so no replay |
| `another_tenant_does_not_collide` | count does not increase (nothing persisted) |
| `partial_receipts_differ_but_their_retry_replays` | both calls report success, neither movement exists → `distinct physical event: left 0, right 1` |

**One root cause, and it is not the identity model.** The `source_operation_id` chain works exactly as designed —
proven here by distinct keys from distinct values.

`missing_key_is_rejected_before_mutation` did **not** fail when re-run in isolation: its path calls `identity_for`
first and returns `SOURCE_REFERENCE_REQUIRED` before any transaction. Its failure in the matrix run is therefore
**unexplained and not attributed** — I did not capture its assertion values. It must be re-measured after the fix.

## 4. Is the harness trustworthy?

**Yes.** Demonstrated in the same cluster, same client:

| check | result |
|---|---|
| insert + `COMMIT`, read on the posting client | 1 row |
| read on a **fresh** connection | 1 row |
| insert + `ROLLBACK`, read elsewhere | 0 rows |

Same database (`core`, port 60617), same server as the posting transaction. The zero counts were real, not an
observation artefact.

## 5. Does the model support multiple physical receipts per purchase document?

**Events: yes. Document-level obligation state: no.**

| scenario | support | why |
|---|---|---|
| 1. one complete delivery | **supported** | a receipt movement with the full quantity |
| 2. partial delivery then completion | **partial** | two movements are representable and distinct; nothing stores "partially received" as a document state |
| 3. multiple partial deliveries, one document | **partial** | same — distinguishable only via `source_operation_id`; the cumulative position must be derived by summing movements for a `source_ref` |
| 4. short delivery with outstanding quantity | **unsupported** | no ordered quantity and no outstanding/received quantity exist to compare |
| 5. excess delivery requiring validation | **unsupported** | no ordered quantity to validate against |
| 6. partial rejection after receipt | **unsupported** | no accepted/rejected/inspected quantities; movement types are receipt/issue/adjustment/transfer |
| 7. duplicate submission of one receipt | **intended** (blocked by the commit bug) | exactly what `idempotency_key` + unique constraint exist for |
| 8. new genuine delivery against the same document | **intended** (blocked by the commit bug) | `source_operation_id` gives it a distinct identity |

**Verdict: the event layer can represent these without ambiguity; the obligation layer cannot.** There is no purchase
document line with `ordered / delivered / received / accepted / rejected / outstanding` quantities. Adding those is
a schema milestone, not an M15 correction, and I am not proposing it inside M15.

## 6. Smallest required correction

```
let mut out = value.clone();
... obj.insert("replayed", false);
tx.commit().map_err(pg_err)?;     // <- the only change
Ok(out)
```

Nothing else. No redesign, no new table, no change to identity derivation, no weakening of assertions.

## 7. Regression tests required after the fix

1. Every posting test asserts `count(*) > 0` **through the posting client** — "wrote nothing but said success" can
   never pass again.
2. A commit-observability test: post, then read the row back on a **fresh** connection.
3. A rolled-back-on-error test: a request whose `dispatch` fails must leave **zero** rows (proves the error path
   still aborts).
4. Re-run `missing_key_is_rejected_before_mutation` alone and in the matrix, and record its assertion values.
5. Partial receipts: 40 then 60 against one document → two movements, two operation rows, distinct keys; retry of
   each → `replayed:true`, counts unchanged.

## 8. Status

M15 remains **open and unaccepted**. The exactly-once guarantee is **not** demonstrated: today the system
demonstrates exactly-*zero* effects while reporting success. That is a more serious finding than the original 2/8,
and it is exactly the class of defect the "prove the effect, not the mechanism" rule exists to catch.
