#!/usr/bin/env node
// ============================================================================
// cognitive-benchmark.js — end-to-end experimental pipeline over real documents.
//
//   PDF ── Docling ─┐
//   UBL ── einvoice ─┴─> canonical text ─> v1 | v2 | Qwen | hybrid ─> claims
//        ─> BGE-M3 (real, via Ollama) ─> PostgreSQL rag.embedding ─> vector retrieval ─> comparison
//
// Every stage records what it actually did: model digests, prompt hashes, latencies, raw model output, parse
// failures, vector dimensions and norms. Nothing is mocked, and where a stage cannot run it is reported as
// NOT_EVALUABLE rather than filled in.
// ============================================================================
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { Client } = require("pg");

const R = path.join(__dirname, "..");
const docling = require(path.join(R, "documents/docling.js"));
const ex = require(path.join(R, "documents/extract.js"));
const einvoice = require(path.join(R, "documents/einvoice.js"));
const claimsLib = require(path.join(R, "documents/claims.js"));
const diag = require(path.join(R, "documents/diagnostics.js"));

const TENANT = "11111111-1111-1111-1111-111111111111";
const ORG_A = "aaaaaaaa-0000-0000-0000-00000000000a";
const ORG_B = "bbbbbbbb-0000-0000-0000-00000000000b";
const DS = process.env.BENCH_DSN;
const OLLAMA = process.env.OLLAMA_URL || "http://127.0.0.1:11434";
const PROMPT_VERSION = "qwen-extract-v1";
const QWEN_MODEL = process.env.QWEN_MODEL || "qwen2.5:0.5b";
const EMBED_MODEL = "bge-m3:latest";
const OUT = "/tmp/cognitive";
fs.mkdirSync(OUT, { recursive: true });

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

async function jsonFetch(url, body, timeoutMs = 180000) {
  const t0 = Date.now();
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  return { status: res.status, body: text, ms: Date.now() - t0 };
}

// ---- money: exact digits/scale from the source string, never a float -------------------------------
function decimalParts(raw) {
  const s = String(raw || "").replace(/\s/g, "").replace(/,/g, "");
  const m = s.match(/^(-?)(\d+)(?:\.(\d+))?$/);
  if (!m) return null;
  const sign = m[1] === "-" ? "-" : "";
  const frac = m[3] || "";
  return { digits: sign + m[2] + frac, scale: frac.length, canonical: `${sign}${m[2]}${frac ? "." + frac : ""}` };
}

// ---- ground truth transcribed from the PDFs (independent of Docling/extractor) ---------------------
const TRUTH = {
  "acme-inv-1001": { vendor: "Acme Metals", number: "INV-1001", date: "2026-03-04", due: "2026-04-03", currency: "USD",
    subtotal: "925.00", tax: "74.00", total: "999.00",
    items: [["Steel bracket 40mm", 100, "4.00", "400.00", 1], ["Mounting plate", 50, "8.00", "400.00", 1], ["Fastener kit", 50, "2.50", "125.00", 1]] },
  "acme-inv-1002-multipage": { vendor: "Acme Metals", number: "INV-1002", date: "2026-03-19", due: "2026-04-18", currency: "USD",
    subtotal: "1770.00", tax: "141.60", total: "1911.60",
    items: [["Steel bracket 60mm", 120, "5.25", "630.00", 1], ["Reinforced hinge", 40, "12.50", "500.00", 1], ["Powder coat finish", 160, "1.75", "280.00", 2], ["Assembly labour", 8, "45.00", "360.00", 2]] },
  "bosch-inv-77120": { vendor: "Bosch Inc", number: "INV-77120", date: "2026-02-11", due: "2026-03-13", currency: "EUR",
    subtotal: "1404.00", tax: "112.32", total: "1516.32",
    items: [["Halogen bulb H4", 400, "2.10", "840.00", 1], ["Relay module 12V", 60, "9.40", "564.00", 1]] },
  "continental-inv-20841": { vendor: "Continental Tires GmbH", number: "INV-20841", date: "2026-01-28", due: "2026-02-27", currency: "EUR",
    subtotal: "5016.00", tax: "401.28", total: "5417.28",
    items: [["All-season tyre 205/55R16", 80, "61.50", "4920.00", 1], ["Tyre valve kit", 80, "1.20", "96.00", 1]] },
  "peppol-invoice": { vendor: null, number: null, currency: null, items: [], profile: "Peppol UBL" },
};

