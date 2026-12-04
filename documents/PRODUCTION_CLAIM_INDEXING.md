# M12 — Production document claim extraction and indexing

Status: **implemented and tested end to end**; **not production-validated** (no customer corpus has been run
through it, and the index builder is invoked by tests rather than by a scheduled job). Commits: this stage.

---

## 1. Implementation map (what existed, what was missing)

| step | component | status before this stage |
|---|---|---|
| 1. documents enter | `documents/pipeline.js::accept/ingestFromIntake` → `var/documents`, sha256 | **implemented** |
| 2. text + page boundaries | `documents/docling.js` → `docling_json` + `markdown` artifacts | **implemented** |
| 3. field extraction | `documents/extract.js` (heuristic-v1) → `fields[key] = {value, currency?, evidence:[{page, text, self_ref}]}` | **implemented** |
| 4. claim derivation | `documents/claims.js` (**new**) | **missing** |
| 5. claim persistence | `crates/patia-retrieval/src/index.rs` (**new**) → `rag.node` in PostgreSQL as `pat_app` | **missing** (nothing in production wrote `rag.node`) |
| 6. claims in the index | same: one row per claim, deterministic node id, claim metadata in `meta` | **missing** |
| 7. conflict assessor | `conflict::assess` (commit `8cdb1bc`), fed from `rag.node` via `engine::claim_for` | **implemented, previously fixture-only** |

No second ingestion pipeline was created: claims are derived from the extraction payload the existing pipeline
already persists, and are written as a document artifact next to `markdown`/`docling_json`.

## 2. Root cause of the missing integration

`8cdb1bc` made document conflicts *detectable*, but the detector could only read `meta.subject`/`field`/`value`
from `rag.node`, and **nothing in production wrote `rag.node` at all** — the index existed only as test
fixtures. Two gaps compounded: the document pipeline produced fields, not claims; and there was no path from a
document artifact into the RAG index. This stage fills exactly those two gaps and nothing else.

## 3. Claim data model

`documents/claims.js` and `index::ClaimRecord` are the same shape, field for field (no second representation):

`document_id, revision?, supersedes?, page, self_ref?, subject, field, kind, value, currency?, unit?,
effective_from?, effective_to?, source_text, method, status, reason?, claim_hash?`

Rules that are enforced, not aspirational:

- **Nothing is invented.** A claim exists only for a field the extractor produced. `revision`, `supersedes`,
  `effective_from/to` are carried only when explicitly supplied; they are never derived from a filename, an
  upload timestamp or text similarity, and a newer upload never supersedes an older document.
- **Every claim is citable.** A claim whose evidence has no page is *skipped* (recorded in `skipped[]` with the
  reason) rather than given an invented page 1.
- **Traceability is checked against the claim's own span**, not the whole file. A value not found in the
  recorded evidence text is kept but marked `unverified` — the evidence survives, the assertion is not promoted.
- **Exact decimals.** Values are normalised as `{digits, scale}` strings; no float is ever constructed. An
  amount that is not a plain decimal is kept verbatim and marked `ambiguous`.
- **Units and currency are separate attributes**, never concatenated into the value: a comparison of
  "1200 USD" against "1200 EUR" as one string could not tell a currency change from a price change.
- **Status is not authority.** `status` (`extracted`/`ambiguous`/`unverified`) and the extraction method are
  recorded; the conflict assessor does not read them as an authority ranking.

## 4. Extraction and validation architecture

- **Extraction**: the existing `heuristic-v1` extractor. No new provider, no external service, no LLM, no new
  model dependency, no document leaves the machine.
- **Claim derivation**: pure functions over the extraction payload — deterministic, testable without a database.
- **Validation before indexing** (`index::validate`), each a refusal rather than a repair: missing document
  identity, a claim belonging to another document, `page < 1`, empty subject/field/value, an inverted validity
  window.
