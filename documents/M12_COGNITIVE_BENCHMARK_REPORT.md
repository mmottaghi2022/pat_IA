# M12 — End-to-end cognitive document benchmark (Docling + v1/v2/Qwen/hybrid + BGE-M3 + PostgreSQL)

Branch `m12-p0a-isolation`. Everything below was executed on this machine against real files, the real local
models and a real PostgreSQL RAG schema. No mocks, no seeded answers, no HashEmbedder.

---

## 1. Environment actually used

| | |
|---|---|
| Database | **disposable cluster** `postgres://pat_app@127.0.0.1:59142/core` (schema + 002 + proposed 004–007 + `provision-app-role.sh`). **The live database has no `rag` schema** — confirmed earlier, and not used. |
| Tenant / org | `11111111-…` / `aaaaaaaa-…` (a second org `bbbbbbbb-…` exists for the isolation check) |
| Index versions | v1 → **2001**, v2 → **2002**, Qwen → **2003**, hybrid → **2004** (all `candidate`, none active) |
| Qwen | `qwen2.5:0.5b`, digest `a8b0c51577010a27…`, loopback `127.0.0.1:11434` |
| Embeddings | `bge-m3:latest`, digest `7907646426070047…`, **1024 dims**, L2 norms 1.0000–1.0000 |
| Docling | docling-serve 1.40.0 / docling 2.154.0, default pipeline |

RLS was **not** weakened. In fact it stopped the harness: `new row violates row-level security policy for table
"node"` — the benchmark had no `platform.membership` row. The fix was to seed the membership (the ordinary
condition under which a write is allowed), not to relax the policy.

## 2. Corpus (v1 fixtures, real files)

| document | kind | pages | Docling tables | conversion |
|---|---|---|---|---|
| acme-inv-1001 | digital PDF | 1 | 0 | 1438 ms |
| acme-inv-1002-multipage | digital PDF | 2 | 0 | 1136 ms |
| bosch-inv-77120 | digital PDF | 1 | 0 | 1087 ms |
| continental-inv-20841 | digital PDF | 1 | 0 | 1145 ms |
| peppol-invoice | **native UBL/Peppol XML** | 1 | — | 17 ms (structured parser) |

**Gaps, stated plainly:** no Spanish PDFs, no scanned/OCR documents, no credit notes, no multi-rate VAT, no
discounts/allowances, no negative totals, no hybrid PDF-with-embedded-XML. Ground truth was transcribed from the
PDFs' own text (direct extractor) in the earlier stage and reused unchanged.

## 3. Extraction results — v1 vs v2 vs Qwen

| document | v1 vendor | v1 items | v2 vendor | v2 items | Qwen | Qwen items | Qwen latency |
|---|---|---|---|---|---|---|---|
| acme-inv-1001 | ✗ | 0/3 (1 false) | ✓ | **3/3** | ✓ parsed | 2/3 (p=0.67) | 3131 ms |
| acme-inv-1002 (2p) | ✗ | 0/4 (2 false) | ✓ | **4/4** | ✓ parsed | 3/4 (p=0.75) | 2358 ms |
| bosch-inv-77120 | ✗ | 0/2 (1 false) | ✓ | **2/2** | ✓ parsed | 2/2 (p=1.00) | 1667 ms |
| continental-inv-20841 | ✗ | 0/2 (1 false) | ✓ | **2/2** | **✗ malformed JSON** | 0/2 | 1699 ms |
| peppol-invoice (UBL) | ✓ | — | ✓ | — | parsed, all null | — | 1029 ms |

**Would you look at that**: a 0.5B model reads the header fields correctly on 3/4 invoices (vendor, number,
total all exactly right), extracts 7 of 11 line items, and on the fourth produces **invalid JSON**, which is
recorded as a model failure — the harness does not repair it. That is the honest behaviour the brief demands.

Deterministic v2 still wins on line items (11/11, 0 false positives) because it segments rows by exact
arithmetic on the same Docling block. Qwen is the better *header* reader of the two, and the worse *structure*
reader.

Qwen evidence is persisted per document: model digest, prompt version `qwen-extract-v1`, prompt SHA-256, raw
response SHA-256, raw preview (first 240 chars), latency, and the parse failure reason.

## 4. Hybrid reconciliation

| document | agreed | disagreed | only v2 | only Qwen |
|---|---|---|---|---|
| acme-inv-1001 | 8 | 0 | 0 | 0 |
| acme-inv-1002 | 8 | 0 | 0 | 0 |
| bosch-inv-77120 | 8 | 0 | 0 | 0 |
| continental-inv-20841 | 0 | 0 | 8 | 0 (Qwen failed) |

**No genuine disagreement occurred**, so the arbitration path was never exercised and **HIL referrals = 0**. That
is a real limitation of the corpus, not a success: an agreement-only corpus cannot validate a disagreement rule.

## 5. Monetary precision

- Line items keep source scale exactly: `"5.25"`, `"630.00"`, `"2.50"` — string decimals, no float path.
- Claim values are canonicalised by **dropping trailing zeros**: `total = "1911.6"`, `subtotal = "1770"`, while
  the line items retain `"1911.60"`/`"1770.00"`. Numerically exact, **scale not preserved** at claim level.
- The `{digits, scale}` helper exists in the harness (`decimalParts`) but claim generation does not carry scale.
- Arithmetic consistency was used only as a **constraint** (v2 rejects `qty × unit ≠ total`), never as proof that
  a row exists.

Not exercised: `1.911,60` (Spanish separator), negatives, credit notes, multi-rate VAT, rounding-to-currency.

## 6. Vector RAG — actual BGE-M3 into actual PostgreSQL

