#!/usr/bin/env node
// ============================================================================
// m13-rag-qwen.js — M13.3: A–E comparison of the local Qwen extractor with and without RAG context.
//
//   A  no RAG (the M12 prompt, reproduced)
//   B  + document procedures
//   C  + authoritative policy and organisation configuration
//   D  + supplier profiles / validated examples   (UNAVAILABLE in this corpus: leakage)
//   E  + everything, relevance-filtered under the budget
//
// Ground truth is transcribed from the PDFs, never from the pipeline, and is never placed in a prompt.
// ============================================================================
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Client } = require("pg");
const docling = require(path.join(__dirname, "..", "documents/docling.js"));
const ex = require(path.join(__dirname, "..", "documents/extract.js"));
const { assemble } = require(path.join(__dirname, "..", "documents/rag-context.js"));
const { TYPES } = require(path.join(__dirname, "..", "documents/knowledge.js"));

const R = path.join(__dirname, "..");
const OLLAMA = process.env.OLLAMA_URL || "http://127.0.0.1:11434";
const QWEN = process.env.QWEN_MODEL || "qwen2.5:0.5b";
const DSN = process.env.BENCH_DSN;
const VERSION = Number(process.env.KB_VERSION || 2101);
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
fs.mkdirSync("/tmp/m13", { recursive: true });

const TRUTH = {
  "acme-inv-1001": { vendor: "Acme Metals", number: "INV-1001", date: "2026-03-04", due: "2026-04-03", currency: "USD", total: "999.00",
    items: [["Steel bracket 40mm", 100, "4.00", "400.00"], ["Mounting plate", 50, "8.00", "400.00"], ["Fastener kit", 50, "2.50", "125.00"]] },
  "acme-inv-1002-multipage": { vendor: "Acme Metals", number: "INV-1002", date: "2026-03-19", due: "2026-04-18", currency: "USD", total: "1911.60",
    items: [["Steel bracket 60mm", 120, "5.25", "630.00"], ["Reinforced hinge", 40, "12.50", "500.00"], ["Powder coat finish", 160, "1.75", "280.00"], ["Assembly labour", 8, "45.00", "360.00"]] },
  "bosch-inv-77120": { vendor: "Bosch Inc", number: "INV-77120", date: "2026-02-11", due: "2026-03-13", currency: "EUR", total: "1516.32",
    items: [["Halogen bulb H4", 400, "2.10", "840.00"], ["Relay module 12V", 60, "9.40", "564.00"]] },
  "continental-inv-20841": { vendor: "Continental Tires GmbH", number: "INV-20841", date: "2026-01-28", due: "2026-02-27", currency: "EUR", total: "5417.28",
    items: [["All-season tyre 205/55R16", 80, "61.50", "4920.00"], ["Tyre valve kit", 80, "1.20", "96.00"]] },
};

const CONFIGS = {
  A: { label: "no RAG", types: [] },
  B: { label: "procedures", types: [TYPES.DOCUMENT_PROCEDURE] },
  C: { label: "policy+config", types: [TYPES.AUTHORITATIVE_POLICY, TYPES.ORGANISATION_CONFIGURATION] },
  D: { label: "profiles+examples", types: [TYPES.SUPPLIER_PROFILE, TYPES.VALIDATED_EXAMPLE] },
  E: { label: "all filtered", types: null },
};

const BASE_SYSTEM = "You extract invoice fields. Return ONLY a JSON object, no prose.";
const BASE_TASK = (text) => `Schema: {"vendor":string|null,"invoice_number":string|null,"invoice_date":"YYYY-MM-DD"|null,"due_date":"YYYY-MM-DD"|null,"currency":string|null,"subtotal":string|null,"tax":string|null,"total":string|null,"line_items":[{"description":string,"quantity":number,"unit_price":string,"line_total":string,"page":number}]}
Rules: copy monetary values exactly as printed (keep decimals); use null when a value is absent; never guess; no markdown fences.

DOCUMENT:
${text.slice(0, 3000)}`;

function parse(raw) {
  const t = String(raw || "").replace(/```json|```/g, "").trim();
  const s = t.indexOf("{"), e = t.lastIndexOf("}");
  if (s < 0 || e <= s) return { ok: false, reason: "no JSON object" };
  try { return { ok: true, value: JSON.parse(t.slice(s, e + 1)) }; } catch (err) { return { ok: false, reason: err.message }; }
}

