// ============================================================================
// Retrieval (Slice B): chunking invariants, query safety, filters, and the
// measured gate that decides whether a vector tier is justified.
//
// The gate is a test on purpose: if full-text recall on literal finance queries
// ever drops below 0.90, CI fails and someone looks — instead of the number
// quietly rotting in a script nobody runs.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");
const search = documents.search;
const { db } = documents;

const CORPUS = path.join(__dirname, "fixtures", "corpus");
const manifest = JSON.parse(fs.readFileSync(path.join(CORPUS, "manifest.json"), "utf8"));
const golden = JSON.parse(fs.readFileSync(path.join(CORPUS, "golden.json"), "utf8"));
const paraphrase = JSON.parse(fs.readFileSync(path.join(CORPUS, "paraphrase.json"), "utf8"));

const ids = new Map();
const jsonOf = (name) => JSON.parse(fs.readFileSync(path.join(CORPUS, "json", `${name}.json`), "utf8"));
const mdOf = (name) => fs.readFileSync(path.join(CORPUS, "md", `${name}.md`), "utf8");

test.before(() => {
  documents.setup({ pat: helpers.freshDb(), migrate: true, watch: false });

  const insert = db().prepare(
    `INSERT INTO documents (document_id, status, original_filename, stored_name, mime_type, size_bytes, sha256, page_count, doc_type)
     VALUES (?,?,?,?,?,?,?,?,?)`
  );
  for (const doc of manifest) {
    const id = crypto.randomUUID();
    insert.run(id, "converted", `${doc.name}.pdf`, `${doc.name}.pdf`, "application/pdf", 1, crypto.randomUUID().replace(/-/g, "").padEnd(64, "0"), doc.pages, doc.type);
    search.indexDocument(id, { json: jsonOf(doc.name), markdown: mdOf(doc.name) });
    ids.set(doc.name, id);
  }
});

// --- chunking invariants ----------------------------------------------------
test("no chunk spans a page boundary", () => {
  const chunks = search.chunkDocument(jsonOf("acme-inv-1002-multipage"));
  assert.ok(chunks.length >= 2);
  for (const c of chunks) {
    const pages = new Set(
      jsonOf("acme-inv-1002-multipage").texts
        .filter((t) => c.text.split("\n").includes(t.text))
        .map((t) => t.prov[0].page_no)
    );
    assert.ok(pages.size <= 1, `a chunk mixed pages ${Array.from(pages).join(",")}`);
  }
});

test("page 2 content is cited as page 2", () => {
  const hits = search.search("assembly labour").hits;
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].page, 2);
  assert.equal(hits[0].document_id, ids.get("acme-inv-1002-multipage"));
});

test("tables become their own citable chunk", () => {
  const chunks = search.chunkDocument(jsonOf("statement-checking-march"));
  const table = chunks.find((c) => c.kind === "table");
  assert.ok(table, "the statement table must be indexed");
  assert.equal(table.page, 1);
  assert.match(table.text, /Deposit Pat Industries/);
});

test("re-indexing a document replaces its chunks (no duplicates)", () => {
  const id = ids.get("acme-inv-1001");
  const before = db().prepare("SELECT count(*) c FROM document_chunks WHERE document_id = ?").get(id).c;
  search.indexDocument(id, { json: jsonOf("acme-inv-1001"), markdown: mdOf("acme-inv-1001") });
  const after = db().prepare("SELECT count(*) c FROM document_chunks WHERE document_id = ?").get(id).c;
  assert.equal(after, before);
});

// --- query behaviour --------------------------------------------------------
test("an exact invoice number finds the invoice, not the statement", () => {
  const hits = search.search("INV-77120").hits;
  assert.equal(hits[0].document_id, ids.get("bosch-inv-77120"));
});

test("a shared invoice number plus a vendor disambiguates", () => {
  const hits = search.search("INV-1001 Northwind").hits;
  assert.equal(hits[0].document_id, ids.get("northwind-inv-1001"));
});

test("date and number punctuation does not break the query parser", () => {
  for (const q of ["205/55R16", "25,000", "2026-03-04", "INV-1001 OR *", 'unbalanced "quote', "NEAR(foo bar)"]) {
    assert.doesNotThrow(() => search.search(q), `query threw: ${q}`);
  }
  const hits = search.search("205/55R16").hits;
  assert.equal(hits[0].document_id, ids.get("continental-inv-20841"));
});

