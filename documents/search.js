// ============================================================================
// Retrieval over converted documents — deterministic SQL, no embeddings.
//
// Chunking rule (the whole point):
//   * one chunk = consecutive Docling text items, merged up to ~800 tokens
//   * NEVER across a page boundary, so `page` is always an exact citation
//   * tables get their own chunk, with the page from prov[0]
//
// Query rule:
//   * every term is quoted, so FTS5 operators in user text ("205/55R16",
//     "25,000", "*") can never produce a syntax error or an injection
//   * AND first (precision), OR retry (recall) when AND yields nothing
//   * structured filters (document, type) are applied in SQL, not post-hoc
//
// Deliberately not a vector store: at this corpus size a float index would add
// a model, an index build and a silent-miss failure mode for no measured gain.
// The retrieval interface here is the seam a vector ranker would plug into.
// ============================================================================

const { db } = require("./config");

const MAX_CHUNK_TOKENS = 800;
const MAX_SNIPPETS = 3;

const tokens = (text) => String(text || "").trim().split(/\s+/).filter(Boolean).length;

/**
 * Flatten a DoclingDocument into chunks: page-bounded text runs + one chunk per
 * table. Returns [{ page, self_ref, kind, text, token_count }].
 */
function chunkDocument(doclingJson, markdown = "") {
  const out = [];
  const texts = Array.isArray(doclingJson?.texts) ? doclingJson.texts : [];

  if (texts.length) {
    // Group by page, preserving document order within a page.
    const byPage = new Map();
    for (const t of texts) {
      const text = String(t?.text || "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      const page = Array.isArray(t.prov) && t.prov[0] ? t.prov[0].page_no ?? 0 : 0;
      if (!byPage.has(page)) byPage.set(page, []);
      byPage.get(page).push({ text, self_ref: t.self_ref || null });
    }

    for (const page of Array.from(byPage.keys()).sort((a, b) => a - b)) {
      let buf = [];
      let bufTokens = 0;
      let firstRef = null;

      const flush = () => {
        if (!buf.length) return;
        const text = buf.join("\n");
        out.push({ page, self_ref: firstRef, kind: "text", text, token_count: tokens(text) });
        buf = [];
        bufTokens = 0;
        firstRef = null;
      };

      for (const item of byPage.get(page)) {
        const t = tokens(item.text);
        // An oversized single item becomes its own chunk rather than being split:
        // splitting mid-sentence risks cutting the value a citation points at.
        if (bufTokens && bufTokens + t > MAX_CHUNK_TOKENS) flush();
        if (!buf.length) firstRef = item.self_ref;
        buf.push(item.text);
        bufTokens += t;
      }
      flush();
    }
  } else if (markdown) {
    // No structure available: page is unknown, so cite it as page 0 explicitly
    // rather than pretending the text belongs to page 1.
    out.push({ page: 0, self_ref: null, kind: "text", text: String(markdown).slice(0, 20000), token_count: tokens(markdown) });
  }

  // Tables: each is independently citable.
  const tables = Array.isArray(doclingJson?.tables) ? doclingJson.tables : [];
  tables.forEach((tb, i) => {
    const cells = Array.isArray(tb?.data?.table_cells) ? tb.data.table_cells : [];
    const text = cells.map((c) => String(c?.text ?? "").trim()).filter(Boolean).join(" | ");
    if (!text) return;
    out.push({
      page: tb?.prov?.[0]?.page_no ?? 0,
      self_ref: tb.self_ref || `#/tables/${i}`,
      kind: "table",
      text,
      token_count: tokens(text),
    });
  });

  return out;
}

/** Replace the index rows for one document (idempotent re-conversion). */
function indexDocument(documentId, { json, markdown } = {}) {
  const pat = db();
  const chunks = chunkDocument(json, markdown);
  pat.prepare("DELETE FROM document_chunks WHERE document_id = ?").run(documentId);
  const insert = pat.prepare(
    "INSERT INTO document_chunks (text, chunk_id, document_id, page, self_ref, kind, token_count) VALUES (?,?,?,?,?,?,?)"
  );
  const write = pat.transaction(() => {
    chunks.forEach((c, i) => {
      insert.run(c.text, `${documentId}:${c.page}:${i}`, documentId, String(c.page), c.self_ref || "", c.kind, String(c.token_count));
    });
  });
  write();
  return { chunks: chunks.length, tokens: chunks.reduce((s, c) => s + c.token_count, 0) };
}

/** Index every document that has a stored docling_json artifact but no chunks. */
function indexAll() {
  const pat = db();
  const rows = pat
    .prepare(
      `SELECT a.document_id, a.relative_path FROM document_artifacts a
        WHERE a.kind = 'docling_json'
          AND NOT EXISTS (SELECT 1 FROM document_chunks c WHERE c.document_id = a.document_id)`
    )
    .all();
  const store = require("./store");
  let indexed = 0;
  for (const row of rows) {
    try {
      const json = JSON.parse(store.readArtifact(row.relative_path, 8 * 1024 * 1024));
      indexDocument(row.document_id, { json, markdown: "" });
      indexed++;
    } catch (_) {
      // A corrupt artifact must not stop the backfill.
    }
  }
  return { indexed, candidates: rows.length };
}

// Question words and connectives. Without this, an OR retry on "what did we pay
// for the chargers" matches every chunk containing "the", and the packet fills
// with noise that looks like evidence.
const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "at", "by", "for", "from", "with",
  "is", "are", "was", "were", "be", "been", "being", "do", "does", "did", "done",
  "what", "which", "who", "whom", "whose", "when", "where", "why", "how",
  "we", "our", "us", "i", "me", "my", "you", "your", "it", "its", "this", "that", "these", "those",
  "show", "tell", "give", "please", "can", "could", "should", "would", "will", "shall", "may", "might",
  "there", "here", "about", "into", "any", "all", "some", "not", "no", "yes", "if", "then", "than",
  "have", "has", "had", "so", "as", "but", "also", "just", "very", "more", "most", "much", "many",
]);

