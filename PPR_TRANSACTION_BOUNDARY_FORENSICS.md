# PPR transaction boundary forensics

Read-only. Confidence: **O** observed · **T** tested · **RV** runtime-verified · **I** inferred · **U** unknown.

## 1. Multi-table / multi-store operations

| Operation | Writes | Same PG transaction? | Outside it? | Cross-store? | Filesystem? | Failure between writes | Retry can duplicate? |
|---|---|---|---|---|---|---|---|
| Stock movement + journal + batch (Node) | `ledger.events`, `ledger.entries`, `core.stock_movements`, `core.batches`, `core.movement_batch_consumption`, `core.documents.payload` | **yes** — `posting.js:321-323` one `BEGIN…COMMIT` | no | **yes**: the Xdoc/claims row and HIL case are SQLite (`documents/xdocs.js`, 18 × `prepare(`) | no (artifact written earlier) | rollback of the PG tx; **SQLite row already committed** → orphan claim/status | **yes on the Node path** — no operation record; only the ledger unique index (absent live) · **O/RV** |
| Stock movement (Rust) | `platform.operation`, `ledger.*`, `core.*` | **yes** — `apply_scoped` single tx, `tx.commit()` (M15) | no | no | no (artifacts belong to ingestion) — but a Rust path never sees artifacts | full rollback (tested: `h_*`) | **no** — identity record, `replayed:true` (tested) · **T** |
| Purchase invoice (Node) | event, entries, `core.documents`, followups (`createFollowup` `posting.js:86`) | **yes** (same `conn`) | `documents/*.js` state is SQLite | **yes** | artifact in `var/documents` written during intake | PG rolls back; document status may already be `approved` in SQLite → **state divergence** | yes (no operation record) · **O/I** |
| Reversal (Node) | new event + entries + link to original | **yes** — `posting.js:767-772` | no | no | no | rollback | yes (no identity) · **O** |
| Partial receipt (intended) | 2 movements, 2 events, cumulative | n/a — **cannot both persist**: second refused by `uq_events_source_ref_type` where present | — | — | — | — | **blocked** · **T** |
| Document intake (Node) | SQLite `documents`, `doc_artifacts`, `xdoc`, HIL | **separate connection, separate store** | filesystem `var/documents` | **yes** | yes, before DB write | DB rollback leaves an orphan file; file failure leaves a row (compensating code in `documents/store.js`) | dedupe by sha256; HIL dedupe by `(document_id, requirement_id, version)` `a9c72c0` · **O/T** |
| Index reconciler | `rag` tables + `platform.event_outbox` | yes — its own `BEGIN/COMMIT` (`index-reconcile.js:112,171`) | no | no | reads artifacts | rollback | idempotent by exact key · **O** |
| RAG query context | reads only | `rag-context.js:49 BEGIN` (read transaction) | — | — | no | — | n/a · **O** |
| Retrieval worker | `platform.event_outbox` state, `rag` | yes, per job | no | no | no | rollback; lease expiry re-delivers | **yes, safely** (lease + key) · **O** |
| Jurisdiction change | SQLite `platform_settings` + history + audit | **SQLite only** (`settings/jurisdiction.js:111-135`) | not in PG | no | no | SQLite tx per statement set | n/a (version increments) · **O** |
| Mail intake | SQLite `mail_messages`, `mail_intake_log`, PG posting on attachments | **no** — two stores, sequential | yes | **yes** | attachment to `var/` | message marked processed in SQLite while PG posting failed → **silent loss risk** (mitigated only by leaving it pending, `mail/intake.js:186`) | partial · **O** |

## 2. Ownership clarity

| Boundary | Owner | Enforceable? |
|---|---|---|
| PG transaction (Node) | `postTransaction` caller (`ledger/posting.js:319-326`) | **yes**, in code |
| PG transaction (Rust) | `apply_scoped` (`posting.rs:183`) | **yes**, after M15 fix |
| PG transaction (API context) | `scoped.rs:130` closure | yes |
| SQLite transaction | `migrations/index.js:36` for migrations; ad-hoc elsewhere | **no** — no equivalent of `apply_scoped`; statements execute on a shared handle |
| Cross-store (SQLite ↔ PG) | **nobody** | **no** — no 2PC, no outbox in the document path, no compensation log |
| Filesystem ↔ DB | `documents/store.js` | partial (write file, then row; orphan cleanup on boot) |

## 3. The two hard findings

1. **Document state and its accounting effect are in different databases with no coordination.** A single Xdoc produces a
   SQLite record *and* a PostgreSQL journal entry, in two independent commitments. Any crash between them yields either
   an approved document with no posting or a posting whose document says otherwise. This is not inferred from module
   structure — it is visible in `documents/xdocs.js` (SQLite only) versus `ledger/posting.js` (PostgreSQL only), both
   called from the same Node request. · **O**
2. **Partial receipts are unrepresentable for a second reason than the one first reported.** The identity layer works
   (tested), but the ledger's `(source_ref, event_type)` index — present in `schema.sql:95` and in test clusters, absent
   in the live DB — refuses the second event. Two different live behaviours: **refusal** where the index exists,
   **double-posting** where it does not. · **T/RV**

## 4. What the commit fix did and did not change

It made the Rust path's identity + effect + result atomic and durable (10/10 matrix, fresh-connection verified). It did
**not** create cross-module or cross-store atomicity, and it does not touch the Node path, where `BEGIN…COMMIT` was
already correct within PostgreSQL but has no identity record and no SQLite coordination.
