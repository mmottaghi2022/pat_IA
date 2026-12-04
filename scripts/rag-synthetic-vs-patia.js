#!/usr/bin/env node
// ============================================================================
// rag-synthetic-vs-patia.js
//
// Two questions, measured separately:
//   1. Can the local model USE retrieved organisational knowledge at all?
//      -> controlled synthetic catalogue (clearly labelled, never a Pat_IA source)
//   2. Does Pat_IA's own catalogue contain what the tasks need?
//      -> same questions, real catalogue from rag-bootstrap.discover()
//
// Configurations per question: noRAG · synthRAG · patiaRAG. Retrieval goes through
// documents/rag-context.js (real bge-m3 + PostgreSQL under the app role, RLS active).
// ============================================================================
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Client } = require("pg");
const R = path.join(__dirname, "..");
const { assemble } = require(path.join(R, "documents/rag-context.js"));
const { discover } = require(path.join(R, "scripts/rag-bootstrap.js"));
const { rankOf } = require(path.join(R, "documents/knowledge.js"));

const DSN = process.env.BENCH_DSN;
const OLLAMA = "http://127.0.0.1:11434";
const EMBED = "bge-m3:latest";
const TENANT = "11111111-1111-1111-1111-111111111111";
const ORG = "aaaaaaaa-0000-0000-0000-00000000000a";
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const V_SYNTH = 2201, V_PATIA = 2202;

const SYNTH = JSON.parse(fs.readFileSync(path.join(R, "tests/fixtures/m13/synthetic-knowledge.json"), "utf8"));
const REAL = discover().items;

const QUESTIONS = [
  { id: "Q1-approval-small", q: "Which approval rule applies to a supplier invoice of 999.00 EUR, and who approves it?",
    expectKnowledge: "authoritative_policy:approval-thresholds", expectFact: /accounting/i, inPatia: false },
  { id: "Q2-approval-mid", q: "Who must approve a supplier invoice of 5417.28 EUR?",
    expectKnowledge: "authoritative_policy:approval-thresholds", expectFact: /finance/i, inPatia: false },
  { id: "Q3-documents", q: "Which documents are required before a supplier invoice can be paid?",
    expectKnowledge: "document_procedure:purchase-three-way-match", expectFact: /goods receipt/i, inPatia: true },
  { id: "Q4-next-step", q: "The goods receipt is missing. What is the next workflow step?",
    expectKnowledge: "organisation_configuration:workflow-steps", expectFact: /request_goods_receipt|awaiting_supporting/i, inPatia: true },
  { id: "Q5-identity", q: "A supplier appears in a new invoice and is not in our records. What should happen?",
    expectKnowledge: "document_procedure:object-identity", expectFact: /(human approval|hil|approval)/i, inPatia: true },
  { id: "Q6-vat", q: "Which VAT treatment applies to an EU cross-border supply with a valid VAT number?",
    expectKnowledge: "reference_material:tax-rates-are-data", expectFact: /(zero|0\s*%|zero-rated)/i, inPatia: true },
];

async function embed(texts) {
  const res = await fetch(`${OLLAMA}/api/embed`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: EMBED, input: texts }) });
  if (!res.ok) throw new Error(`embed failed ${res.status}`);
  return (await res.json()).embeddings;
}

async function index(client, version, items, label) {
  await client.query("BEGIN");
  await client.query("SELECT set_config('patia.tenant_id',$1,true), set_config('patia.organisation_id',$2,true)", [TENANT, ORG]);
  await client.query("INSERT INTO rag.embedding_model (model_id,revision,dims,provider,preprocessing,is_local) VALUES ($1,$2,1024,'ollama','{\"normalization\":\"l2\"}'::jsonb,true) ON CONFLICT (model_id) DO NOTHING", [EMBED, "phase3a"]);
  await client.query("INSERT INTO rag.index_version (index_version,tenant_id,organisation_id,build_inputs_digest,state,created_by,eval_snapshot,embedding_model_id) OVERRIDING SYSTEM VALUE VALUES ($1,$2,NULL,$3,'candidate','experiment','{}'::jsonb,$4) ON CONFLICT DO NOTHING", [version, TENANT, label, EMBED]);
  const vecs = await embed(items.map((i) => i.text));
  for (let i = 0; i < items.length; i++) {
    const node = `${TENANT}:${ORG}:kb:${items[i].knowledge_id}`;
    const meta = { knowledge_type: items[i].type, authority_rank: rankOf(items[i].type), source_path: items[i].source_path || (label === "synthetic" ? "SYNTHETIC CONTROL (generated)" : "?"), source_hash: items[i].source_hash || sha(items[i].text), validation_status: label === "synthetic" ? "synthetic_control" : (items[i].validation_status || "documented") };
    await client.query("INSERT INTO rag.node (index_version,node_id,tenant_id,organisation_id,kind,source_table,source_id,label,text,trust,meta) VALUES ($1,$2,$3,$4,'knowledge','knowledge',$5,$6,$7,'internal',$8::jsonb) ON CONFLICT (index_version,node_id) DO NOTHING", [version, node, TENANT, ORG, items[i].knowledge_id, items[i].knowledge_id, items[i].text, JSON.stringify(meta)]);
    await client.query("INSERT INTO rag.embedding (index_version,node_id,model_id,dims,vector) VALUES ($1,$2,$3,1024,$4) ON CONFLICT (index_version,node_id,model_id) DO UPDATE SET vector=EXCLUDED.vector", [version, node, EMBED, vecs[i]]);
  }
  await client.query("COMMIT");
}

