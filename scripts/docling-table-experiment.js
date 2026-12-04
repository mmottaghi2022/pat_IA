#!/usr/bin/env node
// ============================================================================
// docling-table-experiment.js — Phase 2A: which table structures can THIS Docling detect, and what
// survives the Pat_IA adapter?
//
//   node scripts/docling-table-experiment.js
//
// Three configurations on the same four synthetic fixtures:
//   A  current integration defaults (table_mode=accurate, do_table_structure not sent)
//   B  + do_table_structure=true
//   C  + do_table_structure=true, table_mode=fast
//
// Metrics are computed against tests/fixtures/docling-tables/ground-truth.json, which was written by hand
// from the generator's layout — never from Docling output.
// ============================================================================
const fs = require("node:fs");
const path = require("node:path");
const R = path.join(__dirname, "..");
const docling = require(path.join(R, "documents/docling.js"));
const ex = require(path.join(R, "documents/extract.js"));
const OUT = "/tmp/docling-tables";
fs.mkdirSync(OUT, { recursive: true });
const TRUTH = JSON.parse(fs.readFileSync(path.join(R, "tests/fixtures/docling-tables/ground-truth.json"), "utf8")).fixtures;

const CONFIGS = {
  A: { label: "current integration", opts: {} },
  B: { label: "+do_table_structure", opts: { do_table_structure: true } },
  C: { label: "+do_table_structure+fast", opts: { do_table_structure: true, table_mode: "fast" } },
};

const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();

