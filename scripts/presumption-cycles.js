#!/usr/bin/env node
// ============================================================================
// presumption-cycles.js — seed a presumption business world and drive the
// purchase → produce → sell → deliver cycle N times, through the AUTHORISED kernel tools (/api/mcp).
//
// Every write goes through the kernel gate: PPR authority, scope, audit. Nothing is inserted with SQL.
// Idempotent where the tools allow it: seeding checks for existing rows first, and each cycle carries its own
// reference (PO-<n> / SO-<n>) so a re-run does not silently double-count.
//
//   node scripts/presumption-cycles.js --cycles 20 --base http://127.0.0.1:4000 --name admin --pin <pin>
// ============================================================================
const path = require("node:path");
const R = path.join(__dirname, "..");
const Database = require(path.join(R, "node_modules/better-sqlite3"));

const arg = (n, d = null) => { const i = process.argv.indexOf(`--${n}`); return i === -1 ? d : process.argv[i + 1]; };
const BASE = arg("base", "http://127.0.0.1:4000");
const CYCLES = Number(arg("cycles", "20"));
const NAME = arg("name", "admin");
const PIN = arg("pin", "246813");
const pat = new Database(path.join(R, "pat.db"));

let TOKEN = null;
async function login() {
  const r = await fetch(`${BASE}/api/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: NAME, pin: PIN }) });
  const d = await r.json();
  if (!d.token) throw new Error(`login failed: ${JSON.stringify(d).slice(0, 200)}`);
  TOKEN = d.token;
}
async function callTool(name, args) {
  const r = await fetch(`${BASE}/api/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ method: "call_tool", params: { name, arguments: args } }) });
  const d = await r.json();
  return d.result || d;
}
const ok = (res) => Boolean(res && (res.success === true || (res.result && res.result.success !== false)));

