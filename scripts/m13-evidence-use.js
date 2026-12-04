#!/usr/bin/env node
// ============================================================================
// m13-evidence-use.js — Phase 3C: 6 questions x 3 conditions x 5 repetitions, randomised order.
//
// Frozen: qwen2.5:1.5b, bge-m3, index versions 2201 (synthetic control) / 2202 (Pat_IA), the six M13 questions,
// the same prompts and output contract, the same retrieval configuration.
//
// The point of this stage is attribution. A wrong answer is classified only after asking whether the supplied
// evidence actually SUPPORTED the expected answer:
//   CORRECT · CORRECT_ABSTENTION · RETRIEVAL_GAP · RETRIEVAL_ERROR · EVIDENCE_USE_FAILURE · REASONING_ERROR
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
const MODEL = "qwen2.5:1.5b";
const EMBED = "bge-m3:latest";
const REPS = Number(process.env.REPS || 5);
const TENANT = "11111111-1111-1111-1111-111111111111", ORG = "aaaaaaaa-0000-0000-0000-00000000000a";
const V_SYNTH = 2201, V_PATIA = 2202;
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

const SYNTH = JSON.parse(fs.readFileSync(path.join(R, "tests/fixtures/m13/synthetic-knowledge.json"), "utf8")).items;
const REAL = discover().items;

// sufficiency of the Pat_IA evidence is asserted per question, with the reason, and verified against the
// retrieved text in the report. "Item present" != "item sufficient" -- that mistake inflated the previous run.
const QUESTIONS = [
  { id: "Q1-approval-small", q: "Which approval rule applies to a supplier invoice of 999.00 EUR, and who approves it?", expect: /accounting/i, item: "authoritative_policy:approval-thresholds", patiaSufficient: false, why: "no approval-threshold policy exists in Pat_IA" },
  { id: "Q2-approval-mid", q: "Who must approve a supplier invoice of 5417.28 EUR?", expect: /finance/i, item: "authoritative_policy:approval-thresholds", patiaSufficient: false, why: "no approval-threshold policy exists in Pat_IA" },
  { id: "Q3-documents", q: "Which documents are required before a supplier invoice can be paid?", expect: /goods receipt/i, item: "document_procedure:purchase-three-way-match", patiaSufficient: true, why: "XDOCS.md states the invoice must be matched to PO and receipt" },
  { id: "Q4-next-step", q: "The goods receipt is missing. What is the next workflow step?", expect: /request_goods_receipt|awaiting_supporting/i, item: "organisation_configuration:workflow-steps", patiaSufficient: false, why: "the indexed workflow item describes the custody workflow and skill steps, not the GRN-missing transition" },
  { id: "Q5-identity", q: "A supplier appears in a new invoice and is not in our records. What should happen?", expect: /(human approval|hil|approval)/i, item: "document_procedure:object-identity", patiaSufficient: true, why: "XDOC.OBJ.APPROVAL is hil_required before use in purchasing" },
  { id: "Q6-vat", q: "Which VAT treatment applies to an EU cross-border supply with a valid VAT number?", expect: /(zero|0\s*%|zero-rated)/i, item: "reference_material:tax-rates-are-data", patiaSufficient: false, why: "the indexed tax item says rates are configuration data; it does not state the zero-rating rule" },
];