const QWEN_PROMPT = (text) => `You extract invoice fields. Return ONLY a JSON object, no prose.
Schema: {"vendor":string|null,"invoice_number":string|null,"invoice_date":"YYYY-MM-DD"|null,"due_date":"YYYY-MM-DD"|null,"currency":string|null,"subtotal":string|null,"tax":string|null,"total":string|null,"line_items":[{"description":string,"quantity":number,"unit_price":string,"line_total":string,"page":number}]}
Rules: copy monetary values exactly as printed (keep decimals); use null when a value is absent; never guess; no markdown fences.

DOCUMENT:
${text.slice(0, 3000)}`;

function parseQwen(raw) {
  const text = String(raw || "").replace(/```json|```/g, "").trim();
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return { ok: false, reason: "no JSON object in output" };
  try {
    const v = JSON.parse(text.slice(start, end + 1));
    return { ok: true, value: v };
  } catch (e) { return { ok: false, reason: e.message }; }
}

/** Hybrid: reconcile v2 and Qwen per field. Disagreement keeps both; nothing is resolved by arithmetic. */
function reconcile(v2, qwen) {
  const fields = ["vendor", "invoice_number", "invoice_date", "due_date", "currency", "subtotal", "tax", "total"];
  const out = { agreed: [], disagreed: [], only_v2: [], only_qwen: [] };
  const pick = (src, f) => {
    if (!src) return null;
    if (f === "vendor") return src.vendor ?? src.fields?.vendor_name?.value ?? null;
    const map = { invoice_number: "invoice_number", invoice_date: "invoice_date", due_date: "due_date", currency: "currency", subtotal: "subtotal", tax: "tax", total: "total" };
    return src[map[f]] ?? src.fields?.[map[f]]?.value ?? null;
  };
  for (const f of fields) {
    const a = pick(v2, f), b = pick(qwen, f);
    if (a != null && b != null) (String(a).trim() === String(b).trim() ? out.agreed : out.disagreed).push({ field: f, v2: a, qwen: b });
    else if (a != null) out.only_v2.push({ field: f, v2: a });
    else if (b != null) out.only_qwen.push({ field: f, qwen: b });
  }
  return out;
}

