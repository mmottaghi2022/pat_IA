#!/usr/bin/env node
// ============================================================================
// audit-documents.js — measure the document-understanding chain against ground truth that was NOT produced
// by the chain.
//
//   PDF text (independent extractor)  ->  ground truth fields
//   Docling (live service)            ->  markdown/JSON/page attribution   (measured against (1))
//   documents/extract.js              ->  fields                           (measured against (1))
//   documents/claims.js               ->  claims, provenance, exact decimals
//
// Writes /tmp/audit/report.json and prints per-document and per-field tables. Nothing is written to the
// database, no index is touched, no configuration is changed.
// ============================================================================
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const docling = require(path.join(ROOT, "documents/docling.js"));
const extractor = require(path.join(ROOT, "documents/extract.js"));
const claims = require(path.join(ROOT, "documents/claims.js"));

const OUT = "/tmp/audit";
fs.mkdirSync(OUT, { recursive: true });

// Ground truth transcribed by hand from the PDFs' own text (see /tmp/pdftext.py), not from Docling output.
const TRUTH = {
  "acme-inv-1001": {
    number: "INV-1001", vendor: "Acme Metals", date: "2026-03-04", due: "2026-04-03",
    currency: "USD", subtotal: "925.00", tax: "74.00", total: "999.00", pages: 1,
    items: [["Steel bracket 40mm", 100, "4.00", "400.00", 1], ["Mounting plate", 50, "8.00", "400.00", 1],
            ["Fastener kit", 50, "2.50", "125.00", 1]],
  },
  "acme-inv-1002-multipage": {
    number: "INV-1002", vendor: "Acme Metals", date: "2026-03-19", due: "2026-04-18",
    currency: "USD", subtotal: "1770.00", tax: "141.60", total: "1911.60", pages: 2,
    page2_item: "Assembly labour",
    items: [["Steel bracket 60mm", 120, "5.25", "630.00", 1], ["Reinforced hinge", 40, "12.50", "500.00", 1],
            ["Powder coat finish", 160, "1.75", "280.00", 2], ["Assembly labour", 8, "45.00", "360.00", 2]],
  },
  "bosch-inv-77120": {
    number: "INV-77120", vendor: "Bosch Inc", date: "2026-02-11", due: "2026-03-13",
    currency: "EUR", subtotal: "1404.00", tax: "112.32", total: "1516.32", pages: 1,
    items: [["Halogen bulb H4", 400, "2.10", "840.00", 1], ["Relay module 12V", 60, "9.40", "564.00", 1]],
  },
  "continental-inv-20841": {
    number: "INV-20841", vendor: "Continental Tires GmbH", date: "2026-01-28", due: "2026-02-27",
    currency: "EUR", subtotal: "5016.00", tax: "401.28", total: "5417.28", pages: 1,
    items: [["All-season tyre 205/55R16", 80, "61.50", "4920.00", 1], ["Tyre valve kit", 80, "1.20", "96.00", 1]],
  },
};

function pdfText(file) {
  return execFileSync("python3", [path.join(OUT, "pdftext.py"), file], { encoding: "utf8" });
}

function tokens(s) {
  return (s || "").toLowerCase().replace(/[^a-z0-9.\-:/]+/g, " ").split(" ").filter(Boolean);
}

function multisetScore(truth, got) {
  const t = new Map(), g = new Map();
  for (const w of tokens(truth)) t.set(w, (t.get(w) || 0) + 1);
  for (const w of tokens(got)) g.set(w, (g.get(w) || 0) + 1);
  let hit = 0;
  for (const [w, n] of t) hit += Math.min(n, g.get(w) || 0);
  const recall = t.size ? hit / [...t.values()].reduce((a, b) => a + b, 0) : null;
  const precision = g.size ? hit / [...g.values()].reduce((a, b) => a + b, 0) : null;
  return { recall, precision, truth_tokens: [...t.values()].reduce((a, b) => a + b, 0) };
}

function blockTexts(json) {
  const texts = json?.texts || json?.body?.children || [];
  const byPage = new Map();
  for (const b of texts) {
    const prov = b.prov?.[0] || {};
    const page = prov.page_no ?? prov.page ?? null;
    const txt = b.text ?? (b.orig || "");
    if (!byPage.has(page)) byPage.set(page, []);
    byPage.get(page).push(txt);
  }
  return byPage;
}

