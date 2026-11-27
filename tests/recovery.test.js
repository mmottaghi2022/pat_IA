// ============================================================================
// Crash recovery (Slice A0): a document that entered the system must never be
// silently stranded — not queued forever, not stuck 'converting' because the
// process that owned it died, not lost mid-upload.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");
const pipeline = documents.pipeline;
const { db } = documents;

const pdf = fs.readFileSync(path.join(__dirname, "fixtures", "invoice-clean.pdf"));

let fake;

test.before(async () => {
  fake = await helpers.startFakeDocling();
  documents.setup({ pat: helpers.freshDb(), migrate: true, watch: false });
  documents.configure({ config: { doclingUrl: fake.url, doclingTimeoutMs: 5000, doclingPollMs: 10, maxAttempts: 1 } });
  documents.docling._resetProbe();
});

test.after(async () => {
  pipeline.shutdown();
  await fake.close();
});

/** Accept a document without letting the worker process it (simulates a crash). */
async function crashAfterAccept(filename = "invoice-clean.pdf") {
  pipeline.shutdown(); // enqueue() becomes a no-op
  const { document: doc } = await pipeline.accept(pdf, { filename, mime: "application/pdf" }, { uploadedBy: "crash-test" });
  pipeline.resume();
  return doc.document_id;
}

test("a document queued when the process died is converted on the next boot", async () => {
  const id = await crashAfterAccept();
  assert.equal(pipeline.getDocument(id).status, "queued", "stranded as expected");

  const recovery = pipeline.resumeQueued({ actor: "boot-test" });
  assert.ok(recovery.queued >= 1);
  await pipeline.drain();

  const doc = pipeline.getDocument(id);
  assert.ok(["needs_review", "validated"].includes(doc.status), `expected recovery to convert, got ${doc.status}`);

  // A merely 'queued' document is not damaged — restarting the worker is the
  // whole fix, so no reap/recover event should be written for it.
  const events = documents.audit.forDocument(id).map((e) => e.event);
  assert.ok(events.includes("conversion_completed"), JSON.stringify(events));
  assert.ok(!events.includes("conversion_reaped"), "nothing was stale, so nothing should be reaped");
});

test("a conversion abandoned mid-flight is requeued and finished", async () => {
  const id = await crashAfterAccept("abandoned.pdf");

  // Simulate: process marked it 'converting' and then died, long ago.
  db().prepare("UPDATE documents SET status = 'converting', updated_at = datetime('now','-2 hours') WHERE document_id = ?").run(id);

  const recovery = pipeline.resumeQueued({ actor: "boot-test" });
  assert.ok(recovery.requeued >= 1);
  assert.ok(recovery.stranded.some((s) => s.document_id === id && s.recovered === "queued"));

  await pipeline.drain();
  assert.ok(["needs_review", "validated"].includes(pipeline.getDocument(id).status));
  assert.ok(documents.audit.forDocument(id).some((e) => e.event === "conversion_reaped"));
});

test("a conversion that is genuinely in flight is not reaped", async () => {
  const id = await crashAfterAccept("in-flight.pdf");
  db().prepare("UPDATE documents SET status = 'converting', updated_at = datetime('now') WHERE document_id = ?").run(id);

  pipeline.resumeQueued({ actor: "boot-test" });
  assert.equal(pipeline.getDocument(id).status, "converting", "a fresh conversion must be left alone");

  // Clean up so later tests aren't affected.
  db().prepare("UPDATE documents SET status = 'queued' WHERE document_id = ?").run(id);
  await pipeline.drain();
});

test("an upload interrupted before its original was registered fails loudly", async () => {
  const id = "11111111-2222-3333-4444-555555555555";
  db()
    .prepare(
      `INSERT INTO documents (document_id, status, original_filename, stored_name, mime_type, size_bytes, sha256, doc_type)
       VALUES (?,?,?,?,?,?,?,?)`
    )
    .run(id, "uploaded", "ghost.pdf", "ghost.pdf", "application/pdf", 10, "g".repeat(64), "unknown");

  const recovery = pipeline.resumeQueued({ actor: "boot-test" });
  const doc = pipeline.getDocument(id);
  assert.equal(doc.status, "failed");
  assert.match(doc.error, /UPLOAD_INTERRUPTED/);
  assert.ok(recovery.interrupted >= 1);

  const open = pipeline.reviews(id, { openOnly: true });
  assert.equal(open[0].code, "UPLOAD_INTERRUPTED");
  assert.equal(open[0].severity, "blocking");
});

test("recovery is idempotent — a second call changes nothing", async () => {
  await pipeline.drain();
  const before = db().prepare("SELECT document_id, status FROM documents ORDER BY document_id").all();
  const second = pipeline.resumeQueued({ actor: "boot-test" });
  const after = db().prepare("SELECT document_id, status FROM documents ORDER BY document_id").all();
  assert.deepEqual(after, before);
  assert.equal(second.requeued, 0);
  assert.equal(second.interrupted, 0);
});

test("setup() reports recovery in its return value", async () => {
  const result = documents.setup({ pat: helpers.freshDb(), migrate: true, watch: false });
  assert.ok(result.recovery, "setup must surface recovery state to the caller");
  assert.equal(typeof result.recovery.requeued, "number");
  // A fresh DB has nothing to recover.
  assert.equal(result.recovery.requeued, 0);
});

test("a queued document with no original artifact fails cleanly instead of throwing", async () => {
  const id = "99999999-8888-7777-6666-555555555555";
  db()
    .prepare(
      `INSERT INTO documents (document_id, status, original_filename, stored_name, mime_type, size_bytes, sha256)
       VALUES (?,?,?,?,?,?,?)`
    )
    .run(id, "queued", "no-original.pdf", "no-original.pdf", "application/pdf", 1, "n".repeat(64));

  await pipeline.drain();

  const doc = pipeline.getDocument(id);
  assert.equal(doc.status, "failed");
  assert.match(doc.error, /UPLOAD_INTERRUPTED/);
  assert.equal(pipeline.reviews(id, { openOnly: true })[0].code, "UPLOAD_INTERRUPTED");
});