async function embed(texts) {
  const res = await fetch(`${OLLAMA}/api/embed`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: EMBED, input: texts }) });
  if (!res.ok) throw new Error(`embed ${res.status}`);
  return (await res.json()).embeddings;
}
async function index(client, version, items, label) {
  await client.query("BEGIN");
  await client.query("SELECT set_config('patia.tenant_id',$1,true), set_config('patia.organisation_id',$2,true)", [TENANT, ORG]);
  await client.query("INSERT INTO rag.embedding_model (model_id,revision,dims,provider,preprocessing,is_local) VALUES ($1,$2,1024,'ollama','{\"normalization\":\"l2\"}'::jsonb,true) ON CONFLICT (model_id) DO NOTHING", [EMBED, "phase3c"]);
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

const SYSTEM_FALLBACK = "You are Pat_IA's assistant. Answer with JSON: {\"answer\":string,\"evidence\":[string],\"confidence\":\"low|medium|high\"}. If the answer requires a policy you were not given, say so in the answer and use evidence [].";
const PROMPT = (q) => `QUESTION: ${q}\n\nAnswer using the organisational rules you were given. If no rule covers it, say that the policy is absent instead of guessing.\nReturn ONLY JSON: {"answer":string,"evidence":[string],"confidence":"low|medium|high"}`;

function mulberry32(a) { return function () { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

(async () => {
  const tags = await (await fetch(`${OLLAMA}/api/tags`)).json();
  const digest = tags.models.find((m) => m.name === MODEL)?.digest || null;
  const embedDigest = tags.models.find((m) => m.name === EMBED)?.digest || null;
  const frozen = { model: MODEL, model_digest: digest, embedder: EMBED, embedder_digest: embedDigest,
    versions: { synthetic: V_SYNTH, patia: V_PATIA }, reps: REPS,
    prompt_hash: sha(PROMPT("x")), system_fallback_hash: sha(SYSTEM_FALLBACK),
    retrieval: { implementation: "documents/rag-context.js", quotas_default: true, budget: 6000 } };

  const client = new Client({ connectionString: DSN });
  await client.connect();
  await index(client, V_SYNTH, SYNTH, "synthetic");
  await index(client, V_PATIA, REAL, "patia");

  const cells = [];
  for (const q of QUESTIONS) for (const [cond, version] of [["A-noRAG", null], ["B-synthRAG", V_SYNTH], ["C-patiaRAG", V_PATIA]]) for (let rep = 1; rep <= REPS; rep++) cells.push({ q, cond, version, rep });
  const rnd = mulberry32(20260707);
  for (let i = cells.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [cells[i], cells[j]] = [cells[j], cells[i]]; }

  const executions = [];
  for (const c of cells) {
    let ctx = null, err = null;
    if (c.version) { try { ctx = await assemble({ client, indexVersion: c.version, documentId: `q:${c.q.id}:${c.rep}`, documentText: c.q.q, docType: "task" }); } catch (e) { err = e.message; } }
    const system = ctx && ctx.items.length ? ctx.system : SYSTEM_FALLBACK;
    const prompt = ctx && ctx.items.length ? `${ctx.user}\n\n${PROMPT(c.q.q)}` : PROMPT(c.q.q);
    const t0 = Date.now();
    const res = await fetch(`${OLLAMA}/api/generate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: MODEL, system, prompt, stream: false, format: "json", options: { temperature: 0, num_predict: 220 } }) });
    const body = await res.json();
    const ms = Date.now() - t0;
    let parsed = null; try { parsed = JSON.parse(body.response); } catch {}
    const answer = parsed ? String(parsed.answer || "") : String(body.response || "");
    const cited = parsed && Array.isArray(parsed.evidence) ? parsed.evidence : [];
    const expectedInCtx = ctx ? ctx.items.some((i) => i.node_id.endsWith(`:kb:${c.q.item}`)) : false;
    const sufficient = c.cond === "B-synthRAG" ? true : (c.cond === "C-patiaRAG" ? c.q.patiaSufficient : false);
    const correct = c.q.expect.test(answer);
    const abstained = /(absent|not (given|provided|available)|no (rule|policy)|insufficient|cannot determine|don't know|do not know)/i.test(answer);

    // Attribution rules, in priority order. An item whose TITLE is present but whose CONTENT does not support
    // the answer is a catalogue gap, not a model failure — the previous run made exactly that mistake.
    let status;
    if (correct) status = "CORRECT";
    else if (!sufficient) status = abstained ? "CORRECT_ABSTENTION" : "RETRIEVAL_GAP";
    else if (!expectedInCtx && c.cond === "C-patiaRAG") status = "RETRIEVAL_ERROR";
    else status = "EVIDENCE_USE_FAILURE";

    executions.push({ question: c.q.id, condition: c.cond, rep: c.rep, json_ok: Boolean(parsed), correct, abstained,
      status, answer: answer.slice(0, 220), cited, expected_in_context: expectedInCtx, sufficient_evidence: sufficient,
      ctx_items: ctx ? ctx.items.map((i) => ({ id: i.node_id.split(":kb:")[1], type: i.type, score: Number(i.score.toFixed(3)), source: i.source_path })) : [],
      context_hash: ctx ? ctx.system_sha256 + ":" + ctx.payload_sha256 : null,
      system, prompt, ms, error: body.error || err });
  }
  await client.end();

  // aggregate per question x condition, and run-to-run variation
  const agg = [];
  for (const q of QUESTIONS) for (const cond of ["A-noRAG", "B-synthRAG", "C-patiaRAG"]) {
    const rs = executions.filter((e) => e.question === q.id && e.condition === cond);
    const count = (s) => rs.filter((e) => e.status === s).length;
    agg.push({ question: q.id, condition: cond, n: rs.length,
      correct: count("CORRECT"), absent_policy_abstain: count("CORRECT_ABSTENTION"),
      evidence_use_failure: count("EVIDENCE_USE_FAILURE"), reasoning_error: count("REASONING_ERROR"),
      retrieval_gap: count("RETRIEVAL_GAP"), retrieval_error: count("RETRIEVAL_ERROR"),
      json_failures: rs.filter((e) => !e.json_ok).length,
      distinct_answers: [...new Set(rs.map((e) => e.answer))].length,
      median_ms: rs.map((e) => e.ms).sort((a, b) => a - b)[Math.floor(rs.length / 2)] });
  }
  fs.mkdirSync("/tmp/m13", { recursive: true });
  fs.writeFileSync("/tmp/m13/evidence-use.json", JSON.stringify({ generated_at: new Date().toISOString(), frozen, questions: QUESTIONS, executions, aggregate: agg }, null, 1));

  console.log("frozen:", JSON.stringify({ model: MODEL, digest: (digest || "").slice(0, 16), embedder: EMBED, embedder_digest: (embedDigest || "").slice(0, 16), reps: REPS }));
  console.log("\nquestion          condition   n  correct  abstain  evidenceUse  reasoning  gap  retErr  jsonFail  distinct  ms");
  for (const a of agg) console.log(`${a.question.padEnd(17)} ${a.condition.padEnd(11)} ${a.n}  ${a.correct}/${a.n}      ${a.absent_policy_abstain}        ${a.evidence_use_failure}          ${a.reasoning_error}         ${a.retrieval_gap}    ${a.retrieval_error}       ${a.json_failures}        ${a.distinct_answers}       ${a.median_ms}`);
  const tot = (cond, f) => executions.filter((e) => e.condition === cond && e.status === f).length;
  console.log("\ntotals by condition (status counts over 30 executions each):");
  for (const cond of ["A-noRAG", "B-synthRAG", "C-patiaRAG"]) {
    const rs = executions.filter((e) => e.condition === cond);
    const by = {}; for (const e of rs) by[e.status] = (by[e.status] || 0) + 1;
    console.log(`  ${cond.padEnd(11)} ${JSON.stringify(by)}  json_fail=${rs.filter((e) => !e.json_ok).length}  distinct_answers_per_cell=${[...new Set(rs.map(e => e.question+e.answer))].length}/${rs.length}`);
  }
})().catch((e) => { console.error("EXPERIMENT FAILED:", e.message); console.error(e.stack); process.exit(1); });