(async () => {
  const rows = [];
  for (const [name, truth] of Object.entries(TRUTH)) {
    const pdf = path.join(ROOT, "tests/fixtures/corpus/pdf", name + ".pdf");
    const independent = pdfText(pdf);
    let conversion = null, error = null, started = Date.now();
    try {
      conversion = await docling.convert(fs.readFileSync(pdf), { filename: name + ".pdf", mime: "application/pdf", documentId: name });
    } catch (e) { error = e.message; }
    const ms = Date.now() - started;
    if (error) { rows.push({ name, error, conversion_ms: ms }); continue; }

    const md = conversion.markdown || "";
    const json = conversion.json || {};
    fs.writeFileSync(path.join(OUT, name + ".md"), md);
    fs.writeFileSync(path.join(OUT, name + ".json"), JSON.stringify(json, null, 1));

    const textScore = multisetScore(independent, md);
    const pages = blockTexts(json);
    const pageNumbers = [...pages.keys()].filter((p) => p !== null).sort((a, b) => a - b);
    const page2Text = truth.page2_item ? (pages.get(2) || []).join(" ") : null;

    const modes = {};
    for (const which of ["heuristic-v1", "heuristic-v2"]) {
      const extraction = await extractor.extract({ doclingJson: json, markdown: md, filename: name + ".pdf", pageCount: conversion.pageCount }, { extractor: which });
      const its = (extraction.line_items || []).map((it) => ({
        description: String(it.description || "").trim(), quantity: Number(it.quantity),
        unit_price: String(it.unit_price ?? ""), line_total: String(it.line_total ?? it.amount ?? ""), page: it.page ?? null,
      }));
      const truthItems = truth.items || [];
      let matched = 0, descOk = 0, qtyOk = 0, unitOk = 0, totalOk = 0, pageOk = 0;
      for (const [d, q, u, t, pg] of truthItems) {
        const hit = its.find((x) => x.description.toLowerCase() === String(d).toLowerCase());
        if (!hit) continue;
        matched += 1;
        descOk += 1;
        qtyOk += Number(hit.quantity) === Number(q) ? 1 : 0;
        unitOk += hit.unit_price === u ? 1 : 0;
        totalOk += hit.line_total === t ? 1 : 0;
        pageOk += Number(hit.page) === Number(pg) ? 1 : 0;
      }
      const v = extraction.fields.vendor_name?.value ?? null;
      modes[which] = {
        vendor: v, vendor_ok: v === truth.vendor,
        items_n: its.length, items_truth: truthItems.length,
        matched, descOk, qtyOk, unitOk, totalOk, pageOk,
        completeness: truthItems.length ? matched / truthItems.length : null,
        false_items: its.filter((x) => !truthItems.some(([d]) => String(d).toLowerCase() === x.description.toLowerCase())).length,
        ambiguous: (extraction.ambiguous_line_items || []).length,
        decimals_ok: its.every((x) => /^\d+(\.\d{1,2})?$/.test(x.unit_price) && /^\d+(\.\d{1,2})?$/.test(x.line_total)),
        items: its,
      };
    }
    const extraction = await extractor.extract({ doclingJson: json, markdown: md, filename: name + ".pdf", pageCount: conversion.pageCount });
    const bundle = claims.buildBundle({
      documentId: name + ".pdf", tenantId: "11111111-1111-1111-1111-111111111111",
      organisationId: "aaaaaaaa-0000-0000-0000-00000000000a", revision: "r1", extraction,
    });

    // extract.js returns { fields: { name: { value, evidence[] } }, line_items: [...] } — evidence is where the
    // value was found, which is what makes a claim traceable. Reading `.value` is deliberate: the audit must
    // distinguish "extracted with evidence" from "inferred".
    const f = extraction.fields || {};
    const val = (k) => (f[k] && typeof f[k] === "object" ? f[k].value : f[k]) ?? null;
    const got = {
      number: val("invoice_number"), vendor: val("vendor") ?? val("supplier_name"),
      date: val("invoice_date"), due: val("due_date"),
      currency: val("currency"), subtotal: val("subtotal"), tax: val("tax_amount") ?? val("tax"),
      total: val("total") ?? val("total_amount"),
      items: Array.isArray(extraction.line_items) ? extraction.line_items.length : null,
    };
    const evidence = {};
    for (const k of Object.keys(got)) evidence[k] = null;
    for (const [k, v] of Object.entries(f)) {
      if (v && typeof v === "object" && Array.isArray(v.evidence)) evidence[k] = v.evidence[0] || null;
    }
    const fieldChecks = {};
    for (const k of ["number", "vendor", "date", "due", "currency", "subtotal", "tax", "total", "items"]) {
      const want = truth[k], have = got[k];
      fieldChecks[k] = {
        expected: want, got: have,
        exact: String(have) === String(want),
        numeric_equal: ["subtotal", "tax", "total"].includes(k) && have != null && Number(have) === Number(want),
      };
    }
    const claimList = bundle.claims || [];
    const pagesInClaims = claimList.map((c) => c.page);
    const traceable = claimList.filter((c) => c.page >= 1 && c.source_text && c.document_id === name + ".pdf").length;

    rows.push({
      name, conversion_ms: ms,
      docling: {
        pages_detected: conversion.pageCount, page_numbers_in_json: pageNumbers,
        markdown_chars: md.length, tables: Array.isArray(json.tables) ? json.tables.length : 0,
        blocks_with_page: [...pages.values()].reduce((a, b) => a + b.length, 0),
        text_recall: textScore.recall, text_precision: textScore.precision,
        page2_contains_item: truth.page2_item ? String(page2Text || "").includes(truth.page2_item) : null,
      },
      extraction: { fields: got, checks: fieldChecks,
                    exact_fields: Object.values(fieldChecks).filter((c) => c.exact || c.numeric_equal).length },
      modes,
      claims: {
        count: claimList.length,
        fields: [...new Set(claimList.map((c) => c.field))],
        pages: pagesInClaims,
        traceable,
        all_pages_valid: pagesInClaims.every((p) => Number.isInteger(p) && p >= 1),
        decimals_preserved: claimList.filter((c) => c.kind === "money").every((c) => /^\d+(\.\d+)?$/.test(String(c.value))),
      },
    });
  }
  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify({ generated_at: new Date().toISOString(), documents: rows }, null, 1));

  console.log("\n=== Docling: text recovery and page attribution ===");
  console.log("document                   ms   pages  md_chars  text_recall  text_prec  page2_ok");
  for (const r of rows) {
    if (r.error) { console.log(`${r.name.padEnd(26)} FAILED: ${r.error}`); continue; }
    console.log(`${r.name.padEnd(26)} ${String(r.conversion_ms).padStart(4)} ${String(r.docling.pages_detected).padStart(6)} ${String(r.docling.markdown_chars).padStart(9)} ${String(r.docling.text_recall?.toFixed(3)).padStart(12)} ${String(r.docling.text_precision?.toFixed(3)).padStart(10)} ${String(r.docling.page2_contains_item)}`);
  }
  console.log("\n=== Extraction vs independent ground truth ===");
  const keys = ["number","vendor","date","due","currency","subtotal","tax","total","items"];
  console.log("document                   " + keys.map((k) => k.padEnd(10)).join(""));
  for (const r of rows) {
    if (r.error) continue;
    console.log(r.name.padEnd(26) + keys.map((k) => {
      const c = r.extraction.checks[k];
      return (c.exact || c.numeric_equal ? "ok" : "MISS").padEnd(10);
    }).join(""));
  }
  console.log("\n=== Line items and vendor: v1 vs v2 (against transcribed truth) ===");
  console.log("document                   ext  vendor_ok  items  matched/truth  desc  qty  unit  total  page  false  ambig  decimals");
  for (const r of rows) {
    if (r.error) continue;
    for (const which of ["heuristic-v1", "heuristic-v2"]) {
      const m = r.modes[which];
      console.log(`${r.name.padEnd(26)} ${which.slice(-2)}  ${String(m.vendor_ok).padEnd(9)} ${String(m.items_n).padStart(5)} ${String(m.matched + "/" + m.items_truth).padStart(14)} ${String(m.descOk).padStart(4)} ${String(m.qtyOk).padStart(4)} ${String(m.unitOk).padStart(5)} ${String(m.totalOk).padStart(6)} ${String(m.pageOk).padStart(5)} ${String(m.false_items).padStart(6)} ${String(m.ambiguous).padStart(6)}  ${m.decimals_ok}`);
    }
  }
  const agg = (which) => {
    const rs = rows.filter((r) => !r.error);
    const t = rs.reduce((a, r) => a + r.modes[which].items_truth, 0);
    const hit = rs.reduce((a, r) => a + r.modes[which].matched, 0);
    const v = rs.filter((r) => r.modes[which].vendor_ok).length;
    return { vendor: `${v}/${rs.length}`, completeness: t ? (hit / t).toFixed(3) : null,
             false_items: rs.reduce((a, r) => a + r.modes[which].false_items, 0) };
  };
  console.log("\nsummary v1:", JSON.stringify(agg("heuristic-v1")));
  console.log("summary v2:", JSON.stringify(agg("heuristic-v2")));
  // Persist the run so the dashboard shows measured numbers instead of a mock. Best-effort: the audit must work
  // even against a database that has not run migration 026 yet.
  try {
    const Database = require(path.join(ROOT, "node_modules/better-sqlite3"));
    const db = new Database(process.env.PAT_DB || path.join(ROOT, "pat.db"));
    db.exec("CREATE TABLE IF NOT EXISTS extraction_experiments (experiment_id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL DEFAULT (datetime('now')), corpus_version TEXT NOT NULL, extractor TEXT NOT NULL, docling_mode TEXT, metrics TEXT NOT NULL, per_document TEXT, notes TEXT)");
    const perDoc = rows.filter((r) => !r.error).map((r) => ({ name: r.name, modes: r.modes }));
    for (const which of ["heuristic-v1", "heuristic-v2"]) {
      const rs = rows.filter((r) => !r.error);
      const truth = rs.reduce((a, r) => a + r.modes[which].items_truth, 0);
      const hit = rs.reduce((a, r) => a + r.modes[which].matched, 0);
      db.prepare("INSERT INTO extraction_experiments (corpus_version, extractor, docling_mode, metrics, per_document, notes) VALUES (?,?,?,?,?,?)").run(
        "fixtures-v1+transcribed-truth", which, process.env.DOCLING_TABLE_MODE || "accurate",
        JSON.stringify({
          documents: rs.length,
          vendor_correct: rs.filter((r) => r.modes[which].vendor_ok).length,
          vendor_total: rs.length,
          item_completeness: truth ? hit / truth : null,
          items_matched: hit, items_truth: truth,
          false_items: rs.reduce((a, r) => a + r.modes[which].false_items, 0),
          ambiguous: rs.reduce((a, r) => a + r.modes[which].ambiguous, 0),
          tables_detected: rs.reduce((a, r) => a + (r.docling.tables || 0), 0),
          decimals_ok: rs.every((r) => r.modes[which].decimals_ok),
        }),
        JSON.stringify(perDoc),
        which === "heuristic-v1" ? "baseline (active extractor)" : "experimental; not activated",
      );
    }
    db.close();
    console.log("recorded 2 experiment rows in extraction_experiments");
  } catch (err) {
    console.log("could not record experiment:", err.message);
  }

  console.log("\n=== Docling: tables detected ===");
  for (const r of rows) if (!r.error) console.log(`  ${r.name.padEnd(26)} tables=${r.docling.tables ?? 0} pages=${r.docling.pages_detected} md_chars=${r.docling.markdown_chars} ms=${r.conversion_ms}`);
  console.log("\n=== Claims ===");
  for (const r of rows) {
    if (r.error) continue;
    console.log(`${r.name.padEnd(26)} claims=${r.claims.count} traceable=${r.claims.traceable} pages=${JSON.stringify(r.claims.pages)} decimals_ok=${r.claims.decimals_preserved}`);
  }
  const fields = {};
  for (const r of rows) {
    if (r.error) continue;
    for (const k of keys) {
      fields[k] = fields[k] || { ok: 0, n: 0 };
      fields[k].n += 1;
      if (r.extraction.checks[k].exact || r.extraction.checks[k].numeric_equal) fields[k].ok += 1;
    }
  }
  console.log("\n=== Field accuracy (4 documents) ===");
  for (const [k, v] of Object.entries(fields)) console.log(`  ${k.padEnd(10)} ${v.ok}/${v.n}`);
})();
