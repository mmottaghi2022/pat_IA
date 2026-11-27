# Document Ingestion Harness (offline)

Local-only pipeline that turns uploaded business documents into **Markdown + lossless
Docling JSON + an application-owned extraction model**, links every extracted value back
to page evidence, and exposes it to Pat through the existing kernel/MCP tool gate.

**Nothing leaves the machine at runtime.** The converter is a self-hosted Docling Serve
container on loopback; there is no cloud OCR, no remote URL fetching, no external LLM.

```
upload / watched intake folder
   → validate (ext, magic bytes, MIME, size, pages, filename) → hash → quarantine → scan hook
   → local Docling Serve conversion (async task API, schema-discovered)
   → immutable original + document.json + document.md (+ optional page images)
   → typed finance extraction with page evidence
   → deterministic validation → review items
   → needs_review → (human approval) → validated
   → kernel/MCP tools → proposal only → existing ERP authorisation gate
```

---

## 1. Status model

| Status | Meaning | Who moves it |
|---|---|---|
| `uploaded` | Bytes stored, evidence registered | pipeline |
| `queued` | Waiting for the converter | pipeline |
| `converting` | Docling task in flight | pipeline |
| `converted` | Artifacts written, extraction running | pipeline |
| `needs_review` | Extraction + validation done; a human is needed | pipeline/API |
| `validated` | Human approved; proposals are now allowed | `POST /:id/approve` |
| `failed` | Conversion/extraction failed — review item opened | pipeline |

`needs_review` is not a formality: **validation never promotes a document by itself**,
and `validated` requires an identified actor plus zero open *blocking* review items.

---

## 2. API

Mounted at **`/api/ingest`**. Auth: `Authorization: Bearer $PAT_API_TOKEN` when set;
otherwise **loopback clients only**.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Converter reachability + declared schema, storage, limits |
| `POST` | `/` | Upload. Raw body (`application/pdf`, `image/*`, `text/*`, office types) with `X-Filename`, **or** `multipart/form-data` with field `file` |
| `GET` | `/` | List (`?status=`, `?document_type=`, `?limit=`) |
| `GET` | `/:id` | Document metadata + provenance |
| `GET` | `/:id/status` | Status, counts of open/blocking reviews |
| `GET` | `/:id/artifacts` | Artifact registry (kinds, sizes, sha256 — **no paths**) |
| `GET` | `/:id/artifacts/:kind` | Inline content: `markdown`, `docling_json`, `extraction` |
| `GET` | `/:id/extraction` | Normalized fields + line items |
| `GET` | `/:id/validation` | Latest validation result (checks + failures) |
| `POST` | `/:id/validate` | Re-run deterministic validation |
| `GET` | `/:id/reviews` | Review items (`?open=1`) |
| `POST` | `/:id/reviews/:reviewId/resolve` | Resolve/dismiss (`{actor, resolution, status}`) |
| `POST` | `/:id/approve` | **Explicit human approval** (`{approved_by, note}`) |
| `GET` | `/:id/actions` | Proposals for this document |
| `POST` | `/:id/actions` | Propose a downstream action (requires `validated`) |
| `POST` | `/:id/actions/:actionId/decide` | `{decision: approved\|rejected, actor, note}` |
| `GET` | `/:id/audit` | Hash-chained audit trail for the document |
| `GET` | `/audit/verify` | Verify the whole audit chain |

Example:

```bash
TOKEN=…   # optional locally
curl -s -X POST http://127.0.0.1:4000/api/ingest \
  -H "X-Filename: invoice-1001.pdf" \
  -H "Content-Type: application/pdf" \
  --data-binary @invoice-1001.pdf | jq
# { "document_id": "…", "status": "queued", "duplicate": false }

curl -s http://127.0.0.1:4000/api/ingest/<id>/status | jq
curl -s http://127.0.0.1:4000/api/ingest/<id>/artifacts/markdown | head -40
```

---

## 3. Kernel / MCP tools

Registered in `kernel/registry.js` (intent `document`), executed through the same
kernel gate as every other tool.

