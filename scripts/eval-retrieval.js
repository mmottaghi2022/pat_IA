#!/usr/bin/env node
// ============================================================================
// Retrieval evaluation — the gate that decides whether vectors are justified.
//
//   npm run eval:retrieval            (compact table)
//   npm run eval:retrieval -- --json  (machine-readable)
//
// Builds a throwaway index from the committed corpus (no converter needed),
// runs the golden query set, and reports:
//
//   recall@1 / recall@5  — was the expected document found, and how high
//   MRR                  — mean reciprocal rank
//   page accuracy        — when the golden entry names a page, did the citation
//                          point at that page (this is the citation invariant)
//
// Decision rule (documented in documents/DOCUMENT_INGESTION.md):
//   recall@5 >= 0.90  -> full-text retrieval is sufficient; do NOT build a
//                        vector tier yet
//   recall@5 <  0.90  -> inspect the misses: if they are semantic (paraphrase,
//                        synonym, cross-language), add an embedding ranker
//                        behind documents/search.js; if they are lexical, the
//                        tokenizer/query builder is the bug, not the model
// ============================================================================

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const CORPUS = path.join(__dirname, "..", "tests", "fixtures", "corpus");

function loadCorpus() {
  const manifest = JSON.parse(fs.readFileSync(path.join(CORPUS, "manifest.json"), "utf8"));
  const golden = JSON.parse(fs.readFileSync(path.join(CORPUS, "golden.json"), "utf8"));
  const paraphrase = JSON.parse(fs.readFileSync(path.join(CORPUS, "paraphrase.json"), "utf8"));
  return { manifest, golden, paraphrase };
}

/** Fresh in-memory index populated straight from the corpus artifacts. */
function buildIndex() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pat-eval-"));
  process.env.PAT_DOCUMENT_ROOT = path.join(root, "documents");
  process.env.PAT_INTAKE_DIR = path.join(root, "intake");
  process.env.DOC_WATCH_INTAKE = "0";

  const Database = require("better-sqlite3");
  const pat = new Database(path.join(root, "eval.db"));
  pat.pragma("foreign_keys = ON");
  require("../migrations").runMigrations(pat);

  const documents = require("../documents");
  documents.configure({ pat });

  const { manifest } = loadCorpus();
  const ids = new Map();

  const insert = pat.prepare(
    `INSERT INTO documents (document_id, status, original_filename, stored_name, mime_type, size_bytes, sha256, page_count, doc_type)
     VALUES (?,?,?,?,?,?,?,?,?)`
  );

  for (const doc of manifest) {
    const documentId = crypto.randomUUID();
    const json = JSON.parse(fs.readFileSync(path.join(CORPUS, "json", `${doc.name}.json`), "utf8"));
    const markdown = fs.readFileSync(path.join(CORPUS, "md", `${doc.name}.md`), "utf8");
    insert.run(documentId, "converted", `${doc.name}.pdf`, `${doc.name}.pdf`, "application/pdf", 1, crypto.randomUUID().replace(/-/g, "").padEnd(64, "0"), doc.pages, doc.type);
    documents.search.indexDocument(documentId, { json, markdown });
    ids.set(doc.name, documentId);
  }

  return { documents, ids, root };
}

function runSet(items, documents, ids) {
  const rows = [];
  for (const item of items) {
    const declared = item.anyOf || item.expect_doc;
    const accepted = (Array.isArray(declared) ? declared : [declared]).map((n) => ids.get(n));
    const result = documents.search.search(item.q, { limit: 5 });
    const rank = result.hits.findIndex((h) => accepted.includes(h.document_id)) + 1;
    const hit = result.hits.find((h) => accepted.includes(h.document_id));
    const pageOk = item.expect_page ? !!hit && hit.page === item.expect_page : null;
    rows.push({
      query: item.q,
      expect: Array.isArray(item.expect_doc) ? item.expect_doc.join(" | ") : item.expect_doc,
      rank,
      page: hit ? hit.page : null,
      expectPage: item.expect_page || null,
      pageOk,
      strategy: result.strategy,
      top: result.hits[0] ? hitName(result.hits[0].document_id, ids) : null,
      snippet: hit ? hit.snippet : null,
      note: item.note || null,
    });
  }

  return rows;
}

