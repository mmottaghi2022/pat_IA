# M13 Phase 3 — knowledge catalogue coverage and readiness audit

Branch `m12-p0a-isolation`. Audit only: no policy invented, no ground truth changed, no Docling/extraction/RAG/
model change, no migration, no production data.

**Headline: the audit cannot be completed. One required source is absent (a business decision, not an
engineering gap) and live retrieval verification is blocked because the embedding model is no longer
installed.** Both are reported below with evidence; neither is worked around.

---

## 1. Method

Two independent checks:

1. **Static inventory** (`scripts/rag-bootstrap.js` `discover()` + file hashes): what sources exist, what the
   catalogue contains, what each benchmark task requires.
2. **Live retrieval** (`scripts/knowledge-coverage.js`): probe each required item with **the question that needs
   it** — never the item's own text — through `documents/rag-context.js` (real bge-m3 + PostgreSQL under the
   `pat_app` role with RLS, tenant/organisation scope from the session). Statuses are mutually exclusive and
   evidence-backed.

---

## 2. Coverage matrix

Statuses: `SOURCE_ABSENT` · `SOURCE_PRESENT_NOT_INGESTED` · `INGESTED_NOT_INDEXED` ·
`INDEXED_NOT_RETRIEVABLE` · `RETRIEVABLE` · `INTENTIONALLY_EXCLUDED`.

### 2.1 The six previously identified gaps

| knowledge id | rank | source + provenance | status **now** | prior evidence |
|---|---|---|---|---|
| `authoritative_policy:approval-thresholds` | 1 | **none exists** | **`SOURCE_ABSENT`** | exhaustive grep of docs, config tables, `security/people.js`, `kernel/registry.js`: no threshold, band or approver-by-amount rule |
| `organisation_configuration:role-scopes` | 1 | `documents/PEOPLE_AND_PERMISSIONS.md` + `security/people.js` (hash `…`), corroborated by 10 roles / 10 scopes | `SOURCE_PRESENT_NOT_INGESTED` | indexed in M13.8 disposable index 2102 (12 items) |
| `authoritative_policy:source-authority` | 1 | `documents/AGENT_CAPABILITY_REPORT.md`, hash `e61529de5f226011…` | `SOURCE_PRESENT_NOT_INGESTED` | same |
| `organisation_configuration:workflow-steps` | 1 | `hs_workflow_kinds` + `skills` **database rows**, hash `dc61394fcd6c7058…` | `SOURCE_PRESENT_NOT_INGESTED` | same |
| `document_procedure:purchase-three-way-match` | 2 | `documents/XDOCS.md` (`ADOC.PUR.INVOICE`, `XDOC.PO`), hash `7e66a97848fc6f1e…` | `SOURCE_PRESENT_NOT_INGESTED` | same |
| `document_procedure:object-identity` | 2 | `documents/XDOCS.md` (`XDOC.OBJ.APPROVAL` + `pending_parties`), hash `7e66a97848fc6f1e…` | `SOURCE_PRESENT_NOT_INGESTED` | same |

Why `SOURCE_PRESENT_NOT_INGESTED` rather than `RETRIEVABLE`: index 2102 was created in a **disposable cluster
that no longer exists**, and re-ingestion is currently **blocked** (§3). The earlier "rank 1/12" evidence was
**self-retrieval** — the item queried with its own text — which this brief explicitly forbids as proof of
realistic retrievability.

### 2.2 All nine knowledge ids required by the benchmark

| knowledge id | required by | status |
|---|---|---|
| `authoritative_policy:approval-thresholds` | T1, T2, H1 | **`SOURCE_ABSENT`** |
| `organisation_configuration:role-scopes` | T2 | `SOURCE_PRESENT_NOT_INGESTED` |
| `document_procedure:purchase-three-way-match` | T3, T4, T5, T6, T12 | `SOURCE_PRESENT_NOT_INGESTED` |
| `authoritative_policy:claim-provenance` | T5 | `SOURCE_PRESENT_NOT_INGESTED` |
| `organisation_configuration:workflow-steps` | T6 | `SOURCE_PRESENT_NOT_INGESTED` |
| `document_procedure:object-identity` | T7, H4 | `SOURCE_PRESENT_NOT_INGESTED` |
| `authoritative_policy:source-authority` | H2 | `SOURCE_PRESENT_NOT_INGESTED` |
| `reference_material:tax-rates-are-data` | H3 | `SOURCE_PRESENT_NOT_INGESTED` |
| `organisation_configuration:jurisdiction-bases` | H3 | `SOURCE_PRESENT_NOT_INGESTED` |

### 2.3 Intentionally excluded (documented, not missing)

| category | reason |
|---|---|
| `supplier_profile` | the four evaluated vendors are **scored fields**; indexing profiles would leak the vendor answer |
| `customer_profile` | no customer master data in this corpus |
| `validated_example` | the only verified examples are the evaluated invoices themselves → leakage |
| `human_correction` | no HIL correction exists for these documents |
| `experimental_hypothesis` | hypotheses are not knowledge; excluded by design |

---

## 3. Blocker: embedding model unavailable