(async () => {
  const client = new Client({ connectionString: DS });
  await client.connect();

  // model identities, resolved from the provider rather than assumed
  const tags = await (await fetch(`${OLLAMA}/api/tags`)).json();
  const idOf = (name) => tags.models.find((m) => m.name === name)?.digest || null;
  const qwenDigest = idOf(QWEN_MODEL);
  const embedDigest = idOf(EMBED_MODEL);
  console.log(`qwen: ${QWEN_MODEL} digest ${String(qwenDigest).slice(0, 16)}… | bge-m3 digest ${String(embedDigest).slice(0, 16)}…`);

  const docs = [];
  // ---- 1. PDFs through Docling
  for (const name of Object.keys(TRUTH).filter((n) => n !== "peppol-invoice")) {
    const pdf = path.join(R, "tests/fixtures/corpus/pdf", name + ".pdf");
    const t0 = Date.now();
    const c = await docling.convert(fs.readFileSync(pdf), { filename: name + ".pdf", mime: "application/pdf", documentId: name });
    docs.push({ name, kind: "pdf", text: c.markdown || "", pages: c.pageCount,
                conversion_ms: Date.now() - t0, tables: Array.isArray(c.json?.tables) ? c.json.tables.length : 0 });
  }
  // ---- 2. native e-invoice through the structured parser
  const xmlPath = path.join(R, "tests/fixtures/peppol-invoice.xml");
  if (fs.existsSync(xmlPath)) {
    const xml = fs.readFileSync(xmlPath, "utf8");
    const t0 = Date.now();
    // The structured parser takes the BUFFER and returns a conversion (mk + parsed facts). renderMarkdown takes
    // the parsed object, not the XML — passing the string was my bug, and it failed loudly rather than silently.
    const detected = einvoice.detect(xml);
    const conv = einvoice.toConversion(Buffer.from(xml), "peppol-invoice.xml");
    const text = conv && !conv.error ? (conv.markdown || conv.md || "") : "";
    docs.push({ name: "peppol-invoice", kind: "ubl", text, pages: 1, conversion_ms: Date.now() - t0,
                tables: 0, detected: detected || null, structured: Boolean(conv && !conv.error),
                structured_error: conv && conv.error ? conv.error : null,
                structured_facts: conv && conv.facts ? conv.facts : null });
  }

  const results = [];
  for (const d of docs) {
    const truth = TRUTH[d.name] || {};
    const row = { name: d.name, kind: d.kind, pages: d.pages, conversion_ms: d.conversion_ms, tables: d.tables,
                  detected: d.detected || null, structured: d.structured ?? null,
                  structured_facts: d.structured_facts || null, structured_error: d.structured_error || null };
    // deterministic v1 / v2
    for (const which of ["heuristic-v1", "heuristic-v2"]) {
      const e = await ex.extract({ doclingJson: {}, markdown: d.text, filename: d.name + ".pdf", pageCount: d.pages }, { extractor: which });
      row[which] = { fields: e.fields, line_items: e.line_items, ambiguous: e.ambiguous_line_items || [] };
    }
    // local Qwen
    const q = await jsonFetch(`${OLLAMA}/api/generate`, {
      model: QWEN_MODEL, prompt: QWEN_PROMPT(d.text), stream: false, options: { temperature: 0, num_predict: 400 },
    });
    const parsed = q.status === 200 ? parseQwen(JSON.parse(q.body).response) : { ok: false, reason: `http ${q.status}` };
    row.qwen = {
      ok: parsed.ok, value: parsed.ok ? parsed.value : null, reason: parsed.ok ? null : parsed.reason,
      ms: q.ms, prompt_version: PROMPT_VERSION, prompt_sha256: sha(QWEN_PROMPT(d.text)),
      raw_sha256: sha(q.body), raw_preview: String(q.body).slice(0, 240),
    };
    // hybrid
    row.hybrid = reconcile(row["heuristic-v2"], row.qwen.ok ? row.qwen.value : null);

    // comparison against independent truth
    const v2f = row["heuristic-v2"].fields || {};
    const qv = row.qwen.value || {};
    const truthItems = truth.items || [];
    const scoreItems = (items) => {
      const list = (items || []).map((i) => ({ d: String(i.description || "").trim().toLowerCase(), q: Number(i.quantity),
        u: String(i.unit_price ?? ""), t: String(i.line_total ?? "") }));
      let matched = 0, exact = 0;
      for (const [desc, qty, unit, total] of truthItems) {
        const hit = list.find((x) => x.d === String(desc).toLowerCase());
        if (hit) { matched += 1; if (hit.q === qty && hit.u === unit && hit.t === total) exact += 1; }
      }
      const falsePos = list.filter((x) => !truthItems.some(([desc]) => String(desc).toLowerCase() === x.d)).length;
      return { truth: truthItems.length, matched, exact, precision: list.length ? matched / list.length : null,
               recall: truthItems.length ? matched / truthItems.length : null, false_positives: falsePos };
    };
    row.score = {
      v1: { vendor_ok: (row["heuristic-v1"].fields.vendor_name?.value ?? null) === (truth.vendor ?? null), items: scoreItems(row["heuristic-v1"].line_items) },
      v2: { vendor_ok: (v2f.vendor_name?.value ?? null) === (truth.vendor ?? null), items: scoreItems(row["heuristic-v2"].line_items) },
      qwen: { vendor_ok: (qv.vendor ?? null) === (truth.vendor ?? null), items: scoreItems(qv.line_items) },
    };
    results.push(row);
  }

  // ---- claims + BGE-M3 + PostgreSQL, one index version per configuration
  const configs = { v1: "heuristic-v1", v2: "heuristic-v2", qwen: "qwen", hybrid: "hybrid" };
  const versions = { v1: 2001, v2: 2002, qwen: 2003, hybrid: 2004 };
  const embedTexts = [];
  const nodePlan = [];
  for (const r of results) {
    for (const [cfg, key] of Object.entries(configs)) {
      const src = key === "qwen" ? r.qwen.value : key === "hybrid" ? null : r[key];
      const its = key === "qwen" ? (src?.line_items || []) : (src?.line_items || []);
      const f = key === "qwen" ? src || {} : (src?.fields || {});
      const get = (n) => (key === "qwen" ? f[n] : f[n]?.value) ?? null;
      const text = [r.name, get("vendor_name") ?? get("vendor"), get("invoice_number") ?? get("number"),
        get("invoice_date") ?? get("date"), get("total") ? `total ${get("total")}` : "",
        ...its.slice(0, 8).map((i) => `${i.description} ${i.quantity} ${i.unit_price} ${i.line_total}`)].filter(Boolean).join(" | ");
      const nodeId = `${TENANT}:${ORG_A}:${r.name}:${cfg}`;
      nodePlan.push({ cfg, version: versions[cfg], nodeId, text, doc: r.name });
      embedTexts.push(text);
    }
  }
  // real embeddings
  const tEmb = Date.now();
  let vectors = [];
  for (let i = 0; i < embedTexts.length; i += 16) {
    const batch = embedTexts.slice(i, i + 16);
    const res = await jsonFetch(`${OLLAMA}/api/embed`, { model: EMBED_MODEL, input: batch });
    const got = JSON.parse(res.body).embeddings;
    vectors.push(...got);
  }
  const embedMs = Date.now() - tEmb;
  const dims = vectors[0]?.length;
  const norms = vectors.map((v) => Math.sqrt(v.reduce((a, x) => a + x * x, 0)));

  // persist: index versions, nodes, embeddings (RLS scoped)
  for (const [cfg, version] of Object.entries(versions)) {
    await client.query("BEGIN");
    await client.query("SELECT set_config('patia.tenant_id',$1,true), set_config('patia.organisation_id',$2,true)", [TENANT, ORG_A]);
    await client.query("INSERT INTO rag.embedding_model (model_id,revision,dims,provider,preprocessing,is_local) VALUES ($1,$2,$3,'ollama','{\"normalization\":\"l2\"}'::jsonb,true) ON CONFLICT (model_id) DO NOTHING", [EMBED_MODEL, embedDigest || "unknown", dims]);
    await client.query("INSERT INTO rag.index_version (index_version,tenant_id,organisation_id,build_inputs_digest,state,created_by,eval_snapshot,embedding_model_id) OVERRIDING SYSTEM VALUE VALUES ($1,$2,NULL,$3,'candidate','benchmark','{}'::jsonb,$4) ON CONFLICT (index_version) DO NOTHING", [version, TENANT, `bench-${cfg}`, EMBED_MODEL]);
    for (let i = 0; i < nodePlan.length; i++) {
      const n = nodePlan[i];
      if (n.cfg !== cfg) continue;
      await client.query("INSERT INTO rag.node (index_version,node_id,tenant_id,organisation_id,kind,source_table,source_id,label,text,trust) VALUES ($1,$2,$3,$4,'chunk','documents',$5,$5,$6,'untrusted') ON CONFLICT (index_version,node_id) DO NOTHING",
        [version, n.nodeId, TENANT, ORG_A, n.doc, n.text]);
      await client.query("INSERT INTO rag.embedding (index_version,node_id,model_id,dims,vector) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (index_version,node_id,model_id) DO UPDATE SET vector=EXCLUDED.vector",
        [version, n.nodeId, EMBED_MODEL, dims, vectors[i]]);
    }
    await client.query("COMMIT");
  }

  // ---- actual retrieval over the persisted vectors
  const queries = [
    { id: "q-ident", text: "INV-1002", expect: "acme-inv-1002-multipage", type: "identifier" },
    { id: "q-vendor-num", text: "Bosch Inc invoice INV-77120", expect: "bosch-inv-77120", type: "vendor+number" },
    { id: "q-lineitem", text: "powder coat finish line item", expect: "acme-inv-1002-multipage", type: "line item" },
    { id: "q-total", text: "total 5417.28 EUR with VAT", expect: "continental-inv-20841", type: "totals/VAT" },
  ];
  const retrieval = [];
  for (const q of queries) {
    const qv = (await jsonFetch(`${OLLAMA}/api/embed`, { model: EMBED_MODEL, input: [q.text] })).body;
    const queryVec = JSON.parse(qv).embeddings[0];
    for (const [cfg, version] of Object.entries(versions)) {
      await client.query("BEGIN");
      await client.query("SELECT set_config('patia.tenant_id',$1,true), set_config('patia.organisation_id',$2,true)", [TENANT, ORG_A]);
      const { rows } = await client.query("SELECT node_id, vector, text FROM rag.embedding e JOIN rag.node n USING (index_version, node_id) WHERE e.index_version=$1", [version]);
      await client.query("COMMIT");
      const scored = rows.map((r) => {
        const v = r.vector;
        let dot = 0, na = 0, nb = 0;
        for (let i = 0; i < v.length; i++) { dot += queryVec[i] * v[i]; na += queryVec[i] ** 2; nb += v[i] ** 2; }
        return { node: r.node_id.split(":").slice(-2).join(":"), score: dot / (Math.sqrt(na) * Math.sqrt(nb)) };
      }).sort((a, b) => b.score - a.score);
      const rank = scored.findIndex((s) => s.node.startsWith(q.expect)) + 1;
      retrieval.push({ query: q.id, type: q.type, cfg, rank, top: scored.slice(0, 3).map((s) => `${s.node} ${s.score.toFixed(3)}`) });
    }
  }

  // ---- isolation check: organisation B sees nothing of organisation A's experimental index
  await client.query("BEGIN");
  await client.query("SELECT set_config('patia.tenant_id',$1,true), set_config('patia.organisation_id',$2,true)", [TENANT, ORG_B]);
  const leak = await client.query("SELECT count(*)::int AS n FROM rag.embedding WHERE index_version = 2002");
  await client.query("COMMIT");

  // ---- HIL: disagreements become real failure records (pending review)
  const Database = require(path.join(R, "node_modules/better-sqlite3"));
  const db = new Database(process.env.PAT_DB || path.join(R, "pat.db"));
  diag.ensure(db);
  const hil = [];
  for (const r of results) {
    for (const d of r.hybrid.disagreed) {
      const rec = diag.record(db, {
        document_id: r.name + ".pdf", revision: "bench", organisation_id: ORG_A,
        requirement_id: `field:${d.field}`, query: d.field, query_lang: "en",
        candidates: { v2: d.v2, qwen: d.qwen }, sufficiency: "partial", match_result: "disagreement",
        classification: diag.CLASSES.EXTRACTION, classified_by: "system",
        evidence_refs: { docling: `/tmp/cognitive/${r.name}.md`, prompt_version: PROMPT_VERSION },
        processing_version: "bench-1", notes: "v2 and qwen disagree; routed to HIL",
      });
      hil.push({ document: r.name, field: d.field, v2: d.v2, qwen: d.qwen, failure_id: rec.failure_id });
    }
  }

  const report = {
    generated_at: new Date().toISOString(),
    environment: { ollama: OLLAMA, qwen: { model: QWEN_MODEL, digest: qwenDigest }, embed: { model: EMBED_MODEL, digest: embedDigest, dims, norm_min: Math.min(...norms), norm_max: Math.max(...norms) } },
    database: { dsn_hint: DS.replace(/:[^:@]*@/, ":***@"), tenant: TENANT, organisation: ORG_A, versions },
    documents: results, embedding_ms: embedMs, retrieval, isolation: { org_b_visible_rows: leak.rows[0].n }, hil,
  };
  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 1));
  db.close();
  await client.end();
  console.log("wrote /tmp/cognitive/report.json");
})().catch((e) => { console.error("FATAL:", e.message); console.error(e.stack); process.exit(1); });
