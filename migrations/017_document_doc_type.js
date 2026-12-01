// ============================================================================
// 017_document_doc_type — stop copying the schema, and discover it instead.
//
// The vocabulary has been widened three times (008, 009, and the .sql version of
// this file) because `documents.doc_type` carried a second copy of a list that
// lives in code (`documents/extract.js` DOC_TYPES). Every one of those rebuilds
// was also a hand-written copy of the table, and each copy was wrong:
//
//   · 009 dropped nothing, but the .sql version of 017 forgot `tags`, which 010
//     had added — every House Secretary tag would have been lost;
//   · it also parked only five children, while `hs_register`, `work_orders`,
//     `operation_bookings` and `mail_attachments` also reference `documents`, so
//     the DROP failed on a live database with real rows.
//
// PRAGMA foreign_keys cannot be turned off inside the transaction the runner uses,
// so a hand-written rebuild is the wrong instrument. This migration:
//
//   1. reads the CURRENT DDL and rewrites only the doc_type CHECK;
//   2. parks EVERY table that has a foreign key to `documents`, discovered;
//   3. copies every COLUMN the table currently has, discovered;
//   4. puts the indexes and triggers back from their own stored SQL.
//
// Nothing is typed twice, so nothing can be forgotten.
// ============================================================================

const TABLE = "documents";
const NEW = "documents_rebuild";

/** Every table with a foreign key pointing at `documents`. */
function childTables(pat) {
  const tables = pat
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((r) => r.name)
    .filter((t) => t !== TABLE && t !== NEW && !t.startsWith("_park_"));

  return tables.filter((t) => {
    try {
      return pat.prepare(`PRAGMA foreign_key_list(${t})`).all().some((fk) => fk.table === TABLE);
    } catch (_) {
      return false;
    }
  });
}

function apply(pat) {
  // Deleting a parent row while a grandchild still points at it fails immediately
  // under RESTRICT, and parking in dependency order is another hand-written list
  // waiting to be wrong. `defer_foreign_keys` moves every check to the end of the
  // transaction, where the tables have been restored and the invariants hold.
  pat.pragma("defer_foreign_keys = ON");

  const ddl = pat.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(TABLE).sql;

  // Only the enum changes. The format guard keeps the constraint useful without
  // keeping a second copy of the vocabulary.
  const rewritten = ddl.replace(
    /doc_type\s+IN\s*\([\s\S]*?\)\s*\)/i,
    "length(doc_type) BETWEEN 1 AND 40 AND doc_type NOT GLOB '* *')"
  );
  if (rewritten === ddl) throw new Error("017: documents.doc_type no longer has an enum to remove");
  const newDdl = rewritten.replace(/CREATE\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?["'`]?documents["'`]?/i, `CREATE TABLE ${NEW}`);

  const columns = pat.prepare(`PRAGMA table_info(${TABLE})`).all().map((c) => c.name);
  const indexes = pat.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(TABLE);
  const triggers = pat.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?").all(TABLE);

  // --- park the children ---------------------------------------------------
  const children = childTables(pat);
  for (const child of children) {
    pat.exec(`CREATE TEMP TABLE _park_${child} AS SELECT * FROM ${child}`);
    pat.exec(`DELETE FROM ${child}`);
  }

  for (const t of triggers) pat.exec(`DROP TRIGGER IF EXISTS ${t.name}`);

  // --- rebuild -------------------------------------------------------------
  pat.exec(newDdl);
  const list = columns.map((c) => `"${c}"`).join(", ");
  pat.exec(`INSERT INTO ${NEW} (${list}) SELECT ${list} FROM ${TABLE}`);
  pat.exec(`DROP TABLE ${TABLE}`);
  pat.exec(`ALTER TABLE ${NEW} RENAME TO ${TABLE}`);

  for (const idx of indexes) pat.exec(idx.sql);
  for (const t of triggers) pat.exec(t.sql);

  // --- restore the children ------------------------------------------------
  for (const child of children) {
    const childCols = pat.prepare(`PRAGMA table_info(${child})`).all().map((c) => `"${c.name}"`).join(", ");
    pat.exec(`INSERT INTO ${child} (${childCols}) SELECT ${childCols} FROM _park_${child}`);
    pat.exec(`DROP TABLE _park_${child}`);
  }
}

module.exports = { apply, childTables };