`scripts/rag-bootstrap.js` and the coverage audit both fail at the first embedding call:

```
BOOTSTRAP FAILED: bge-m3:latest is not installed
ollama list → qwen2.5:1.5b   (only)
```

The Ollama store has now lost registrations **twice** in this engagement (once at server start, once during the
1.5 B pull). Blobs are partially present but `bge-m3` must be re-fetched: at the observed 486 KB/s it reports
**~38 minutes**. Until it is restored:

- nothing can be embedded, so nothing can be indexed;
- therefore no item can be **retrieved**, and no isolation check can be demonstrated live;
- every retrieval status is `NOT_EVALUABLE`, not "absent" and not "passing".

---

## 4. Readiness results — separated, never collapsed

| dimension | result |
|---|---|
| Source coverage | **8 of 9** required ids have a valid, hashable source |
| Ingestion coverage | **0 of 9** currently ingested (blocked: no embedder) |
| Index coverage | **0 of 9** in any existing database (disposable index destroyed) |
| Retrieval coverage | **`NOT_EVALUABLE`** — no index, no embedder |
| Provenance integrity | **8 of 9** sources carry `source_path` + SHA-256; `approval-thresholds` has none because it does not exist |
| Authority metadata integrity | defined per type (rank 1–3 for these items); **not verifiable** without an index |
| Tenant/organisation isolation | **`NOT_EVALUABLE`** (no index to leak from; the policy itself is unchanged and tested elsewhere) |
| Unsupported tasks | **T1, T2, H1** — all require `approval-thresholds` |

---

## 5. The approval-policy finding, restated

`authoritative_policy:approval-thresholds` remains **`SOURCE_ABSENT`** after re-checking the full inventory.
There is no monetary approval authority anywhere in the repository: permission scopes are labels, not amounts.

Consequences, unchanged and deliberately not worked around:

- **T1, T2, H1 stay `UNSUPPORTED_TASK`**; their ground truth is not edited.
- Pat_IA must *abstain* on "who approves this" and name the missing policy — not infer an approver from a role
  name, and not treat `finance` as monetary authority.
- This is a **decision required from a business owner**, not an engineering task. I will not invent thresholds.

---

## 6. Per-task mapping

| task | split | required ids | status |
|---|---|---|---|
| T1-approval-rule | dev | approval-thresholds | **UNSUPPORTED_TASK** |
| T2-approver | dev | approval-thresholds, role-scopes | **UNSUPPORTED_TASK** |
| T3-supporting-docs | dev | purchase-three-way-match | supported (retrieval NOT_EVALUABLE) |
| T4-three-way-match | dev | purchase-three-way-match + objects | supported (objects empty — separate gap) |
| T5-missing-evidence | dev | purchase-three-way-match, claim-provenance | supported |
| T6-next-step | dev | purchase-three-way-match, workflow-steps | supported |
| T7-object-association | dev | object-identity + objects | supported |
| T12-abstain | dev | purchase-three-way-match | supported |
| H1-policy | heldout | approval-thresholds, purchase-three-way-match | **UNSUPPORTED_TASK** |
| H2-conflict | heldout | source-authority | supported |
| H3-tax | heldout | tax-rates-are-data, jurisdiction-bases | supported |
| H4-identity | heldout | object-identity | supported |

Additional gap surfaced by this mapping: **T4/H4 also need `objects` rows, and `objects` is empty** (§ earlier
audit). Their task status is "supported by knowledge" but not evaluable end-to-end until object fixtures exist
through the authorised `create_object` path.

---

## 7. Readiness decision

**`RAG_NOT_READY` for M13.8.** Three independent reasons, any one sufficient:

1. **`SOURCE_ABSENT`** for a required item → 3 of 12 tasks unsupported.
2. **No embedder and no persistent index** → retrieval, provenance and isolation cannot be demonstrated.
   `NOT_EVALUABLE` never counts as ready.
3. **No `search_knowledge` tool exists** — the model-directed acquisition path is designed (M13.8 Phase 2) but
   not implemented, so there is no application interface to audit against.

### To reach readiness, in order

1. Restore `bge-m3` (re-pull ~1.2 GB) and pin the store so registrations survive pulls. This is a prerequisite
   for every other step and has now failed twice.
2. Re-run `scripts/knowledge-coverage.js` against a disposable cluster at a **fixed index version**; it is
   written and ready, and it reports all six statuses separately.
3. Obtain a business decision on approval authority, or formally withdraw T1/T2/H1.
4. Seed `objects` through `create_object`/`add_spec`/`create_relation` (labelled `m13-fixture`) before T4/H4.
5. Then, and only then, implement the read-only `search_knowledge` tool and run M13.8.

---

## 8. Artefacts

- `scripts/knowledge-coverage.js` — the audit harness (six statuses, task mapping, isolation check, task-question
  probes). Runnable as soon as an embedder exists; it fails loudly, never silently.
- No production file, extraction rule, claim, RAG weight, threshold or model was changed.
- Static evidence in this report was produced by `discover()`: 12 catalogue items, 8 of 9 required present,
  1 absent, 5 intentionally excluded categories.