- **Digest verification**: `buildBundle` hashes canonical JSON over `{document, claims}`; the indexer recomputes
  it and refuses a mismatch (`DigestMismatch`). What is indexed is what the pipeline produced.

## 5. Persistence boundaries

- PostgreSQL `rag` is authoritative for indexed claims. Claims enter as `rag.node` rows
  (`kind = 'extraction_field'`, `source_table = 'documents'`, `source_id = <document_id>`, `source_rev =
  <revision|''>`), with claim metadata in `meta` — the same fields `engine::claim_for` already reads.
- Nothing was added to SQLite. The claim bundle is a document artifact in `var/documents`, written through the
  existing `store.writeImmutable` + `recordArtifact` path, recorded under the existing `extraction` artifact
  kind — reusing an established kind rather than altering the `document_artifacts.kind` CHECK constraint.
- No new database, no cross-database transaction, no authoritative data moved into SQLite.

## 6. Revision, lifecycle and retraction

Supported: document identity, stated revision, explicit supersession, stated effective period, upload time (in
the SQLite workflow row).

**Not supported, and deliberately not invented:** retraction. There is no retraction column anywhere, so a
retracted document cannot be distinguished from a never-ingested one, and this stage does not fabricate one. The
proposed migration adds nothing for it either — it needs its own authorised design (see §12).

Nothing is ever deleted: re-indexing writes new rows keyed by revision, so two revisions coexist and the older
one remains citable.

## 7. Security and isolation

- Indexing requires an **organisation scope**; a tenant-wide scope is refused
  (`claim indexing requires an organisation scope`), so a claim always has an owner.
- A bundle naming another tenant or organisation is refused (`ScopeMismatch`) before any write, and a test
  asserts that nothing leaked into the caller's scope afterwards.
- Every write runs inside `Database::scoped` as the restricted `pat_app` role, so RLS applies to the insert
  itself. No privileged bypass, no superuser path.
- A claim indexed by organisation A is invisible to B (test asserts both directions: B sees nothing, and the
  owner role can see the rows, proving the absence is scoping rather than a failed write).
- Citations resolve to `DocumentPage{document_id, page}` — the original document and page, never a claim id.

## 8. Idempotency and reliability

- Node identity is deterministic:
  `{tenant}:{org}:claim:{document_id}:{revision|none}:{page}:{field}`.
- Re-indexing writes nothing when the claim hash, label, text and revision are unchanged (`unchanged`), updates
  when they differ, inserts only when absent. A test re-processes the same document three times and asserts
  zero inserts after the first and no duplicate rows.
- A document with **no extractable claims** returns a report with `inserted = 0` — success with zero claims, not
  a failure; a failure is an `IndexError`, which is a different type and a different message.
- The bundle is content-addressed; a truncated or altered bundle is refused.

## 9. Evaluation

No existing dataset was modified. The evaluation harness is untouched in its v1/v2/v3 directories. Production
claim extraction is measured by **unit and integration tests over real conversion artifacts** rather than by a
new eval dataset version, because the metrics that matter here (claim precision/recall against ground truth on
real documents) need a labelled customer corpus that does not exist in this repository — inventing one from the
fixtures would be evaluating the fixtures.

Measured instead, on the real pipeline output (`tests/fixtures/corpus/json/acme-inv-1001.json` + `.md`):

| property | measurement |
|---|---|
| claims derived | 6 (`invoice_number`, `invoice_date`, `due_date`, `subtotal`, `tax`, `total`) |
| all page-cited, all traceable | 6/6 `status = extracted`, page ≥ 1, source span present |
| currency separation | money claims carry `USD`; dates/identifiers carry `null` |
| value accuracy | `total.value = "999"` from `999.00 USD` (exact decimal) |
| conflict after a second revision with a different total | `ConflictingEvidence` with both sides in the packet |
| citation resolution | every claim resolves to its `DocumentPage` + page |
| duplicate claims after 3 reprocesses | 0 |
| cross-organisation leakage | 0 |