| Tool | Mode | Returns |
|---|---|---|
| `ingest_document` | write | Queues a **bare filename** from the intake folder → `document_id` |
| `get_document_status` | read | Status, type, page count, open/blocking reviews |
| `get_document_summary` | read | Evidence-linked summary (fields + page citations) |
| `get_document_artifact` | read | Inline `markdown` / `docling_json` / `extraction` (no paths) |
| `search_document_content` | read | Page-cited snippets, optionally scoped to one document |
| `get_financial_extraction` | read | Normalized fields, line items, money as decimal strings |
| `validate_financial_document` | write | Runs checks, opens review items |
| `propose_document_action` | write | Records a **proposal** only — needs a validated document |

Invariants enforced in `documents/tools.js`:

* responses contain `document_id`, never a filesystem path;
* summaries always carry `citations: [{page, text, ref}]`;
* `propose_document_action` refuses anything not `validated`;
* no tool posts to the ledger, creates a PO, or messages a supplier.

### Why not `/api/documents`?

`GET /api/documents` already exists and returns the ERP operation chain
(`core.documents`: orders / invoices / payments / production orders), consumed by the
dashboard's Documents tab. Reusing that path for ingestion would shadow an existing
method and overload one name with two unrelated meanings — exactly the data-plumbing
confusion this project keeps fixing.

So the gateway has its own prefix, **`/api/ingest`**, and the existing
`GET /api/documents` is untouched. If you need the ERP chain from a new client, call it
where it has always been.

MCP: `POST /api/mcp {method:"list_tools", params:{intent:"document"}}` returns the eight
schemas; `call_tool` proxies into the same kernel gate as function-calling.

**Optional upstream Docling MCP adapter.** If your Docling version ships an MCP server,
you may register it alongside Pat. It is *not* required: the harness talks to Docling
Serve over its REST API, so Pat keeps working with no extra subprocess. When adding one,
point it at the same loopback URL and keep the tool surface read-only.

## 3b. How to run Docling — the only external dependency

Pat has no PDF text layer of its own. It needs a local Docling Serve on loopback.
There are two supported ways to get one, and **one prohibited way** (any cloud/API
offering — documents must not leave the machine).

### Option A — Docker (preferred: reproducible, capped, air-gappable)

```bash
docker compose -f docker-compose.docling.yml up -d
npm run documents:check      # reads /openapi.json, prints the mapping, exits 0
```

**The image name and tag are accelerator-specific and the containers lag PyPI badly.**
Verified against `ghcr.io` on 2026-11-27:

| Image | Newest tag | Notes |
|---|---|---|
`docling-project/docling-serve-cpu` | `v1.1.0` | CPU; what the compose file pins |
`docling-project/docling-serve-cu126` | `v1.8.0` | CUDA 12.6 |
`docling-project/docling-serve` | `v1.1.0` | generic/default |

On the same day PyPI published **docling-serve 1.40.0**. So the container is roughly a
year of releases behind the package — pin whichever you actually run, and never trust a
tag you have not pulled:

```bash
docker pull ghcr.io/docling-project/docling-serve-cpu:v1.1.0
```

`npm run documents:check` prints the version the running service reports, and that version
is written into every document's provenance, so a silent image change is visible later.

### Option B — venv (machines with no container runtime)

```bash
./scripts/docling-setup.sh                 # venv + pinned PyPI version
./scripts/docling-serve.sh start           # 127.0.0.1:5001
./scripts/docling-serve.sh status
npm run documents:check
```

Cost: several GB, because `docling-serve` hard-requires `docling-jobkit[azure,gcloudstorage,gdrive,ray,rq,vlm]`
plus torch. That is inherent to the package (every version from 1.9 onward pulls some
subset of it), not something to trim — stripping it would leave a service that is not
Docling Serve.

Security posture is identical either way: bound to `127.0.0.1`, no cloud inference, no
remote URL fetching, and `documents/docling.js` refuses a non-private `DOCLING_URL`
unless `PAT_ALLOW_REMOTE=1`.

### What was verified against a running service (2026-11-27)

`docling-serve 1.40.0` installed from PyPI (`pip install docling-serve`), started with
`docling-serve run --host 127.0.0.1 --port 5001`:

| Fact | Value |
|---|---|
Reported version | `1.40.0` (PyPI latest; the newest CPU **container** is `v1.1.0`) |
Chosen endpoint | `POST /v1/convert/source/async` — JSON body, not multipart |
Request body | `{ options, sources: [{ kind: "file", base64_string, filename }] }` |
Task flow | `task_id` → `/v1/status/poll/{task_id}` → `/v1/result/{task_id}` |
Result shape | `{ document: { md_content, json_content, … }, status, processing_time, confidence }` |
API key | declared (`X-Api-Key`) but **not enforced** on a default local run |
Auth headers | sent only if `DOCLING_API_KEY` is set **and** the service declares a scheme |
Page count | `pages` is an **object** keyed by page number, not an array |
Tables | `tables[].data.table_cells[]` with `start_row_offset_idx` / `start_col_offset_idx` |
Evidence | every `texts[]` carries `prov[0].page_no` **and** `bbox` |

Hard-won details, now encoded in `tests/docling-extraction.test.js`:

* **Read the table, not the markdown.** Column meaning comes from the header row, so
  `QTY | UOM | UNIT PRICE | AMOUNT` is unambiguous. Guessing from a line of numbers was
  the source of the quantity/unit-price defects.
* **A totals label never shares a line with its value.** Docling emits the labels as
  one block group and the values as another (`"VAT"`, then `"EUR 0.00"`). An amount
  pattern that allows `\s` across newlines pairs the VAT label with the *net* value —
  which read 145,000.00 as the tax on a 175,450.00 invoice.
* **The machine-readable footer collapses into one paragraph**, destroying line
  anchors. Docling's `texts[]` keeps block boundaries, so the extractor uses those in
  preference to the markdown.
* **Markdown escapes underscores**: `Document type: supplier\_invoice`.

### Option C — cloud API

Prohibited by the harness. `assertLocal()` in `documents/docling.js` rejects a
non-loopback/private host before a single byte is sent.

### Retrieval reaches the prompt

`memory/retriever.js` puts page-cited snippets from the ingested corpus into the context
packet (`packet.documents`), and `server.js` renders them as:

```
DOCUMENT EVIDENCE (page-cited, from ingested documents — quote the page when you use it):
  [87972679] purchase_order p1: … [REVERSE] [CHARGE] (ART 196, DIR. 2006/112/EC) …
```

Three properties make evidence in a prompt safe, and each is tested:

