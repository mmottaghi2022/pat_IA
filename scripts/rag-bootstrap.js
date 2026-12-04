#!/usr/bin/env node
// ============================================================================
// rag-bootstrap.js — M13.1: classify legitimate local knowledge, embed it with the real BGE-M3, and populate an
// isolated experimental RAG index.
//
//   node scripts/rag-bootstrap.js --dsn postgres://pat_app@… --index-version 2101 \
//        --exclude-doc acme-inv-1001 --exclude-doc acme-inv-1002-multipage …
//
// What it refuses to do:
//   • invent policies, suppliers or tags;
//   • index knowledge derived from the documents being evaluated (leakage);
//   • skip a failed embedding and call the index complete.
//
// Categories with no legitimate source are reported as `unavailable` with the reason — they are not padded with
// synthetic items to make the knowledge base look populated.
// ============================================================================
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Client } = require("pg");
const { TYPES, rankOf } = require(path.join(__dirname, "..", "documents/knowledge.js"));

const R = path.join(__dirname, "..");
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const argAll = (n) => process.argv.reduce((a, v, i) => (v === n ? [...a, process.argv[i + 1]] : a), []);
const arg = (n, d = null) => argAll(n)[0] ?? d;
const has = (n) => process.argv.includes(n);

const TENANT = "11111111-1111-1111-1111-111111111111";
const ORG_A = "aaaaaaaa-0000-0000-0000-00000000000a";
const EMBED = "bge-m3:latest";
const OLLAMA = process.env.OLLAMA_URL || "http://127.0.0.1:11434";
const DSN = arg("--dsn") || process.env.BENCH_DSN;
const VERSION = Number(arg("--index-version", "2101"));
const EXCLUDE = new Set(argAll("--exclude-doc"));
const DRY = has("--dry-run");

const readIf = (rel) => { try { return fs.readFileSync(path.join(R, rel), "utf8"); } catch { return null; } };
const excerpt = (text, from, len = 420) => {
  if (!text) return null;
  const i = text.indexOf(from);
  return i < 0 ? null : text.slice(i, i + len).replace(/\s+/g, " ").trim();
};

/**
 * Every item here is derived from something that exists in the repository. `related_document_ids` is the leakage
 * key: an item about a document may not enter that document's prompt.
 */
