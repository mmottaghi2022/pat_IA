// ============================================================================
// Document evidence in the context packet (L2 completion).
//
// The harness stored and validated documents, and the packet never mentioned them
// — Pat could only see a document by deciding to call a tool. These tests pin the
// three properties that make putting evidence in a prompt safe:
//
//   · it is CITED (document_id + page), or it is not evidence;
//   · it is RELEVANT (a question about cash must not be answered with a battery
//     spec, which happened because "ion" is inside "position");
//   · it is SHORT and de-duplicated (one hit per document, no repeated snippet).
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");
const { route } = require("../memory/router");
const { buildContext } = require("../memory/retriever");
const { queryTerms, search } = require("../documents/search");
const { nameMatches } = require("../memory/router");

const pat = helpers.freshDb();
pat.pragma("foreign_keys = ON");
documents.setup({ pat, migrate: true, watch: false });

// A bare test DB lacks the tables server.js's initDb creates; the router and
// retriever read all four. Kept minimal — only the columns their queries touch.
pat.exec(`
  CREATE TABLE IF NOT EXISTS objects (
    object_id TEXT PRIMARY KEY, name TEXT, object_type TEXT, sku TEXT, uom TEXT, promotion_status TEXT);
  CREATE TABLE IF NOT EXISTS persons (
    person_id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT, dept TEXT);
  CREATE TABLE IF NOT EXISTS pending_parties (
    pending_id TEXT PRIMARY KEY, name TEXT, party_type TEXT, promotion_status TEXT,
    tax_id TEXT, payment_terms_days INTEGER);
  CREATE TABLE IF NOT EXISTS messages (
    message_id TEXT PRIMARY KEY, to_role TEXT, from_role TEXT, subject TEXT, body TEXT,
    status TEXT, created_at TEXT DEFAULT (datetime('now')));
`);
const db = { pat, pool: null };

/** Store a converted document with a page-attributed chunk, as the pipeline does. */
function ingest(filename, docType, chunks) {
  const id = crypto.randomUUID();
  pat
    .prepare(
      `INSERT INTO documents (document_id, status, original_filename, stored_name, mime_type, size_bytes, sha256, doc_type, page_count)
       VALUES (?,?,?,?,?,?,?,?,?)`
    )
    .run(id, "needs_review", filename, `${id}.pdf`, "application/pdf", 10, id.padEnd(64, "0"), docType, 1);
  const index = require("../documents/search");
  index.indexDocument(id, {
    json: {
      pages: { "1": { page_no: 1 } },
      texts: chunks.map((c, i) => ({ self_ref: `#/texts/${i}`, text: c.text, prov: [{ page_no: c.page }] })),
      tables: [],
    },
  });
  return id;
}

const ASK = async (message, persona = { name: "Priya Nair", title: "Accountant", dept: "Finance" }) => {
  const env = await route(message, db);
  env.raw = message;
  return buildContext(env, persona, db);
};

// --- the packet carries evidence -------------------------------------------
test("a question about a document reaches the packet with a page citation", async () => {
  const id = ingest("SINV-2026-0417.pdf", "supplier_invoice", [
    { text: "VAT EUR 0.00 (0.00%, reverse charge) Total due 232,200.00 EUR", page: 1 },
  ]);

  const packet = await ASK("show me the reverse charge on the supplier invoice");
  assert.ok(packet.documents.length > 0, "no evidence reached the packet");

  const hit = packet.documents.find((d) => d.document_id === id);
  assert.ok(hit, "the supplier invoice was not among the hits");
  assert.equal(hit.page, 1, "every piece of evidence carries a page");
  assert.equal(hit.document_type, "supplier_invoice");
  assert.match(hit.snippet.replace(/[\[\]]/g, ""), /reverse charge/i);
});

test("evidence is deduplicated: one hit per document, no repeated snippet", async () => {
  const a = ingest("dup-a.pdf", "invoice", [{ text: "Charger 54.6V 4A EU plug amount 4500.00 EUR", page: 1 }]);
  const b = ingest("dup-b.pdf", "invoice", [{ text: "Charger 54.6V 4A EU plug amount 4500.00 EUR", page: 1 }]);

  const packet = await ASK("what is the charger amount");
  const ids = packet.documents.map((d) => d.document_id);
  assert.equal(new Set(ids).size, ids.length, "one entry per document");

  const snippets = packet.documents.map((d) => d.snippet.replace(/\s+/g, " "));
  assert.equal(new Set(snippets).size, snippets.length, "no snippet repeated across documents");
  // Identical snippets are collapsed (the second copy is dropped), so exactly one
  // of the two identical documents appears — and it must be one of them.
  assert.ok(ids.includes(a) || ids.includes(b), "one of the two documents is evidence");
});

// --- relevance --------------------------------------------------------------
test("a question with no document vocabulary pulls no evidence", async () => {
  ingest("cash.pdf", "report", [{ text: "Quarterly procurement report spend by vendor", page: 1 }]);
  const packet = await ASK("what is our cash position");
  assert.deepEqual(packet.documents, [], "an unrelated question must not drag documents in");
});

test('the router no longer matches "ion" inside "position"', () => {
  // This is the defect that put battery specs into a cash answer.
  assert.equal(nameMatches("Battery Pack Li-Ion 48V 30Ah", "what is our cash position"), false);
  // …while real matches still work.
  assert.equal(nameMatches("Battery Pack Li-Ion 48V 30Ah", "how much is the battery pack"), true);
  assert.equal(nameMatches("Headlight Socket", "order 500 headlight sockets"), true);
});

// --- query hygiene ----------------------------------------------------------
test("stopwords are dropped, so an OR retry cannot match the whole corpus", () => {
  assert.deepEqual(queryTerms("what did we pay for the chargers?"), ["pay", "chargers"]);
  assert.deepEqual(queryTerms("show me the reverse charge on the supplier invoice"), ["reverse", "charge", "supplier", "invoice"]);
  assert.deepEqual(queryTerms("the of and to"), [], "a question of pure stopwords has no terms");
});

test("a stopword-only query returns nothing rather than everything", async () => {
  ingest("filler.pdf", "invoice", [{ text: "the quick brown fox", page: 1 }]);
  const r = search("what is it that we do", { limit: 5 });
  assert.equal(r.hits.length, 0);
  assert.equal(r.strategy, "none");
});

// --- the prompt block -------------------------------------------------------
test("the context block is what the model actually receives", () => {
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.match(server, /DOCUMENT EVIDENCE \(page-cited/, "the packet must be rendered into the prompt");
  // The block renders an 8-char id and the page — enough to cite, not a path.
  assert.match(server, /\[\$\{d\.document_id\.slice\(0, 8\)\}\]/);
  assert.match(server, /p\$\{d\.page/);
  assert.doesNotMatch(server, /DOCUMENT EVIDENCE[\s\S]{0,400}storageRoot/, "no filesystem paths in evidence");
});