* **cited** — `document_id` + page, or it is not evidence;
* **relevant** — query terms drop stopwords first, so an OR retry cannot match every
  chunk containing "the", and a question about cash does not drag in battery specs
  (that happened: the router's token matching let "ion" match inside "position");
* **deduplicated** — one hit per document, and identical snippets collapsed.

Retrieval stays lexical (FTS5). The measured case for embeddings has not changed: literal
recall@5 100%, paraphrase 80%, page accuracy 100% on the bench. Revisit when real-question
recall drops below ~0.90, or when questions are consistently semantic or cross-language.

### Re-conversion after an extractor change

Conversion is keyed on the file's SHA-256, so **re-uploading the same bytes returns the
existing document and never re-runs the extractor.** After a change to `extract.js`,
already-ingested documents keep the model they were given. Use:

```bash
curl -X POST localhost:4000/api/ingest/<document_id>/reconvert \
     -H 'content-type: application/json' \
     -d '{"actor":"operator","reason":"extractor fix"}'
# 202 { status: "queued", reviews_superseded: 1, evidence_unchanged: "<sha256>" }
```

What it does and does not touch:

* **Evidence is untouched** — the original's bytes, filename and hash are immutable
  (triggers enforce it); only derived artifacts (`document.json`, `document.md`) and the
  model are rebuilt.
* **The model is versioned, not overwritten** — a new `document_extractions` row is
  appended; the previous one stays as history.
* **Stale reviews are superseded**, not deleted: open reviews from the old run are
  resolved with `superseded by re-conversion`, so the queue clears without losing rows.
* **Refused** while a conversion is in flight (409 `IN_PROGRESS`) or when there is no
  original artifact (409 `NO_ORIGINAL`).

Verified by backfilling all 13 documents in the live DB: 13 → 0 without a retention
policy, and the one previously `failed` document converted cleanly.

### Air-gap (either option)

```bash
# Docker
docker pull ghcr.io/docling-project/docling-serve-cpu:v1.1.0
docker save ghcr.io/docling-project/docling-serve-cpu:v1.1.0 -o docling-serve.tar
# …copy… then:
docker load -i docling-serve.tar

# venv
pip download "docling-serve==1.40.0" -d wheels/          # on a connected host
pip install --no-index --find-links wheels/ "docling-serve==1.40.0"
```

Models come with the image, or with the `docling` package's own download step. Once
installed, set `HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1` (already in the compose
file) so nothing reaches out at runtime.


---

## 4. Data model (SQLite `pat.db`, migration `001_documents.sql`)

| Table | Purpose |
|---|---|
| `documents` | Lifecycle, provenance (converter/model version, config, duration), sha256 |
| `document_artifacts` | Immutable artifact registry (`original`, `docling_json`, `markdown`, `page_image`, `extraction`) |
| `document_extractions` | Normalized model per run (extractor + version) |
| `document_validations` | Deterministic check results |
| `document_reviews` | Human review items (`blocking` / `warning`) |
| `document_actions` | Downstream proposals and decisions |
| `document_audit` | Append-only, hash-chained lifecycle trail |

Money is stored as **decimal strings**; arithmetic runs on integer minor units (BigInt).
No `REAL`/float column touches an amount anywhere.

Storage layout (`PAT_DOCUMENT_ROOT`, default `./var/documents`):

```
var/documents/<yyyy>/<mm>/<document_id>/original-<random>.<ext>   write-once, 0440
                                        document.json             lossless Docling JSON
                                        document.md               readable derivative
                                        page-0001.png             optional review image
var/documents/quarantine/<sha256>                                 pre-acceptance staging
var/intake/                                                       watched drop folder
```

`var/` is git-ignored and **denied by the static middleware** before `express.static('.')`
— artifacts are never web-reachable.

---

## 4b. Retrieval (FTS5, not vectors)

`documents/search.js` indexes converted text for retrieval. Migration
`002_document_search.sql` adds an FTS5 table (`document_chunks`) — FTS5 ships with
the bundled SQLite, so this is **zero new dependencies and works air-gapped**.

**Chunking invariant:** a chunk never crosses a page boundary, and each table is its
own chunk. That is what keeps `page` an exact citation for every hit — a
token-window chunker would silently break the evidence contract.

**Query safety:** every term is quoted before it reaches `MATCH`, so `205/55R16`,
`25,000`, `*` or an unbalanced quote can never produce a syntax error or an
injection. AND first (precision), automatic OR retry (recall).

**Tool:** `search_document_content` serves from the index, with `document_id` /
`document_type` filters, and falls back to a direct scan for documents converted
before the index existed.

### Measured, not assumed

`npm run eval:retrieval` builds a throwaway index from the committed corpus
(16 documents, 18 pages, all types) and runs two query sets:

| Set | What it is | recall@1 | recall@5 | MRR | page accuracy |
|---|---|---|---|---|---|
| **literal** (25 queries) | what finance actually asks: `INV-1001`, `Account Number 12345678`, `late delivery penalty` | **100%** | **100%** | 1.00 | **100%** |
| **paraphrase** (10 queries) | shares few/no tokens: *"how much do we pay every month for the forklift"* | 50% | **80%** | 0.62 | — |

**Decision from this data:**

* Lookup-style retrieval is solved by full text. A vector index would add a model,
  an index build and a silent-miss failure mode for **no** measured gain.
* Paraphrase retrieval is the one place an embedding ranker would pay (2 of 10
  queries currently miss entirely). `documents/search.js` is the seam: a vector
  scorer plugs in beside `bm25` and fuses by RRF, and every hit must still carry
  `{page, snippet}` or it is discarded.
* Re-run the eval before and after any such change — the numbers, not the
  intuition, decide. `tests/search.test.js` fails CI if literal recall@5 drops
  below 0.90.

Regenerate the corpus with `npm run corpus` (deterministic: PDFs with real xref
tables, Docling-shaped JSON, Markdown, plus `golden.json` / `paraphrase.json`).

---

## 5. Validation (`documents/validate.js`)

Deterministic, no LLM, no auto-correction. Failures open review items.

| Check | Severity |
|---|---|
| `subtotal + tax = total` | blocking |
| line items sum to subtotal/total | blocking |
| line-item amount unparsable | blocking |
| required fields per document type | blocking |
| duplicate invoice (same number + vendor) | blocking |
| vendor not found in `core.parties` (when the DB is reachable) | blocking |
| bad money format / bad date / due < invoice | blocking |
| date implausibly old (> 2000), future > 1 year | warning |
| currency outside the supported list | blocking |
| bank statement `opening ± movement = closing` | warning on mismatch, blocking if balances missing |
| `unknown` document type | blocking |

Misclassification (`unknown`) is deliberately blocking: guessing a type is worse than
asking a human.

---

## 6. Security posture & threat model

| Concern | Control |
|---|---|
| Public exposure of converter | Binds `127.0.0.1:5001` only; non-private hosts refused unless `PAT_ALLOW_REMOTE=1` |
| Data exfiltration | No outbound call in the harness besides the loopback converter; `HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`, remote services disabled in compose |
| Malicious files | Extension + magic-byte + MIME + size + page-count checks, quarantine staging, optional scan hook (`DOC_SCAN_COMMAND`) |
| Malware scanning | Hook is pluggable; without it, documents are recorded `unscanned` (visible in the audit trail) rather than assumed clean |
| Path traversal | Filenames sanitized; intake accepts bare names only; `resolveArtifact` refuses paths escaping the root |
| Untrusted text | Never executed, never fed to a shell; control chars stripped before storage/return; documents are **data, not instructions** |
| Unauthorized access | Bearer token when configured; otherwise loopback only |
| Resource abuse | `DOC_MAX_BYTES`, `DOC_MAX_PAGES`, `DOCLING_TIMEOUT_MS`, container `mem_limit`/`cpus`/`pids_limit`, non-root, read-only rootfs |
| Silent converter drift | Pinned image tag; runtime version recorded per document; unknown option names dropped **and reported**, `to_formats` missing = hard failure |
| Unauthorized writes | No document tool can post; proposals need `validated` + human decision; ledger writes stay behind the existing HIL/accounting gates |

### Threat model — what this does *not* solve

* A compromised container can read the bytes it is asked to convert (scope it: no host
  mounts, no network).
* OCR/extraction errors are surfaced as *review items*, not prevented. Adversarial
  invoices are a human-review problem by design.
* Without a scan command, malware detection is **absent** — the state says so.
* Rate limiting and multi-tenant isolation are out of scope (single-tenant, local).

---

## 7. Deployment

### 7.1 Local development

```bash
npm install
cp .env.example .env              # fill DATABASE_URL only
docker compose -f docker-compose.docling.yml up -d
npm run documents:check           # prints the discovered endpoint + options
node server.js                    # or ./scripts/start.sh
npm test                          # offline: 44 unit/integration tests
```

### 7.2 Offline / air-gapped provisioning

1. **On a connected machine**

   ```bash
   docker pull ghcr.io/docling-project/docling-serve:v1.9.0
   docker save ghcr.io/docling-project/docling-serve:v1.9.0 -o docling-serve-v1.9.0.tar
   ```

   Model weights are baked into the published image. If you mount a models volume,
   populate it now (`docker run … docling-tools models download`) and freeze it.

2. **Transfer** `docling-serve-v1.9.0.tar` to the target host.

3. **On the air-gapped host**

   ```bash
   docker load -i docling-serve-v1.9.0.tar
   docker compose -f docker-compose.docling.yml up -d   # no pull occurs
   npm install --offline   # or vendor node_modules
   npm run documents:check
   ```

4. Confirm isolation: `curl -s http://127.0.0.1:5001/openapi.json | head -c 80`, and
   verify no container network egress is allowed by policy.

Never change the image tag to `latest` — `npm run documents:check` warns when the
running version disagrees with `DOCLING_VERSION`.

### 7.3 Environment variables

See `.env.example`. The important ones:

| Variable | Default | Notes |
|---|---|---|
| `DOCLING_URL` | `http://127.0.0.1:5001` | Must be loopback/private unless `PAT_ALLOW_REMOTE=1` |
| `DOCLING_VERSION` | `v1.9.0` | Must match the compose tag; recorded as provenance |
| `DOCLING_API_KEY` | empty | Sent using the scheme the OpenAPI schema declares |
| `DOCLING_TIMEOUT_MS` | `180000` | Whole-conversion budget |
| `DOC_MAX_BYTES` | `26214400` | 25 MB |
| `DOC_MAX_PAGES` | `50` | PDF page estimate |
| `PAT_DOCUMENT_ROOT` | `./var/documents` | Never served |
| `PAT_INTAKE_DIR` | `./var/intake` | Watched drop folder |
| `DOC_WATCH_INTAKE` | `0` | `1` = watch the folder |
| `PAT_API_TOKEN` | empty | Empty = loopback-only access |
| `DOC_SCAN_COMMAND` | empty | e.g. `clamdscan --no-summary -` |
| `DOC_EXTRACTOR` | `heuristic-v1` | Pluggable |

---

## 8. Backup & retention

* **Back up** `pat.db` (WAL-checkpointed) **and** the whole `PAT_DOCUMENT_ROOT`
  together — artifact rows are meaningless without their files. `sqlite3 pat.db ".backup …"`
  is the safe copy while the server runs.
* Originals are write-once (`0440`, `flag: 'wx'`): re-converting never mutates evidence.
* Retention is not automated. Suggested policy: keep originals + `document.json`
  for the statutory period; `document.md`, `extraction` and `page_image` are
  derivable and can be pruned. Deleting a `documents` row is blocked by FKs while
  artifacts/extractions exist — a deliberate guard.
* The audit chain (`document_audit`) must be exported before any retention purge;
  `GET /api/ingest/audit/verify` proves it is intact.

---

## 9. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `DOCLING_UNREACHABLE` | Container down / wrong port | `docker compose -f docker-compose.docling.yml up -d`, then `npm run documents:check` |
| `REMOTE_CONVERTER_BLOCKED` | `DOCLING_URL` is not loopback | Use loopback, or accept the risk with `PAT_ALLOW_REMOTE=1` |
| `SCHEMA_MISMATCH` | Deployed version lacks `to_formats` | Pin the compose image to a supported version; do not patch the client |
| `CONVERT_TIMEOUT` | Large scan / OCR | Raise `DOCLING_TIMEOUT_MS`; lower `DOC_MAX_PAGES` |
| Status stuck `queued` | Worker died or `DOC_WATCH_INTAKE=0` with no upload | Restart the server; uploads always enqueue |
| `BLOCKING_REVIEWS` on approve | Validation failures still open | Resolve each review item (or fix the extraction) — never auto-dismiss |
| `NOT_VALIDATED` on propose | Approval not done yet | `POST /:id/approve` with an actor |
| 401 on `/api/ingest` | `PAT_API_TOKEN` set, no header | Send `Authorization: Bearer …` |
| 413 | Over `DOC_MAX_BYTES` | Raise the limit or split the file |

---

## 10. Extension points

* **Extraction** — `extract.registerExtractor("docling-graph", fn)` returning the same
  `{document_type, fields, line_items}` shape. Storage, validation and approval are
  unaffected. A local Ollama model belongs here, never in the validation layer.
* **Semantic search** — `agent_memories.embedding` / a future `chunks` table is the
  seam; `search_document_content` already returns page-cited snippets to rank.
* **Scanning** — `DOC_SCAN_COMMAND` receives the bytes on stdin; exit 0 = clean.
* **MCP** — `getMcpToolSchemas("document")` already emits MCP-format schemas.

## 11. Deliberately out of scope (v1)

* Automating the ledger write after approval. `document_actions.status = approved`
  authorises a human/ERP workflow to continue; the posting still goes through
  `record_invoice` / `record_payment` and the existing HIL/accounting gates.
* Multi-tenant isolation, rate limiting, and SSO.
* Embedding-based retrieval (SQL retrieval only, as with the rest of V0).