function metrics(rows) {
  const n = rows.length || 1;
  const recallAt = (k) => rows.filter((r) => r.rank > 0 && r.rank <= k).length / n;
  const mrr = rows.reduce((s, r) => s + (r.rank > 0 ? 1 / r.rank : 0), 0) / n;
  const pageRows = rows.filter((r) => r.expectPage != null);
  return {
    queries: rows.length,
    recallAt1: round(recallAt(1)),
    recallAt5: round(recallAt(5)),
    mrr: round(mrr),
    pageAccuracy: pageRows.length ? round(pageRows.filter((r) => r.pageOk).length / pageRows.length) : null,
    misses: rows.filter((r) => r.rank === 0).map((r) => ({ query: r.query, expect: r.expect, top: r.top })),
    wrongPage: rows.filter((r) => r.pageOk === false).map((r) => ({ query: r.query, page: r.page, expectedPage: r.expectPage })),
    lowRank: rows.filter((r) => r.rank > 1).map((r) => ({ query: r.query, rank: r.rank, top: r.top })),
  };
}

function evaluate({ verbose = true } = {}) {
  const { golden, paraphrase } = loadCorpus();
  const { documents, ids } = buildIndex();

  const literal = metrics(runSet(golden, documents, ids));
  const para = metrics(runSet(paraphrase, documents, ids));
  const stats = documents.search.stats();

  const summary = {
    documents: ids.size,
    chunks: stats.chunks,
    tokens: stats.tokens,
    literal,
    paraphrase: para,
    // The gate is on LITERAL retrieval — the lookups finance actually performs.
    gate: literal.recallAt5 >= 0.9 ? "PASS — literal retrieval is sufficient" : "FAIL — lexical retrieval is broken, fix before adding vectors",
    vectorVerdict:
      para.recallAt5 >= 0.9
        ? "paraphrase also covered by full-text — no embedding ranker needed yet"
        : `paraphrase recall@5 ${(para.recallAt5 * 100).toFixed(0)}% — a vector ranker would add measurable value for these, and the seam is ready (documents/search.js)`,
  };

  if (verbose) {
    console.log(`\ncorpus ${ids.size} documents · ${stats.chunks} chunks · ${stats.tokens} tokens indexed\n`);
    console.log("  LITERAL SET (what finance actually asks)");
    console.log("  rank  page  query                                          expect");
    for (const r of runSet(golden, documents, ids)) {
      const mark = r.rank === 1 ? " ✓  " : r.rank ? ` ${r.rank}  ` : " ✗  ";
      const page = r.expectPage ? `${r.page ?? "-"}/${r.expectPage}${r.pageOk ? " " : "!"}` : "  ";
      console.log(` ${mark} ${page.padEnd(6)} ${r.query.slice(0, 44).padEnd(46)} ${r.expect}`);
    }
    console.log("");
    console.log(`  recall@1 ${(literal.recallAt1 * 100).toFixed(0)}%   recall@5 ${(literal.recallAt5 * 100).toFixed(0)}%   MRR ${literal.mrr}   page accuracy ${literal.pageAccuracy == null ? "n/a" : (literal.pageAccuracy * 100).toFixed(0) + "%"}`);
    if (literal.misses.length) console.log(`  misses: ${literal.misses.map((m) => `"${m.query}"→${m.top || "∅"}`).join(", ")}`);

    console.log("\n  PARAPHRASE SET (no shared tokens — the vector case)");
    for (const r of runSet(paraphrase, documents, ids)) {
      const mark = r.rank === 1 ? " ✓  " : r.rank ? ` ${r.rank}  ` : " ✗  ";
      console.log(` ${mark}       ${r.query.slice(0, 44).padEnd(46)} ${r.expect}`);
    }
    console.log("");
    console.log(`  recall@1 ${(para.recallAt1 * 100).toFixed(0)}%   recall@5 ${(para.recallAt5 * 100).toFixed(0)}%   MRR ${para.mrr}`);
    console.log("");
    console.log(`  gate     : ${summary.gate}`);
    console.log(`  vectors  : ${summary.vectorVerdict}`);
    console.log("");
  }

  return summary;
}

const hitName = (documentId, ids) => {
  for (const [name, id] of ids) if (id === documentId) return name;
  return documentId;
};
const round = (n) => Math.round(n * 1000) / 1000;

if (require.main === module) {
  const asJson = process.argv.includes("--json");
  const summary = evaluate({ verbose: !asJson });
  if (asJson) console.log(JSON.stringify({ ...summary, rows: undefined }, null, 2));
  process.exit(summary.literal.recallAt5 >= 0.9 ? 0 : 1);
}

module.exports = { evaluate, buildIndex, loadCorpus };