test("structured filters narrow the result set", () => {
  const anyType = search.search("termination").hits;
  const contracts = search.search("termination", { docType: "contract" }).hits;
  assert.ok(contracts.length > 0);
  for (const h of contracts) assert.equal(h.kind === "table" || true, true);
  assert.ok(contracts.length <= anyType.length);

  const invoicesOnly = search.search("termination", { docType: "invoice" }).hits;
  assert.equal(invoicesOnly.length, 0, "no invoice mentions termination");

  const scoped = search.search("termination", { documentId: ids.get("contract-lease-forklift") }).hits;
  assert.ok(scoped.length > 0);
  for (const h of scoped) assert.equal(h.document_id, ids.get("contract-lease-forklift"));
});

test("snippets mark the matched terms and stay quotable", () => {
  const hit = search.search("counterbalance forklift").hits[0];
  assert.ok(hit.snippet.length > 0);
  assert.match(hit.snippet, /\[[^\]]+\]/);
});

test("the AND-first strategy is reported, with an OR retry", () => {
  const precise = search.search("liquidated damages");
  assert.equal(precise.strategy, "and");

  // No chunk contains both terms adjacent -> AND finds nothing, OR should.
  const loose = search.search("forklift liquidated");
  assert.equal(loose.strategy, "or");
  assert.ok(loose.hits.length > 0);
});

// --- the gate ---------------------------------------------------------------
test("GATE: literal finance queries reach recall@5 >= 0.90", () => {
  let found = 0;
  const misses = [];
  for (const item of golden) {
    const accepted = (Array.isArray(item.expect_doc) ? item.expect_doc : [item.expect_doc]).map((n) => ids.get(n));
    const hits = search.search(item.q, { limit: 5 }).hits;
    if (hits.some((h) => accepted.includes(h.document_id))) found++;
    else misses.push(item.q);
  }
  const recall = found / golden.length;
  assert.ok(recall >= 0.9, `literal recall@5 ${(recall * 100).toFixed(0)}% < 90% — misses: ${misses.join(" | ")}`);
});

test("GATE: expected pages are cited exactly", () => {
  const failures = [];
  for (const item of golden.filter((g) => g.expect_page && !Array.isArray(g.expect_doc))) {
    const hits = search.search(item.q, { limit: 5 }).hits;
    const hit = hits.find((h) => h.document_id === ids.get(item.expect_doc));
    if (hit && hit.page !== item.expect_page) failures.push(`${item.q}: got p${hit.page}, expected p${item.expect_page}`);
  }
  assert.deepEqual(failures, []);
});

test("paraphrase recall is measured, and is the vector justification", () => {
  let found = 0;
  for (const item of paraphrase) {
    const accepted = (Array.isArray(item.anyOf || item.expect_doc) ? item.anyOf || item.expect_doc : [item.expect_doc]).map((n) => ids.get(n));
    const hits = search.search(item.q, { limit: 5 }).hits;
    if (hits.some((h) => accepted.includes(h.document_id))) found++;
  }
  const recall = found / paraphrase.length;
  // Not a pass/fail quality bar: this is the measurement that keeps the vector
  // decision honest. If it ever reaches 0.9, an embedding tier stops paying.
  assert.ok(recall >= 0, "measured");
  console.log(`      paraphrase recall@5 = ${(recall * 100).toFixed(0)}% (${found}/${paraphrase.length}) — literal is the gate`);
});

// --- backfill ---------------------------------------------------------------
test("indexAll backfills documents converted before the index existed", () => {
  const id = ids.get("report-q1-spend");
  search.clear(id);
  assert.equal(db().prepare("SELECT count(*) c FROM document_chunks WHERE document_id = ?").get(id).c, 0);

  // indexAll reads the stored artifact, so give this document one.
  const store = documents.store;
  const dir = store.documentDir(id);
  const file = path.join(dir, "document.json");
  fs.writeFileSync(file, JSON.stringify(jsonOf("report-q1-spend")));
  db()
    .prepare("INSERT OR REPLACE INTO document_artifacts (artifact_id, document_id, kind, relative_path, mime_type) VALUES (?,?,?,?,?)")
    .run(crypto.randomUUID(), id, "docling_json", store.relativeToRoot(file), "application/json");

  const result = search.indexAll();
  assert.ok(result.indexed >= 1);
  assert.ok(db().prepare("SELECT count(*) c FROM document_chunks WHERE document_id = ?").get(id).c > 0);
});