function score(truth, v) {
  const f = v || {};
  const items = Array.isArray(f.line_items) ? f.line_items : [];
  const norm = items.map((i) => ({ d: String(i.description || "").trim().toLowerCase(), q: Number(i.quantity), u: String(i.unit_price ?? ""), t: String(i.line_total ?? "") }));
  let matched = 0, exact = 0;
  for (const [d, q, u, t] of truth.items) {
    const hit = norm.find((x) => x.d === String(d).toLowerCase());
    if (hit) { matched += 1; if (hit.q === q && hit.u === u && hit.t === t) exact += 1; }
  }
  const fp = norm.filter((x) => !truth.items.some(([d]) => String(d).toLowerCase() === x.d)).length;
  return {
    vendor_ok: (f.vendor ?? null) === truth.vendor,
    number_ok: (f.invoice_number ?? null) === truth.number,
    date_ok: (f.invoice_date ?? null) === truth.date,
    due_ok: (f.due_date ?? null) === truth.due,
    currency_ok: (f.currency ?? null) === truth.currency,
    total_text_preserved: String(f.total ?? "") === truth.total,
    item_recall: truth.items.length ? matched / truth.items.length : null,
    item_precision: norm.length ? matched / norm.length : null,
    items_exact: `${exact}/${truth.items.length}`,
    false_items: fp,
    missing_fields: ["vendor", "invoice_number", "invoice_date", "due_date", "currency", "total"].filter((k) => (f[k] ?? null) === null),
  };
}