16 nodes (4 configs × 4 PDFs + UBL), embedded in **571 ms** total, stored in `rag.embedding` with model
`bge-m3:latest`, dims 1024, then read back and scored by cosine.

| query | type | v1 | v2 | Qwen | hybrid |
|---|---|---|---|---|---|
| `INV-1002` | identifier | 1 | 1 | 1 | *invalid* |
| `Bosch Inc invoice INV-77120` | vendor+number | 1 | 1 | 1 | 1 |
| `powder coat finish line item` | line item | 1 | 1 | 1 | *invalid* |
| `total 5417.28 EUR with VAT` | totals/VAT | 1 | **1** | **5 (miss)** | *invalid* |

Two findings worth the whole exercise:

1. **The Qwen miss on `q-total` is an extraction failure, not a retrieval failure** — Continental's extraction
   failed, so its claims never contained `5417.28`; the vector index could not have found it. This is exactly the
   causation the brief asks to separate, and it is visible in the data rather than inferred.
2. **The hybrid configuration's retrieval numbers are invalid and I will not report them as a result.** Its node
   text was left empty by my harness, so its vectors are meaningless. That is a harness defect, not a finding.

Isolation: organisation B sees **0** rows of the organisation A experimental index.

## 7. Xdocs, e-invoice validation, HIL — what actually ran

| stage | status |
|---|---|
| Existing deterministic Xdocs | **not run** — no callable match entry point was located in the time available (`documents/xdocs.js` exports a large surface; I did not guess one) |
| RAG-assisted experimental Xdocs | **not implemented** |
| Peppol UBL detection + parse → canonical markdown/facts | **executed** (17 ms) |
| XSD / Schematron / EN 16931 semantic validation | **NOT_EVALUABLE** — no validation artefacts in the repo, and downloading them was not authorised |
| CII / Factur-X / ZUGFeRD / Spanish national profile | **not available** in this corpus |
| HIL review of a real ambiguity | **not run** — no disagreement occurred; the mechanism (`document_failures` + append-only history) is in place from the previous stage |

A schema-valid invoice would still not be legally compliant, and none of that was claimed.

## 8. Timing and resource notes (Apple M2, 8 GB)

Docling 1.1–1.4 s/document; Qwen 1.0–3.1 s/invoice (0.5B, `num_predict=400`, temperature 0); BGE-M3 571 ms for
16 texts (~36 ms/text); full sequential pipeline ≈ 6–8 s/document. Qwen and BGE-M3 were **not** run concurrently
with any other model; no memory-pressure test was performed, so no concurrency claim is made.

## 9. Comparison table (executed measurements only)

| metric | v1 | v2 | Qwen | hybrid |
|---|---|---|---|---|
| Vendor accuracy | 1/5 (UBL only) | **5/5** | 3/4 | 5/5 (by construction) |
| Line-item recall | 0.00 | **1.00** | 0.64 | n/a (no disagreement) |
| Line-item precision | 0.00 | **1.00** | 0.82 | n/a |
| False extractions | 5 | **0** | 2 | n/a |
| Parse failures | 0 | 0 | **1** | n/a |
| Monetary scale preserved (claims) | no | no | no | no |
| Provenance (page/span) | partial | **complete** | partial | n/a |
| Candidate recall@5 | 4/4 | **4/4** | 3/4 | **NOT_EVALUABLE** |
| MRR | 1.00 | **1.00** | 0.85 | NOT_EVALUABLE |
| Xdocs match accuracy | NOT_EVALUABLE | NOT_EVALUABLE | NOT_EVALUABLE | NOT_EVALUABLE |
| HIL referral rate | 0/5 | 0/5 | — | 0/5 |
| End-to-end latency | ~6 s | ~6 s | ~8 s | ~8 s |

Sample size is **5 documents**. Nothing here supports a generalisation.

## 10. Classification

| item | status |
|---|---|
| Docling → canonical text → v1/v2 → claims | **executed on real files** |
| Local Qwen extraction with real generation | **executed**, incl. one genuine malformed-output failure |
| BGE-M3 embeddings through `OllamaEmbedder` semantics | **executed** (1024-d, L2, digest recorded) |
| PostgreSQL vector persistence + retrieval | **executed** (disposable cluster, RLS enforced) |
| Hybrid reconciliation | **implemented, not exercised** (no disagreements) |
| RAG-assisted Xdocs | **not implemented** |
| Deterministic Xdocs | **not run** |
| E-invoice schema/semantic validation | **NOT_EVALUABLE** (no artefacts) |
| HIL review with correction + re-run | **not run** (no referrals) |
| Dashboard "Cognitive Document Pipeline Lab" | **not implemented** — records exist in `/tmp/cognitive/report.json` and `extraction_experiments`; the panel and browser test were not built |

## 11. Recommendation

Develop **v2 as the structural extractor** (it is measurably right on every invoice, with provenance) and treat
**Qwen as a header-field proposal source** — it is surprisingly good at vendor/number/total for 0.5 B, but it
cannot be trusted for tables and it fails hard on some inputs. Do not let a sub-1B model write claims.

Next, in order: (1) fix claim-level monetary scale, (2) build a corpus **with genuine disagreements** so the
hybrid/HIL path is actually tested, (3) add Spanish/scanned/credit-note fixtures, (4) then the dashboard lab and
Xdocs-assisted path.

## 12. Commit and status

Committed on `m12-p0a-isolation`. Files: `scripts/cognitive-benchmark.js`, this report. **Nothing pushed,
nothing activated**: extractor v1 remains the default, no index version was promoted, RLS untouched, and no
invoice content left the machine.