function discover() {
  const items = [];
  const unavailable = [];
  const add = (o) => {
    const rank = rankOf(o.type);
    items.push({ ...o, authority_rank: rank, knowledge_id: `${o.type}:${o.slug}` });
  };

  const claimsjs = readIf("documents/claims.js");
  const extractjs = readIf("documents/extract.js");
  const amountjs = readIf("ledger/amount.js");
  const taxjs = readIf("tax/rates.js");
  const vocab = readIf("regulators/vocabulary.json");
  const ingestion = readIf("documents/DOCUMENT_INGESTION.md");
  const xdocs = readIf("documents/XDOCS.md");

  const p1 = excerpt(amountjs, "Money", 400) || excerpt(amountjs, "decimal", 400);
  if (p1) add({ type: TYPES.AUTHORITATIVE_POLICY, slug: "money-exact-decimal",
    text: "Pat_IA monetary rule: amounts are exact decimal strings or integer minor units. Binary floating point is never used for authoritative monetary values. Source scale is preserved; a value is not silently rounded.",
    source_path: "ledger/amount.js", source_hash: sha(amountjs), validation_status: "authored", related_document_ids: [] });

  if (claimsjs) add({ type: TYPES.AUTHORITATIVE_POLICY, slug: "claim-provenance",
    text: "Pat_IA claim rule: every claim must carry a page (1-based), a source_text span and the document id it came from. A claim without provenance is not evidence and must be skipped with a stated reason.",
    source_path: "documents/claims.js", source_hash: sha(claimsjs), validation_status: "authored", related_document_ids: [] });

  const p3 = extractjs && excerpt(extractjs, "heuristic-v2", 380);
  if (p3) add({ type: TYPES.DOCUMENT_PROCEDURE, slug: "row-segmentation",
    text: "Invoice extraction procedure: Docling may emit an entire line-item table as one text block. Rows are segmented by exact arithmetic (quantity x unit price == line total in integer cents). A triple that fails the check is reported as ambiguous, never emitted as a row.",
    source_path: "documents/extract.js", source_hash: sha(extractjs), validation_status: "authored", related_document_ids: [] });

  if (extractjs) add({ type: TYPES.DOCUMENT_PROCEDURE, slug: "vendor-boundary",
    text: "Vendor field procedure: the value ends at the next field label (Bill To, customer, invoice number, due date, total, VAT, PO number). Text after the label belongs to another field and must not be captured.",
    source_path: "documents/extract.js", source_hash: sha(extractjs), validation_status: "authored", related_document_ids: [] });

  const p5 = excerpt(xdocs, "requirement", 360);
  if (p5) add({ type: TYPES.DOCUMENT_PROCEDURE, slug: "xdoc-evidence",
    text: "Xdocs procedure: a requirement is matched against evidence that resolves to a document, page and span. Missing or ambiguous evidence is routed to human review rather than asserted.",
    source_path: "documents/XDOCS.md", source_hash: sha(xdocs), validation_status: "authored", related_document_ids: [] });

  const p6 = excerpt(ingestion, "Docling", 360);
  if (p6) add({ type: TYPES.DOCUMENT_PROCEDURE, slug: "ingestion-flow",
    text: "Ingestion procedure: document -> Docling conversion -> extraction -> claim derivation -> indexing job -> worker -> indexed evidence. Conversion artifacts are immutable and referenced by the claims.",
    source_path: "documents/DOCUMENT_INGESTION.md", source_hash: sha(ingestion), validation_status: "authored", related_document_ids: [] });

  if (vocab) add({ type: TYPES.ORGANISATION_CONFIGURATION, slug: "jurisdiction-bases",
    text: "Jurisdiction configuration: the platform recognises three regulatory bases (US, EU, ES) plus a transposition tag. A statutory filing is refused when the applicable basis is not recorded.",
    source_path: "regulators/vocabulary.json", source_hash: sha(vocab), validation_status: "authored", related_document_ids: [] });

  if (taxjs) add({ type: TYPES.REFERENCE_MATERIAL, slug: "tax-rates-are-data",
    text: "Tax rates are configuration data, not code: VAT rates are looked up per jurisdiction and period rather than hardcoded in extraction rules.",
    source_path: "tax/rates.js", source_hash: sha(taxjs), validation_status: "authored", related_document_ids: [] });

  // Categories with no legitimate source in this repository. Reported, not invented.
  unavailable.push({ type: TYPES.SUPPLIER_PROFILE, reason: "the vendors of all four evaluated invoices are scored fields; indexing their profiles would leak the vendor answer" });
  unavailable.push({ type: TYPES.CUSTOMER_PROFILE, reason: "no customer master data in this corpus" });
  unavailable.push({ type: TYPES.VALIDATED_EXAMPLE, reason: "the only verified examples are the evaluated invoices themselves; using them would leak line items and totals" });
  unavailable.push({ type: TYPES.HUMAN_CORRECTION, reason: "no HIL correction has been recorded for these documents" });
  unavailable.push({ type: TYPES.EXPERIMENTAL_HYPOTHESIS, reason: "hypotheses are not knowledge and are excluded from prompts by design" });

  return { items, unavailable };
}

async function embedBatch(texts) {
  const res = await fetch(`${OLLAMA}/api/embed`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: EMBED, input: texts }) });
  if (!res.ok) throw new Error(`Ollama embed failed: HTTP ${res.status}`);
  const body = await res.json();
  if (!Array.isArray(body.embeddings) || body.embeddings.length !== texts.length) throw new Error("embedding count mismatch");
  return body.embeddings;
}

function filterLeakage(items, exclude) {
  return items.filter((i) => i.related_document_ids.some((d) => exclude.has(d)));
}