(async () => {
  const docs = {};
  for (const name of Object.keys(TRUTH)) {
    const t0 = Date.now();
    const c = await docling.convert(fs.readFileSync(path.join(R, "tests/fixtures/corpus/pdf", name + ".pdf")), { filename: name + ".pdf", mime: "application/pdf", documentId: name });
    // page markers so the model can cite pages
    const blocks = c.json?.texts || [];
    const byPage = new Map();
    for (const b of blocks) { const p = b.prov?.[0]?.page_no ?? 1; if (!byPage.has(p)) byPage.set(p, []); byPage.get(p).push(b.text || ""); }
    const text = byPage.size ? [...byPage.entries()].sort((a, b) => a[0] - b[0]).map(([p, ts]) => `[page ${p}]\n${ts.join("\n")}`).join("\n\n") : c.markdown;
    docs[name] = { text, ms: Date.now() - t0, pages: c.pageCount };
  }

  const client = new Client({ connectionString: DSN });
  await client.connect();
  const v2 = {};
  for (const name of Object.keys(TRUTH)) {
    const e = await ex.extract({ doclingJson: {}, markdown: docs[name].text, filename: name + ".pdf", pageCount: docs[name].pages }, { extractor: "heuristic-v2" });
    v2[name] = { vendor_ok: (e.fields.vendor_name?.value ?? null) === TRUTH[name].vendor,
      items: (e.line_items || []).length, truth_items: TRUTH[name].items.length,
      recall: TRUTH[name].items.length ? (e.line_items || []).filter((i) => TRUTH[name].items.some(([d]) => d.toLowerCase() === String(i.description).toLowerCase())).length / TRUTH[name].items.length : null };
  }

  const results = [];
  const prompts = {};
  for (const [name, d] of Object.entries(docs)) {
    for (const [cfg, conf] of Object.entries(CONFIGS)) {
      let ctx = null, ctxError = null;
      try {
        ctx = await assemble({ client, indexVersion: VERSION, documentId: name, documentText: d.text, docType: "invoice", types: conf.types });
        // hard leakage check: nothing from this document may be in its own context
        const leak = ctx.items.filter((i) => String(i.node_id).includes(name));
        if (leak.length) throw new Error(`LEAKAGE: ${leak.length} context items reference ${name}`);
      } catch (err) { ctxError = err.message; }
      const system = ctx && ctx.items.length ? ctx.system : BASE_SYSTEM;
      const prompt = ctx && ctx.items.length
        ? `${ctx.user}\n\n${BASE_TASK("")}`.replace(/\n\nDOCUMENT:\n$/, "")
        : BASE_TASK(d.text);
      const t0 = Date.now();
      const res = await fetch(`${OLLAMA}/api/generate`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: QWEN, system, prompt, stream: false, options: { temperature: 0, num_predict: 400 } }) });
      const body = await res.json();
      const ms = Date.now() - t0;
      const parsed = parse(body.response);
      const s = parsed.ok ? score(TRUTH[name], parsed.value) : null;
      if (!prompts[name]) prompts[name] = {};
      prompts[name][cfg] = { system_sha256: sha(system), prompt_sha256: sha(prompt), system, prompt };
      results.push({
        document: name, config: cfg, label: conf.label,
        context: ctx ? { items: ctx.items.length, types: [...new Set(ctx.items.map((i) => i.type))], top: ctx.items.slice(0, 3),
          scores: ctx.items.map((i) => Number(i.score.toFixed(3))), missing: ctx.missing_categories, truncated: ctx.budget.truncated,
          system_sha256: ctx.system_sha256, payload_sha256: ctx.payload_sha256 } : { error: ctxError },
        qwen: { json_ok: parsed.ok, reason: parsed.ok ? null : parsed.reason, ms, raw_sha256: sha(body.response) },
        score: s,
      });
    }
  }
  await client.end();

  // aggregate
  const agg = {};
  for (const cfg of Object.keys(CONFIGS)) {
    const rows = results.filter((r) => r.config === cfg && r.score);
    const n = rows.length;
    const rate = (k) => (n ? rows.filter((r) => r.score[k]).length / n : null);
    const mean = (k) => { const v = rows.map((r) => r.score[k]).filter((x) => x !== null && x !== undefined); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
    agg[cfg] = {
      label: CONFIGS[cfg].label, n, json_valid: results.filter((r) => r.config === cfg && r.qwen.json_ok).length + "/" + results.filter((r) => r.config === cfg).length,
      vendor: rate("vendor_ok"), number: rate("number_ok"), date: rate("date_ok"), due: rate("due_ok"), currency: rate("currency_ok"),
      total_preserved: rate("total_text_preserved"), item_recall: mean("item_recall"), item_precision: mean("item_precision"),
      false_items: rows.reduce((a, r) => a + r.score.false_items, 0), ctx_items: rows.length ? Math.round(rows.reduce((a, r) => a + (r.context.items || 0), 0) / rows.length) : 0,
      latency_ms: Math.round(results.filter((r) => r.config === cfg).reduce((a, r) => a + r.qwen.ms, 0) / results.filter((r) => r.config === cfg).length),
    };
  }

  const out = { generated_at: new Date().toISOString(), index_version: VERSION, model: QWEN,
    documents: Object.fromEntries(Object.entries(docs).map(([k, v]) => [k, { pages: v.pages, docling_ms: v.ms }])),
    deterministic_v2: v2, results, aggregate: agg, prompts };
  fs.writeFileSync("/tmp/m13/ae.json", JSON.stringify(out, null, 1));

  console.log("\n=== Deterministic v2 baseline ===");
  for (const [k, v] of Object.entries(v2)) console.log(`  ${k.padEnd(26)} vendor_ok=${v.vendor_ok} items=${v.items}/${v.truth_items} recall=${v.recall}`);
  console.log("\n=== A–E (local qwen2.5:0.5b, temperature 0) ===");
  console.log("cfg  label               n  json  vendor  number  date   due    ccy    total  itemR  itemP  false  ctx  ms");
  for (const [cfg, a] of Object.entries(agg)) {
    const f = (x) => (x === null || x === undefined ? "  n/a" : x.toFixed(3).padStart(5));
    console.log(`${cfg}    ${a.label.padEnd(18)} ${String(a.n).padStart(1)}  ${String(a.json_valid).padEnd(5)} ${f(a.vendor)}  ${f(a.number)} ${f(a.date)} ${f(a.due)} ${f(a.currency)} ${f(a.total_preserved)} ${f(a.item_recall)} ${f(a.item_precision)} ${String(a.false_items).padStart(4)} ${String(a.ctx_items).padStart(3)} ${String(a.latency_ms).padStart(5)}`);
  }
  console.log("\nwrote /tmp/m13/ae.json (includes every assembled prompt and its hash)");
})().catch((e) => { console.error("M13 RUN FAILED:", e.message); console.error(e.stack); process.exit(1); });