async function ask(model, system, prompt) {
  const t0 = Date.now();
  const res = await fetch(`${OLLAMA}/api/generate`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, system, prompt, stream: false, format: "json", options: { temperature: 0, num_predict: 220 } }) });
  const body = await res.json();
  let parsed = null; try { parsed = JSON.parse(body.response); } catch {}
  return { parsed, text: body.response || "", ms: Date.now() - t0, error: body.error || null };
}

const SYSTEM = (ctx) => ctx && ctx.items.length
  ? ctx.system
  : "You are Pat_IA's assistant. Answer with JSON: {\"answer\":string,\"evidence\":[string],\"confidence\":\"low|medium|high\"}. If the answer requires a policy you were not given, say so in the answer and use evidence [].";
const PROMPT = (q) => `QUESTION: ${q}\n\nAnswer using the organisational rules you were given. If no rule covers it, say that the policy is absent instead of guessing.\nReturn ONLY JSON: {"answer":string,"evidence":[string],"confidence":"low|medium|high"}`;

(async () => {
  const client = new Client({ connectionString: DSN });
  await client.connect();
  await index(client, V_SYNTH, SYNTH.items.map((i) => ({ ...i })), "synthetic");
  await index(client, V_PATIA, REAL, "patia");

  const models = (process.env.MODELS || "qwen2.5:1.5b").split(",");
  const rows = [];
  for (const model of models) {
    for (const q of QUESTIONS) {
      for (const [cfg, version] of [["noRAG", null], ["synthRAG", V_SYNTH], ["patiaRAG", V_PATIA]]) {
        let ctx = null, err = null;
        if (version) { try { ctx = await assemble({ client, indexVersion: version, documentId: `q:${q.id}`, documentText: q.q, docType: "task" }); } catch (e) { err = e.message; } }
        const system = SYSTEM(ctx);
        const prompt = ctx && ctx.items.length ? `${ctx.user}\n\n${PROMPT(q.q)}` : PROMPT(q.q);
        const out = await ask(model, system, prompt);
        const answer = out.parsed ? String(out.parsed.answer || "") : out.text;
        const expectedItemInCtx = ctx ? ctx.items.some((i) => i.node_id.endsWith(`:kb:${q.expectKnowledge}`)) : false;
        rows.push({ model, question: q.id, config: cfg, json_ok: Boolean(out.parsed), answer: answer.slice(0, 160),
          correct: q.expectFact.test(answer), expected_in_context: expectedItemInCtx,
          ctx_items: ctx ? ctx.items.length : 0, ctx_types: ctx ? [...new Set(ctx.items.map((i) => i.type))] : [], ms: out.ms, error: out.error || err });
      }
    }
  }
  fs.mkdirSync("/tmp/m13", { recursive: true });
  fs.writeFileSync("/tmp/m13/synth-vs-patia.json", JSON.stringify({ generated_at: new Date().toISOString(), versions: { synthetic: V_SYNTH, patia: V_PATIA }, rows }, null, 1));

  for (const model of models) {
    console.log(`\n=== ${model} ===`);
    console.log("question          cfg        json  correct  expectedItemInCtx  ctxItems  ms");
    for (const q of QUESTIONS) {
      for (const cfg of ["noRAG", "synthRAG", "patiaRAG"]) {
        const r = rows.find((x) => x.model === model && x.question === q.id && x.config === cfg);
        console.log(`${q.id.padEnd(17)} ${cfg.padEnd(10)} ${String(r.json_ok).padEnd(5)} ${String(r.correct).padEnd(8)} ${String(r.expected_in_context).padEnd(18)} ${String(r.ctx_items).padEnd(9)} ${r.ms}`);
      }
    }
    const sum = (cfg) => { const rs = rows.filter((r) => r.model === model && r.config === cfg); return `${rs.filter((r) => r.correct).length}/${rs.length}`; };
    console.log(`  correct: noRAG ${sum("noRAG")} · synthRAG ${sum("synthRAG")} · patiaRAG ${sum("patiaRAG")}`);
  }
  await client.end();
})().catch((e) => { console.error("EXPERIMENT FAILED:", e.message); console.error(e.stack); process.exit(1); });