(async () => {
  await login();
  const supplier = "Presumption Steel Co";
  const customer = "Presumption Assemblies Ltd";
  const raw = { name: "Cold Rolled Steel Coil", type: "material", sku: "PRE-STL-2MM" };
  const finished = { name: "Assembled Bracket Kit", type: "product", sku: "PRE-BRK-ASM" };
  const seedLog = [];

  // ---- seed master data (idempotent: check first) -------------------------------------------------
  const findObject = (sku) => pat.prepare("SELECT object_id FROM objects WHERE upper(coalesce(sku,'')) = ? LIMIT 1").get(sku.toUpperCase());
  const findParty = (name) => pat.prepare("SELECT 1 FROM pending_parties WHERE lower(name) = lower(?) LIMIT 1").get(name);

  for (const [type, name] of [["vendor", supplier], ["customer", customer]]) {
    if (!findParty(name)) seedLog.push({ step: `create_party:${name}`, result: await callTool("create_party", { name, party_type: type, payment_terms_days: 30 }) });
    else seedLog.push({ step: `create_party:${name}`, result: "exists" });
  }
  for (const o of [raw, finished]) {
    if (!findObject(o.sku)) {
      const res = await callTool("create_object", { name: o.name, object_type: o.type, sku: o.sku, created_by: "presumption" });
      const deduped = Boolean(res && (res.deduped || res.result?.deduped));
      if (deduped) throw new Error(`create_object deduped "${o.name}" onto an existing object instead of creating it: ${JSON.stringify(res).slice(0, 200)}`);
      seedLog.push({ step: `create_object:${o.sku}`, result: res });
    }
    else seedLog.push({ step: `create_object:${o.sku}`, result: "exists" });
  }
  const rawId = findObject(raw.sku)?.object_id, finId = findObject(finished.sku)?.object_id;
  if (rawId && finId) {
    const rel = pat.prepare("SELECT 1 FROM object_relations WHERE parent_object_id = ? AND child_object_id = ? LIMIT 1").get(finId, rawId);
    if (!rel) seedLog.push({ step: "create_relation:BOM", result: await callTool("create_relation", { parent_object_id: finId, child_object_id: rawId, relation_type: "contains", quantity_per_unit: 2 }) });
    else seedLog.push({ step: "create_relation:BOM", result: "exists" });
    for (const [id, attrs] of [[rawId, [["uom", "EA"], ["standard_cost", "4.00"], ["warehouse", "WH-1"]]], [finId, [["uom", "EA"], ["standard_cost", "12.50"], ["warehouse", "WH-1"]]]]) {
      for (const [attribute, value] of attrs) {
        const has = pat.prepare("SELECT 1 FROM object_specs WHERE object_id = ? AND attribute = ?").get(id, attribute);
        if (!has) seedLog.push({ step: `add_spec:${attribute}`, result: await callTool("add_spec", { object_id: id, attribute, value }) });
      }
    }
  }
  const skill = pat.prepare("SELECT skill_id FROM skills ORDER BY name LIMIT 1").get();

  // ---- the cycle ----------------------------------------------------------------------------------
  const results = [];
  for (let i = 1; i <= CYCLES; i++) {
    const ref = `PO-${String(i).padStart(4, "0")}`;
    const sref = `SO-${String(i).padStart(4, "0")}`;
    const qty = 10 + (i % 5) * 5;
    const buyPrice = (4 + (i % 3) * 0.5).toFixed(2);
    const sellPrice = (12 + (i % 4) * 1.25).toFixed(2);
    const steps = [];
    const already = pat.prepare("SELECT 1 FROM ledger_proposals WHERE summary LIKE ? LIMIT 1").get(`%${ref}%`);
    if (already) { results.push({ cycle: i, skipped: "already posted" }); continue; }

    // unit_price is typed number by the schema; a string is rejected with "must be a number".
    steps.push(["record_pi", await callTool("record_pi", { party_name: supplier, item_name: raw.name, quantity: qty, unit_price: Number(buyPrice), source_ref: `${ref}-PI` })]);
    steps.push(["record_invoice:purchase", await callTool("record_invoice", { direction: "payable", party_name: supplier, total_amount: (qty * Number(buyPrice)).toFixed(2), source_ref: ref })]);
    // The tool takes a REPORT TEXT and parses it — structured fields are ignored, which is why every earlier
    // call failed with "incomplete". The format is the one the parser documents (see tests/m7-cost.test.js).
    const wc = pat.prepare("SELECT code FROM work_centers ORDER BY code LIMIT 1").get();
    const reportText = [
      `Workstation: ${wc ? wc.code : "LASER-01"}`,
      `Date: ${new Date().toISOString().slice(0, 10)}`,
      `Work order: ${ref}`,
      `Item: ${raw.sku}`,
      `Produced: ${qty}`,
      "Scrapped: 0",
      `Machine minutes: ${qty * 2}`,
      `Labour minutes: ${qty}`,
      "Operator: presumption",
      `Notes: cycle ${i}`,
    ].join("\n");
    steps.push(["record_production_report", await callTool("record_production_report", { text: reportText, item_id: finId, lot_size: qty })]);
    steps.push(["record_invoice:sales", await callTool("record_invoice", { direction: "receivable", party_name: customer, total_amount: (qty * Number(sellPrice)).toFixed(2), source_ref: sref })]);
    steps.push(["record_payment:outgoing", await callTool("record_payment", { direction: "outgoing", party_name: supplier, amount: (qty * Number(buyPrice)).toFixed(2), method: "wire" })]);
    steps.push(["record_payment:incoming", await callTool("record_payment", { direction: "incoming", party_name: customer, amount: (qty * Number(sellPrice)).toFixed(2), method: "wire" })]);
    if (skill) {
      const wf = await callTool("start_workflow", { skill_id: skill.skill_id, context: { reference: ref, cycle: i }, created_by: "presumption" });
      steps.push(["start_workflow", wf]);
      const wid = wf?.result?.instance_id || wf?.instance_id || wf?.result?.workflow_id;
      if (wid) steps.push(["advance_workflow", await callTool("advance_workflow", { workflow_id: wid })]);
    }
    results.push({ cycle: i, ref, qty, steps: steps.map(([n, r]) => ({ tool: n, ok: ok(r), error: ok(r) ? null : (r && (r.error || r.code) || "unknown") })) });
  }

  const flat = results.flatMap((r) => r.steps || []);
  const summary = { cycles: CYCLES, executed: results.filter((r) => !r.skipped).length, skipped: results.filter((r) => r.skipped).length,
    toolCalls: flat.length, ok: flat.filter((s) => s.ok).length, failed: flat.filter((s) => !s.ok).length,
    failuresByTool: Object.fromEntries([...new Set(flat.filter((s) => !s.ok).map((s) => s.tool))].map((t) => [t, flat.filter((s) => !s.ok && s.tool === t).length])) };
  console.log(JSON.stringify({ seed: seedLog.map((s) => ({ step: s.step, ok: s.result === "exists" ? true : ok(s.result), error: s.result === "exists" ? null : (s.result && (s.result.error || s.result.code)) || null })), summary }, null, 1));
  require("node:fs").mkdirSync("/tmp/m13", { recursive: true });
  require("node:fs").writeFileSync("/tmp/m13/presumption-cycles.json", JSON.stringify({ generated_at: new Date().toISOString(), seed: seedLog, results, summary }, null, 1));

  const counts = ["objects", "object_specs", "object_relations", "pending_parties", "operation_bookings", "workflow_instances", "ledger_proposals"];
  console.log("rows:", JSON.stringify(Object.fromEntries(counts.map((t) => { try { return [t, pat.prepare(`SELECT count(*) c FROM ${t}`).get().c]; } catch { return [t, "n/a"]; } }))));
  pat.close();
})().catch((e) => { console.error("CYCLES FAILED:", e.message); process.exit(1); });
