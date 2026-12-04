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
    currency: "USD", subtotal: "925.00", tax: "74.00", total: "999.00", items: 3, pages: 1,
  },
  "acme-inv-1002-multipage": {
    number: "INV-1002", vendor: "Acme Metals", date: "2026-03-19", due: "2026-04-18",
    currency: "USD", subtotal: "1770.00", tax: "141.60", total: "1911.60", items: 4, pages: 2,
    page2_item: "Assembly labour",
  },
  "bosch-inv-77120": {
    number: "INV-77120", vendor: "Bosch Inc", date: "2026-02-11", due: "2026-03-13",
    currency: "EUR", subtotal: "1404.00", tax: "112.32", total: "1516.32", items: 2, pages: 1,
  },
  "continental-inv-20841": {
    number: "INV-20841", vendor: "Continental Tires GmbH", date: "2026-01-28", due: "2026-02-27",
    currency: "EUR", subtotal: "5016.00", tax: "401.28", total: "5417.28", items: 2, pages: 1,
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
        markdown_chars: md.length, blocks_with_page: [...pages.values()].reduce((a, b) => a + b.length, 0),
        text_recall: textScore.recall, text_precision: textScore.precision,
        page2_contains_item: truth.page2_item ? String(page2Text || "").includes(truth.page2_item) : null,
      },
      extraction: { fields: got, checks: fieldChecks,
                    exact_fields: Object.values(fieldChecks).filter((c) => c.exact || c.numeric_equal).length },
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