async function convertWith(baseOptions, buffer, filename) {
  const info = await docling.probe();
  const wanted = {
    to_formats: ["md", "json"],
    image_export_mode: "placeholder",
    table_mode: "accurate",
    abort_on_error: false,
    ...baseOptions,
  };
  const options = {};
  const dropped = [];
  for (const [k, v] of Object.entries(wanted)) {
    if (info.optionKeys.includes(k)) options[k] = v; else dropped.push(k);
  }
  const source = { filename, kind: info.sourceKind || "file" };
  if ((info.sourceRequired || []).includes("base64_string") || !info.sourceRequired?.length) {
    source.base64_string = buffer.toString("base64");
  }
  const url = info.base + info.createPath;
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ options, [info.sourcesField || "sources"]: [source] }) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 200)}`);
  let payload = JSON.parse(text);

  // This deployment is ASYNC: the create call returns {"task_id": ...}. Parsing that as a document produced
  // twelve vacuous "0 tables" results in the first run of this experiment — the numbers were mine, not
  // Docling's. Poll exactly as documents/docling.js does.
  const taskId = payload.task_id || payload.taskId;
  if (!taskId) throw new Error("create call returned no task_id and no document");
  const deadline = Date.now() + 180000;
  let status = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 400));
    const sres = await fetch(info.base + info.pollPath.replace(/\{[^}]+\}/, taskId));
    status = await sres.json();
    const st = String(status?.task_status || status?.status || "").toLowerCase();
    if (["success", "succeeded", "completed"].includes(st)) break;
    if (["failure", "failed", "error"].includes(st)) throw new Error("conversion failed: " + JSON.stringify(status).slice(0, 200));
  }
  payload = await (await fetch(info.base + info.resultPath.replace(/\{[^}]+\}/, taskId))).json();
  const doc = payload.document || payload.result?.document || payload.data?.document || payload;
  const json = doc.json_content || doc.json || null;
  if (!json) throw new Error("result carried no document JSON: " + Object.keys(doc).join(","));
  return { json, markdown: doc.md_content || doc.markdown || "", dropped, options };
}

function tableCells(t) {
  const d = t.data || {};
  if (Array.isArray(d.table_cells)) return d.table_cells;
  if (Array.isArray(d.grid)) return d.grid.flat();
  return [];
}

function measure(json, truth) {
  const tables = Array.isArray(json?.tables) ? json.tables : [];
  const rows = [];
  let cellsWithText = 0, cellsTotal = 0, cellsWithBBox = 0;
  const pages = [];
  for (const t of tables) {
    const cells = tableCells(t);
    for (const c of cells) {
      if (norm(c.text)) cellsWithText += 1;
      cellsTotal += 1;
      if (c.bbox || (c.prov && c.prov[0] && c.prov[0].bbox)) cellsWithBBox += 1;
    }
    const page = t.prov?.[0]?.page_no ?? t.prov?.[0]?.page ?? null;
    pages.push(page);
    const byRow = new Map();
    for (const c of cells) {
      const r = c.start_row_offset_idx ?? c.row ?? 0;
      if (!byRow.has(r)) byRow.set(r, []);
      byRow.get(r).push(c);
    }
    for (const [, cs] of [...byRow.entries()].sort((a, b) => a[0] - b[0])) {
      rows.push({ page, values: cs.sort((a, b) => (a.start_col_offset_idx ?? 0) - (b.start_col_offset_idx ?? 0)).map((c) => norm(c.text)) });
    }
  }
  // row matching: an expected row counts as detected if one detected row contains all four values
  let matched = 0;
  const missing = [];
  for (const target of truth.rows) {
    const want = target.map(norm);
    const hit = rows.some((r) => want.every((v) => r.values.includes(v)));
    if (hit) matched += 1; else missing.push(target[0]);
  }
  const falseRows = rows.filter((r) => r.values.some((v) => v) && !truth.rows.some((t2) => t2.map(norm).every((v) => r.values.includes(v)))).length;
  const pageCorrect = rows.length ? rows.filter((r) => r.page === truth.row_pages[0]).length : 0;
  return {
    tables_detected: tables.length, tables_expected: truth.expected_tables,
    rows_expected: truth.rows.length, rows_matched: matched, rows_missing: missing,
    false_rows: falseRows,
    cells_total: cellsTotal, cells_with_text: cellsWithText,
    bbox_ratio: cellsTotal ? Number((cellsWithBBox / cellsTotal).toFixed(3)) : 0,
    table_pages: pages,
    row_pages_detected: rows.map((r) => r.page),
    first_rows: rows.slice(0, 4).map((r) => r.values),
  };
}

(async () => {
  const results = [];
  for (const name of Object.keys(TRUTH)) {
    const pdf = fs.readFileSync(path.join(R, "tests/fixtures/docling-tables", name + ".pdf"));
    for (const [cfg, c] of Object.entries(CONFIGS)) {
      let out;
      try { out = await convertWith(c.opts, pdf, name + ".pdf"); }
      catch (e) { results.push({ fixture: name, config: cfg, error: e.message }); continue; }
      const m = measure(out.json, TRUTH[name]);
      // adapter comparison: what does Pat_IA actually see?
      const md = out.markdown || "";
      const v2 = await ex.extract({ doclingJson: out.json, markdown: md, filename: name + ".pdf", pageCount: TRUTH[name].pages }, { extractor: "heuristic-v2" });
      const adapter = {
        markdown_has_pipe_table: /\|\s*-{2,}/.test(md),
        scan_tables: (typeof ex.scanDoclingTables === "function" ? (ex.scanDoclingTables(out.json).items || []).length : null),
        v2_items: (v2.line_items || []).length,
        v2_item_recall: TRUTH[name].rows.length
          ? (v2.line_items || []).filter((i) => TRUTH[name].rows.some((t) => norm(t[0]) === norm(i.description))).length / TRUTH[name].rows.length
          : null,
        v2_pages: (v2.line_items || []).map((i) => i.page),
      };
      fs.writeFileSync(path.join(OUT, `${name}-${cfg}.json`), JSON.stringify(out.json, null, 1));
      fs.writeFileSync(path.join(OUT, `${name}-${cfg}.md`), md);
      results.push({ fixture: name, config: cfg, dropped: out.dropped, metrics: m, adapter, ms: null });
    }
  }
  fs.writeFileSync(path.join(OUT, "metrics.json"), JSON.stringify({ generated_at: new Date().toISOString(), results }, null, 1));

  console.log("fixture        cfg  tables  rows   false  cellsText/Total  bbox%  adapterItems  itemRecall  mdTable");
  for (const r of results) {
    if (r.error) { console.log(`${r.fixture.padEnd(14)} ${r.config}  ERROR ${r.error}`); continue; }
    const m = r.metrics, a = r.adapter;
    console.log(`${r.fixture.padEnd(14)} ${r.config}    ${m.tables_detected}/${m.tables_expected}    ${m.rows_matched}/${m.rows_expected}    ${String(m.false_rows).padStart(2)}     ${m.cells_with_text}/${m.cells_total}          ${(m.bbox_ratio*100).toFixed(0).padStart(3)}%   ${String(a.v2_items).padStart(3)}          ${a.v2_item_recall === null ? "n/a" : a.v2_item_recall.toFixed(2)}      ${a.markdown_has_pipe_table}`);
  }
  console.log("\ndropped options per config:", Object.fromEntries(results.filter(r=>r.dropped).map(r => [r.config, r.dropped])));
  console.log("wrote /tmp/docling-tables/metrics.json");
})().catch((e) => { console.error("EXPERIMENT FAILED:", e.message); console.error(e.stack); process.exit(1); });