## 10. Tests

**JavaScript — `tests/document-claims.test.js` (14 tests)**: exact decimals (no float, no trailing zeros,
ambiguous separators refused); ISO-date strictness; page-level provenance and separate currency; a claim with no
page is skipped; a value missing from its own span is kept as `unverified`; an unnormalisable amount stays
`ambiguous` with its original text; revision/supersession/effective dates only when explicit (and a malformed
date is dropped, not reinterpreted); a document with nothing extractable yields no claims; a missing
`documentId` throws; subject derivation; bundle determinism and hash sensitivity; two tests against the **real
conversion artifacts**; prose about money does not become a claim.

**Rust unit — `index.rs` (6 tests)**: stable page-specific node identity; `page < 1` refused; a claim about
another document refused; empty value refused; inverted window refused; digest covers values and identity.

**Rust integration — `tests/claim_indexing.rs` (8 tests, real PostgreSQL as `pat_app`)**: the full chain
(real pipeline artifact → extract → claims → `rag.node` → retrieval → **conflict with both sides cited**);
idempotency across three reprocesses; cross-organisation bundle refused with nothing written; an altered bundle
refused by digest; claims of one organisation invisible to another; a bundle with zero claims is a success;
two revisions produce two independent row sets; an unstated revision is recorded as `none`.

These tests invoke the **actual** JavaScript pipeline (`node -e` → `extract.js` → `claims.js`) over real
conversion artifacts, so the chain under test is the production chain, not a hand-built claim object.

**Suites:** Rust **268 passed / 0 failed**; JS **575 pass / 0 fail** (662 tests); `ci-retrieval` (72 tests
including the 8 new), `ci-eval` (7 phases), `ci-isolation` (135 assertions) all **PASS**. No accounting, stock,
sufficiency, conflict or retrieval behaviour changed; those suites pass unchanged.

## 11. Files

**New**: `documents/claims.js`, `crates/patia-retrieval/src/index.rs`,
`crates/patia-retrieval/tests/claim_indexing.rs`, `tests/document-claims.test.js`, this document.
**Modified**: `documents/pipeline.js` (claim bundle derived and stored as an artifact; a failure opens a review
rather than being swallowed), `crates/patia-retrieval/src/lib.rs` (module), `tests/pipeline.test.js` (artifact
list expectation: subset + the new bundle), `scripts/ci-retrieval.sh` (runs the new suite).
**Unchanged**: RRF, sufficiency/abstention rules, conflict rules, runtime, schema, existing datasets and
evaluation runs. Migration `008_document_revisions.sql` remains **unapplied**, and no new migration was needed
for this stage.

## 12. Limitations, risks, and what is not supported

1. **The indexer is not scheduled.** `index::index_bundle` is called by tests; there is no worker, queue or CLI
   wired to the pipeline's artifact, so "operational" today means "invocable", not "running". This is the
   single largest gap between this stage and production.
2. **Claim coverage is limited to seven fields** (`CLAIM_FIELDS`): total, subtotal, tax, invoice_number,
   po_number, invoice_date, due_date. Line items, VAT numbers and parties are extracted but not claimed.
3. **No retraction model** (§6): retraction cannot be represented, so it is not implemented and no migration
   was invented for it.
4. **No source-authority policy** (unchanged from `8cdb1bc`): conflicts are reported, never resolved.
5. **Extraction confidence is absent, not zero**: `heuristic-v1` produces no meaningful confidence measure, so
   none is recorded rather than a fabricated one.
6. **Multilingual claims depend on the extractor**, which is English-label oriented (`Invoice No.`, `Total:`).
   Persian/Spanish documents will yield few or no claims; that is a real limitation of the existing extractor,
   not of the claim model, and it is why no multilingual claim metrics are reported here.
7. **Not production-validated**: no customer document has been processed, no load test, no failure injection
   beyond the tests above.