/** Meaningful query tokens: no stopwords, no punctuation, at most 12. */
function queryTerms(query) {
  return String(query || "")
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/["'()[\]{}?!.,;:]+/g, "").trim())
    .filter((t) => t.length > 1 && /[a-z0-9]/i.test(t) && !STOPWORDS.has(t))
    .slice(0, 12);
}

/**
 * Turn free text into a safe FTS5 expression. Every term is quoted, so operator
 * characters in the query are inert, and stopwords are dropped so an OR retry
 * cannot match the whole corpus.
 */
function matchExpression(query, operator = "AND") {
  const terms = queryTerms(query);
  if (!terms.length) return null;
  return terms.map((t) => `"${t}"`).join(` ${operator} `);
}

/**
 * Search the index.
 * @returns {{hits:Array, query:string, strategy:string, count:number}}
 */
function search(query, { documentId = null, docType = null, statuses = null, limit = 10 } = {}) {
  const pat = db();
  const cap = Math.min(Math.max(Number(limit) || 10, 1), 50);
  const filters = [];
  const params = [];

  if (documentId) {
    filters.push("c.document_id = ?");
    params.push(documentId);
  }
  if (docType) {
    filters.push("d.doc_type = ?");
    params.push(docType);
  }
  const allowed = statuses || ["converted", "needs_review", "validated"];
  filters.push(`d.status IN (${allowed.map(() => "?").join(",")})`);
  params.push(...allowed);

  const run = (expr) => {
    if (!expr) return [];
    const sql = `
      SELECT c.document_id, c.page, c.self_ref, c.kind, c.chunk_id,
             snippet(document_chunks, 0, '[', ']', ' … ', 18) AS snippet,
             bm25(document_chunks) AS score
        FROM document_chunks c
        JOIN documents d ON d.document_id = c.document_id
       WHERE document_chunks MATCH ?
         AND ${filters.join(" AND ")}
       ORDER BY score
       LIMIT ?`;
    return pat.prepare(sql).all(expr, ...params, cap);
  };

  const terms = queryTerms(query);
  let strategy = "and";
  let rows = terms.length ? run(matchExpression(query, "AND")) : [];
  // OR is a recall retry for a real question, not a licence to match "the".
  // It needs at least two meaningful terms to be worth running.
  if (!rows.length && terms.length >= 2) {
    strategy = "or";
    rows = run(matchExpression(query, "OR"));
  }
  if (!rows.length) strategy = "none";

  return {
    hits: rows.map((r) => ({
      document_id: r.document_id,
      page: parseInt(r.page, 10) || null,
      self_ref: r.self_ref || null,
      kind: r.kind,
      chunk_id: r.chunk_id,
      snippet: String(r.snippet || "").replace(/\s+/g, " ").trim(),
      score: r.score,
    })),
    query,
    strategy,
    count: rows.length,
  };
}

/** Fetch one chunk by id (for "show me the passage" flows). */
function getChunk(chunkId) {
  const row = db().prepare("SELECT * FROM document_chunks WHERE chunk_id = ?").get(chunkId);
  if (!row) return null;
  return { ...row, page: parseInt(row.page, 10) || null, token_count: parseInt(row.token_count, 10) || null };
}

/** Drop index rows (test/reset helper). */
function clear(documentId = null) {
  if (documentId) db().prepare("DELETE FROM document_chunks WHERE document_id = ?").run(documentId);
  else db().prepare("DELETE FROM document_chunks").run();
}

function stats() {
  const row = db().prepare("SELECT count(*) chunks, sum(CAST(token_count AS INTEGER)) tokens FROM document_chunks").get();
  return { chunks: row.chunks || 0, tokens: row.tokens || 0 };
}

module.exports = {
  queryTerms,
  STOPWORDS,
  chunkDocument,
  indexDocument,
  indexAll,
  search,
  getChunk,
  clear,
  stats,
  matchExpression,
  MAX_CHUNK_TOKENS,
  MAX_SNIPPETS,
};
