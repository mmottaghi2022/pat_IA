// ============================================================================
// The document-type vocabulary lives in three places, and they must agree.
//
//   1. `documents/extract.js`  DOC_TYPES       — what a document may DECLARE
//   2. `documents/xdocs.js`    SOURCE_BINDINGS — which Xdoc it can become
//   3. migrations              documents.doc_type CHECK — what may be STORED
//
// Every widening so far (008, 009, 017) was discovered the hard way: a document
// whose declared type passed the classifier and then failed the constraint at
// insert time. The document was ingested, classified, and rejected itself — the
// worst possible moment to learn about a vocabulary mismatch.
//
// These tests read the live schema rather than a copy of it, so the guard is on
// the artefact that actually matters.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");

const pat = helpers.freshDb();
pat.pragma("foreign_keys = ON");
documents.configure({ pat });
documents.setup({ pat, migrate: true, watch: false });

test("documents.doc_type is not an enum any more", () => {
  // The enum was widened three times because it was a second copy of a list that
  // lives in code. The constraint now guards FORMAT only, so adding a document
  // type is a one-place change and cannot fail at insert time.
  const sql = pat.prepare("SELECT sql FROM sqlite_master WHERE name = 'documents'").get().sql;
  assert.doesNotMatch(sql, /doc_type\s+IN\s*\(/i, "the enum is back — the vocabulary has a second home again");
  assert.match(sql, /length\(doc_type\)/, "the format guard is missing");

  // A type the classifier has never heard of is still storable: that is the point.
  pat
    .prepare("INSERT INTO documents (document_id, original_filename, stored_name, mime_type, size_bytes, sha256, doc_type) VALUES (?,?,?,?,?,?,?)")
    .run("vocab-probe", "probe.pdf", "vocab-probe.pdf", "application/pdf", 1, "sha-vocab-probe", "a_type_added_later");
  assert.equal(pat.prepare("SELECT doc_type FROM documents WHERE document_id = 'vocab-probe'").get().doc_type, "a_type_added_later");
  // A space in the type is a data error, and the guard still catches that.
  assert.throws(
    () =>
      pat
        .prepare("INSERT INTO documents (document_id, original_filename, stored_name, mime_type, size_bytes, sha256, doc_type) VALUES (?,?,?,?,?,?,?)")
        .run("vocab-probe-2", "probe2.pdf", "vocab-probe-2.pdf", "application/pdf", 1, "sha-vocab-probe-2", "two words"),
    /CHECK constraint failed/
  );
});

test("every declared document type binds to an Xdoc", () => {
  for (const type of documents.extract.DOC_TYPES) {
    if (type === "unknown") continue;
    const bound = documents.xdocs.classify({ document_type: type });
    assert.ok(bound.length > 0, `a ${type} document binds to no Xdoc type — it can be ingested and then do nothing`);
  }
});

test("the movement types bind to movements, not to invoices", () => {
  // The failure this guards: read as a "receipt", a material issue booked stock IN.
  assert.deepEqual(documents.xdocs.classify({ document_type: "material_issue" }), ["WRDOC.ISSUE"]);
  assert.deepEqual(documents.xdocs.classify({ document_type: "production_receipt" }), ["WRDOC.PROD_RCV"]);
  assert.deepEqual(documents.xdocs.classify({ document_type: "shipping_note" }), ["WRDOC.SHIP"]);
  assert.deepEqual(documents.xdocs.classify({ document_type: "transfer_note" }), ["WRDOC.TRANSFER"]);
  assert.deepEqual(documents.xdocs.classify({ document_type: "stock_adjustment" }), ["WRDOC.ADJUST"]);
  assert.deepEqual(documents.xdocs.classify({ document_type: "stock_count" }), ["XDOC.STOCK_COUNT"]);
  for (const type of ["material_issue", "production_receipt", "shipping_note", "transfer_note", "stock_adjustment"]) {
    for (const code of documents.xdocs.classify({ document_type: type })) {
      assert.equal(documents.xdocs.get(code).family, "warehouse", `${type} → ${code} must be a warehouse movement`);
    }
  }
});

test("the 017 rebuild survives a database that already has children and grandchildren", () => {
  // The .sql version of this migration parked five children and missed four —
  // including `hs_register` with real rows — and the DROP failed on a live
  // database while passing on every empty test one. So this test builds a database
  // at 016, fills it, and then upgrades it.
  const fs = require("fs");
  const path = require("path");
  const Database = require("better-sqlite3");
  const { runMigrations } = require("../migrations");

  const db2 = new Database(":memory:");
  db2.pragma("foreign_keys = ON");
  const dir = path.join(__dirname, "..", "migrations");
  for (const f of fs.readdirSync(dir).filter((x) => /^\d+_.*\.sql$/.test(x)).sort()) {
    if (parseInt(f.split("_")[0], 10) > 16) continue;
    db2.exec(fs.readFileSync(path.join(dir, f), "utf8"));
    db2.pragma(`user_version = ${parseInt(f.split("_")[0], 10)}`);
  }

  // A document with a receipt, a work order (grandchild of nothing, but a child
  // of documents), a booking (which references the work order) and a House
  // Secretary register entry.
  db2
    .prepare("INSERT INTO documents (document_id, original_filename, stored_name, mime_type, size_bytes, sha256, doc_type) VALUES (?,?,?,?,?,?,?)")
    .run("doc-live", "a.pdf", "doc-live.pdf", "application/pdf", 10, "sha-doc-live", "goods_receipt");
  db2.prepare("INSERT INTO document_extractions (extraction_id, document_id, extractor, extractor_version, document_type, payload) VALUES (?,?,?,?,?,?)").run("ex-1", "doc-live", "h", "1", "goods_receipt", "{}");
  db2.prepare("INSERT INTO work_centers (code, name) VALUES (?,?)").run("LASER-01", "Laser cut");
  db2.prepare("INSERT INTO work_orders (work_order_id, item_id, quantity_planned) VALUES (?,?,?)").run("WO-1", "item-1", "10");
  db2.prepare("INSERT INTO operation_bookings (booking_id, work_order_id, work_center_code, booking_date) VALUES (?,?,?,?)").run("bk-1", "WO-1", "LASER-01", "2026-03-01");
  db2
    .prepare(
      `INSERT INTO hs_register (hs_id, corridor, id_date, seq, from_code, to_code, place_code, subject, state, document_id, tags)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`
    )
    .run("IN-TEST-20260304-001-AA", "in", "20260304", 1, "ACME-CEO", "FIN-PN", "mail", "invoice", "stored", "doc-live", "{}");

  const before = {
    documents: db2.prepare("SELECT count(*) c FROM documents").get().c,
    extractions: db2.prepare("SELECT count(*) c FROM document_extractions").get().c,
    bookings: db2.prepare("SELECT count(*) c FROM operation_bookings").get().c,
    register: db2.prepare("SELECT count(*) c FROM hs_register").get().c,
    tags: db2.prepare("SELECT tags FROM documents WHERE document_id = 'doc-live'").get().tags,
  };

  const result = runMigrations(db2);
  assert.ok(result.applied.includes("017_document_doc_type.js"), "017 did not run");

  assert.deepEqual(
    {
      documents: db2.prepare("SELECT count(*) c FROM documents").get().c,
      extractions: db2.prepare("SELECT count(*) c FROM document_extractions").get().c,
      bookings: db2.prepare("SELECT count(*) c FROM operation_bookings").get().c,
      register: db2.prepare("SELECT count(*) c FROM hs_register").get().c,
      tags: db2.prepare("SELECT tags FROM documents WHERE document_id = 'doc-live'").get().tags,
    },
    before,
    "the rebuild must not lose a row, a child or a tag"
  );
  assert.deepEqual(db2.prepare("PRAGMA foreign_key_check").all(), [], "the rebuild must not leave dangling references");
  assert.equal(db2.prepare("SELECT doc_type FROM documents WHERE document_id = 'doc-live'").get().doc_type, "goods_receipt");
});

test("the rebuild carried every column, including the ones added after 009", () => {
  // 017 was derived from 009's definition, and `tags` arrived in 010. A rebuild
  // that misses a column drops it silently — this one would have dropped every
  // House Secretary tag on every document.
  const cols = pat.prepare("PRAGMA table_info(documents)").all().map((c) => c.name);
  for (const col of ["owner_type", "owner_id", "retention_policy", "retention_until", "immutable_at", "tags"]) {
    assert.ok(cols.includes(col), `documents.${col} was lost in a rebuild`);
  }
});

test("the rebuilt documents table kept its evidence guards and its children", () => {
  // 017 rebuilt the table to widen the CHECK. Three migrations have now done that
  // dance, and each one has to put the guards back or evidence becomes editable.
  const triggers = pat.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'documents'").all().map((r) => r.name);
  assert.ok(triggers.includes("documents_evidence_immutable"), "document evidence must stay immutable");
  assert.ok(triggers.includes("documents_no_delete"), "documents must stay undeletable");

  const children = ["document_artifacts", "document_extractions", "document_validations", "document_reviews", "document_actions"];
  for (const child of children) {
    assert.ok(pat.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(child), `${child} disappeared in the rebuild`);
    const fk = pat.prepare(`PRAGMA foreign_key_list(${child})`).all().find((r) => r.table === "documents");
    assert.ok(fk, `${child} lost its foreign key to documents`);
    assert.equal(fk.on_delete, "RESTRICT", `${child} must not cascade a document delete`);
  }

  // The indexes come back too: a rebuilt table without them is a silent slowdown.
  const indexes = pat.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'documents'").all().map((r) => r.name);
  for (const idx of ["idx_documents_status", "idx_documents_type", "idx_documents_owner", "idx_documents_retention"]) {
    assert.ok(indexes.includes(idx), `${idx} was not recreated after the rebuild`);
  }
});