async function main() {
  const { items, unavailable } = discover();
  const leaked = filterLeakage(items, EXCLUDE);
  if (leaked.length) {
    console.error("REFUSING TO BOOTSTRAP: items derived from evaluated documents:", leaked.map((i) => i.knowledge_id));
    process.exit(2);
  }
  const tags = await (await fetch(`${OLLAMA}/api/tags`)).json();
  const digest = tags.models.find((m) => m.name === EMBED)?.digest || null;
  if (!digest) throw new Error(`${EMBED} is not installed`);
  console.log(`discovered ${items.length} knowledge items (${unavailable.length} categories unavailable)`);
  if (DRY) { console.log(JSON.stringify({ items: items.map((i) => ({ id: i.knowledge_id, type: i.type, rank: i.authority_rank })), unavailable }, null, 1)); return; }

  const vectors = await embedBatch(items.map((i) => i.text));
  const dims = vectors[0].length;
  if (dims !== 1024) throw new Error(`expected 1024 dims from bge-m3, got ${dims}`);
  const norms = vectors.map((v) => Math.sqrt(v.reduce((a, x) => a + x * x, 0)));
  if (norms.some((n) => Math.abs(n - 1) > 1e-3)) throw new Error("bge-m3 returned a non-L2-normalised vector");

  const client = new Client({ connectionString: DSN });
  await client.connect();
  await client.query("BEGIN");
  await client.query("SELECT set_config('patia.tenant_id',$1,true), set_config('patia.organisation_id',$2,true)", [TENANT, ORG_A]);
  await client.query("INSERT INTO rag.embedding_model (model_id,revision,dims,provider,preprocessing,is_local) VALUES ($1,$2,$3,'ollama','{\"normalization\":\"l2\"}'::jsonb,true) ON CONFLICT (model_id) DO NOTHING", [EMBED, digest, dims]);
  await client.query("INSERT INTO rag.index_version (index_version,tenant_id,organisation_id,build_inputs_digest,state,created_by,eval_snapshot,embedding_model_id) OVERRIDING SYSTEM VALUE VALUES ($1,$2,NULL,$3,'candidate','m13-bootstrap','{}'::jsonb,$4) ON CONFLICT (index_version) DO NOTHING", [VERSION, TENANT, `m13-${digest.slice(0, 12)}`, EMBED]);

  let indexed = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const nodeId = `${TENANT}:${ORG_A}:kb:${it.knowledge_id}`;
    const meta = {
      knowledge_type: it.type, authority_rank: it.authority_rank, source_path: it.source_path,
      source_hash: it.source_hash, validation_status: it.validation_status,
      provenance: `repo:${it.source_path}`, corpus_version: "m13-kb-1", related_document_ids: it.related_document_ids,
    };
    await client.query("INSERT INTO rag.node (index_version,node_id,tenant_id,organisation_id,kind,source_table,source_id,label,text,trust,meta) VALUES ($1,$2,$3,$4,'knowledge','knowledge',$5,$6,$7,'internal',$8::jsonb) ON CONFLICT (index_version,node_id) DO UPDATE SET text=EXCLUDED.text, meta=EXCLUDED.meta",
      [VERSION, nodeId, TENANT, ORG_A, it.knowledge_id, it.slug, it.text, JSON.stringify(meta)]);
    await client.query("INSERT INTO rag.embedding (index_version,node_id,model_id,dims,vector) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (index_version,node_id,model_id) DO UPDATE SET vector=EXCLUDED.vector",
      [VERSION, nodeId, EMBED, dims, vectors[i]]);
    indexed += 1;
  }
  await client.query("UPDATE rag.index_version SET vector_count = (SELECT count(*) FROM rag.embedding WHERE index_version=$1) WHERE index_version=$1", [VERSION]);
  // Verification inside the transaction, while the scope is still declared. Outside it, RLS hides every row and
  // a broken index would look empty-but-fine.
  const orphan = await client.query("SELECT count(*)::int n FROM rag.embedding e WHERE e.index_version=$1 AND NOT EXISTS (SELECT 1 FROM rag.node n WHERE n.index_version=e.index_version AND n.node_id=e.node_id)", [VERSION]);
  const trace = await client.query("SELECT count(*)::int n FROM rag.node WHERE index_version=$1 AND meta->>'source_hash' IS NOT NULL", [VERSION]);
  const dimsCheck = await client.query("SELECT count(DISTINCT dims)::int n, min(dims) d FROM rag.embedding WHERE index_version=$1", [VERSION]);
  await client.query("COMMIT");
  await client.end();
  if (dimsCheck.rows[0].n !== 1 || dimsCheck.rows[0].d !== 1024) throw new Error("embedding dimension check failed");
  if (orphan.rows[0].n) throw new Error(`${orphan.rows[0].n} embeddings without a node`);

  const report = {
    generated_at: new Date().toISOString(), index_version: VERSION, embedding: { model: EMBED, digest, dims, norm_min: Math.min(...norms), norm_max: Math.max(...norms) },
    indexed, traceable: trace.rows[0].n, documents_excluded: [...EXCLUDE], unavailable,
    by_type: Object.fromEntries([...new Set(items.map((i) => i.type))].map((t) => [t, items.filter((i) => i.type === t).length])),
    items: items.map((i) => ({ knowledge_id: i.knowledge_id, type: i.type, authority_rank: i.authority_rank, source_path: i.source_path, source_hash: i.source_hash.slice(0, 16) })),
  };
  fs.mkdirSync("/tmp/m13", { recursive: true });
  fs.writeFileSync("/tmp/m13/bootstrap.json", JSON.stringify(report, null, 1));
  console.log(JSON.stringify(report, null, 1));
}

module.exports = { discover, filterLeakage };

if (require.main === module) {
  main().catch((e) => { console.error("BOOTSTRAP FAILED:", e.message); process.exit(1); });
}
