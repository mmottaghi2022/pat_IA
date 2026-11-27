// ============================================================================
// House secretary (design: documents/house_secretary.md, decisions 1–7).
//
// The tests are about the INVARIANTS, because that is what the module is for:
//   1. the ID is immutable and the Xdoc is a tag
//   3. sequence per corridor per day, gap-free
//   5. places are append-only
//   6. a delivery carries a COPY with its own checksum
//   7. every document triggers a workflow, and closes only when it finishes
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const helpers = require("./helpers");
const ROOT = helpers.setupEnv();

const documents = require("../documents");
const hs = documents.houseSecretary;

const pat = helpers.freshDb();
pat.pragma("foreign_keys = ON");
documents.setup({ pat, migrate: true, watch: false });

// server.js creates these; a bare test DB needs them
pat.exec(`
  CREATE TABLE IF NOT EXISTS persons (person_id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT, dept TEXT);
  CREATE TABLE IF NOT EXISTS objects (object_id TEXT PRIMARY KEY, name TEXT, object_type TEXT, sku TEXT, promotion_status TEXT);
`);
for (const [n, r] of [["Alex Morgan", "ceo"], ["Priya Nair", "accounting"], ["Ink", "hil"]]) {
  pat.prepare("INSERT OR IGNORE INTO persons (person_id, name, role) VALUES (?,?,?)").run(`${n}-id`, n, r);
}
pat.exec(`
  CREATE TABLE IF NOT EXISTS workflow_instances (
    instance_id TEXT PRIMARY KEY, skill_id TEXT REFERENCES skills(skill_id), status TEXT DEFAULT 'active',
    current_step INTEGER DEFAULT 1, total_steps INTEGER DEFAULT 0, context TEXT, created_by TEXT,
    assigned_to TEXT, linked_operation_id TEXT, created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')), steps TEXT DEFAULT '[]'
  );
`);
pat.prepare("CREATE TABLE IF NOT EXISTS skills (skill_id TEXT PRIMARY KEY, name TEXT, description TEXT, version INTEGER DEFAULT 1, status TEXT DEFAULT 'proposed', steps TEXT DEFAULT '[]', tags TEXT, created_by TEXT, approved_by TEXT, created_at TEXT, updated_at TEXT)").run();
pat.prepare("INSERT OR IGNORE INTO skills (skill_id, name, version, status) VALUES (?,?,1,'approved')").run("skill-custody", "Document Custody");

const PDF = fs.readFileSync(path.join(__dirname, "fixtures", "invoice-clean.pdf"));

// --- seeding ---------------------------------------------------------------
test("the secretary seeds places and a default custody workflow", () => {
  const seeded = hs.seed(pat);
  assert.ok(seeded.places >= 4);
  assert.equal(seeded.workflows, 1);
  assert.ok(hs.places().some((p) => p.place_code === "HQ"));
});

// --- the ID (decision 1 + 3) ----------------------------------------------
test("an inbound ID reads from → to → when", () => {
  const id = hs.allocateId({ corridor: "in", from: "Acme Metals", to: "CEO" });
  assert.match(id.hs_id, /^IN-ACME-CEO-\d{8}-001-[0-9A-F]{2}$/);
});

test("an outbound ID reads department → person → when", () => {
  const id = hs.allocateId({ corridor: "out", createdByDepartment: "Finance", createdByPerson: "Priya Nair" });
  assert.match(id.hs_id, /^OUT-FIN-PN-\d{8}-\d{3}-[0-9A-F]{2}$/);
});

test("the sequence is per corridor per day and never reused", () => {
  const a = hs.allocateId({ corridor: "in", from: "Acme", to: "FIN" });
  const b = hs.allocateId({ corridor: "in", from: "Acme", to: "FIN" });
  const o = hs.allocateId({ corridor: "internal", from: "WH", to: "PROC" });
  assert.equal(b.seq, a.seq + 1, "same corridor, same day: +1");
  assert.equal(o.seq, 1, "a different corridor starts its own sequence");
  assert.notEqual(a.hs_id, b.hs_id);
});

test("the checksum detects a mistyped ID", () => {
  const id = hs.allocateId({ corridor: "in", from: "Acme", to: "CEO" });
  const [body, sum] = [id.hs_id.slice(0, -3), id.hs_id.slice(-2)];
  assert.equal(hs.checksum(body), sum);
  assert.notEqual(hs.checksum(body.replace("ACME", "ACMK")), sum, "a transcription error is detectable");
});

test("addresses resolve against the org chart, and default to the company", () => {
  assert.deepEqual(
    (() => { const a = hs.classifyAddress("CEO"); return [a.token, a.assignee]; })(),
    ["CEO", "Alex Morgan"]
  );
  assert.equal(hs.classifyAddress("FIN").assignee, "Priya Nair");
  assert.equal(hs.classifyAddress("Priya Nair").person, "Priya Nair");
  const unknown = hs.classifyAddress("Somebody Else");
  assert.equal(unknown.token, "PAT");
  assert.equal(unknown.company, "PAT");
});

// --- places (decision 5) ---------------------------------------------------
test("renaming a place appends a row instead of updating one", () => {
  const before = pat.prepare("SELECT count(*) c FROM hs_places").get().c;
  hs.renamePlace("DOCK", "Receiving dock (north)");
  const after = pat.prepare("SELECT count(*) c FROM hs_places").get().c;
  assert.equal(after, before + 1, "a new row, not an update");
  assert.ok(pat.prepare("SELECT 1 FROM hs_places WHERE place_code='DOCK' AND valid_to IS NOT NULL").get(), "the old row is closed");
  assert.equal(hs.places().find((p) => p.place_code === "DOCK").name, "Receiving dock (north)");
});

// --- inbound ---------------------------------------------------------------
test("an inbound document is stored through the same harness and triggers a workflow", async () => {
  const r = await hs.receive({ buffer: PDF, filename: "acme-invoice.pdf", mime: "application/pdf", from: "Acme Metals", to: "CEO", subject: "March invoice" });

  assert.match(r.hs_id, /^IN-ACME-CEO-/);
  assert.equal(r.state, "stored");
  assert.ok(r.workflow_instance_id, "every document triggers a workflow (decision 7)");
  assert.equal(r.address.assignee, "Alex Morgan");

  const row = hs.get(r.hs_id);
  assert.equal(row.document_id, r.document_id);
  assert.equal(row.checksum, pat.prepare("SELECT sha256 FROM documents WHERE document_id = ?").get(r.document_id).sha256, "the register checksum matches the evidence");

  const events = hs.trace(r.hs_id).map((t) => t.event);
  for (const e of ["received", "id_allocated", "address_resolved", "workflow_opened"]) assert.ok(events.includes(e), e);

  const wf = pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(r.workflow_instance_id);
  assert.equal(wf.status, "active");
  assert.equal(wf.assigned_to, "Alex Morgan");
});

test("the same bytes arriving twice produce two receipts but one document", async () => {
  const a = await hs.receive({ buffer: PDF, filename: "again.pdf", mime: "application/pdf", from: "Acme Metals", to: "FIN" });
  const b = await hs.receive({ buffer: PDF, filename: "again.pdf", mime: "application/pdf", from: "Acme Metals", to: "FIN" });
  assert.notEqual(a.hs_id, b.hs_id, "each arrival gets its own receipt identity");
  assert.equal(a.document_id, b.document_id, "but the evidence is deduplicated by sha256");
});

// --- outbound --------------------------------------------------------------
test("an outgoing document without department, person or place is refused", () => {
  assert.throws(() => hs.registerOutgoing({ department: "Finance", person: "Priya Nair", subject: "x" }), /require: place/);
  assert.throws(() => hs.registerOutgoing({ person: "Priya Nair", subject: "x", place: "HQ" }), /department/);
  assert.throws(() => hs.registerOutgoing({ department: "Finance", subject: "x", place: "HQ" }), /person/);
});

test("a complete outgoing document registers with its author and place", () => {
  const r = hs.registerOutgoing({ department: "Finance", person: "Priya Nair", subject: "Statement to Nordwind", place: "HQ", to: "Nordwind Mobility" });
  assert.match(r.hs_id, /^OUT-FIN-PN-/);
  const row = hs.get(r.hs_id);
  assert.equal(row.created_by_person, "Priya Nair");
  assert.equal(row.created_by_department, "Finance");
  assert.equal(row.place_code, "HQ");
  assert.ok(hs.trace(r.hs_id).some((t) => t.event === "registered_outgoing"));
});

// --- routing ---------------------------------------------------------------
test("forwarding requires a recipient and a reason, and records both", async () => {
  const { hs_id } = await hs.receive({ buffer: PDF, filename: "f.pdf", mime: "application/pdf", from: "Meridian", to: "PAT" });

  assert.throws(() => hs.forward(hs_id, { to: "Procurement" }), /reason/);
  assert.throws(() => hs.forward(hs_id, { reason: "no PO match" }), /recipient/);

  const row = hs.forward(hs_id, { to: "Procurement", reason: "no PO match", actor: "hs", ruleId: "R-6", ruleVersion: 2 });
  assert.equal(row.state, "forwarded");
  assert.equal(row.assignee, "Procurement");

  const ev = hs.trace(hs_id).find((t) => t.event === "forwarded");
  assert.equal(ev.rule_id, "R-6");
  assert.equal(ev.rule_version, 2, "the rule version that decided is recorded");
  assert.deepEqual(ev.detail, { to: "Procurement", reason: "no PO match" });
});

// --- tagging (decision 1) --------------------------------------------------
test("linking an Xdoc TAGS the register and the document; the ID never changes", async () => {
  const { hs_id, document_id } = await hs.receive({ buffer: PDF, filename: "t.pdf", mime: "application/pdf", from: "Acme", to: "FIN" });
  const before = hs.get(hs_id).hs_id;

  const row = hs.linkXdoc(hs_id, { xdocType: "ADOC.PUR.INVOICE", xdocNumber: "AP-INV-2026-0007" });
  assert.equal(row.hs_id, before, "the ID is immutable");
  assert.equal(row.tags.xdoc, "ADOC.PUR.INVOICE");
  assert.equal(row.tags.xdoc_no, "AP-INV-2026-0007");
  assert.equal(row.tags.tag_version, 1);

  // The attachment section is tagged too — same tagging model as every object.
  const docTags = JSON.parse(pat.prepare("SELECT tags FROM documents WHERE document_id = ?").get(document_id).tags);
  assert.equal(docTags.hs_id, hs_id);
  assert.equal(docTags.xdoc, "ADOC.PUR.INVOICE");

  // Re-tagging is additive and versioned, not destructive.
  const retagged = hs.linkXdoc(hs_id, { xdocType: "ADOC.PUR.DEBIT_NOTE", xdocNumber: "AP-DN-1" });
  assert.equal(retagged.tags.tag_version, 2);
  const tags = hs.trace(hs_id).filter((t) => t.event === "xdoc_tagged");
  assert.equal(tags.length, 2, "both tag events survive");
  assert.equal(tags[0].detail.tag_version, 1);
});

test("an unknown Xdoc type cannot be tagged", async () => {
  const { hs_id } = await hs.receive({ buffer: PDF, filename: "u.pdf", mime: "application/pdf", from: "Acme", to: "FIN" });
  assert.throws(() => hs.linkXdoc(hs_id, { xdocType: "ADOC.NOPE" }), /unknown xdoc type/);
});

// --- delivery (decision 6) -------------------------------------------------
test("a delivery carries a copy of the original with its own checksum", async () => {
  const { hs_id, document_id } = await hs.receive({ buffer: PDF, filename: "d.pdf", mime: "application/pdf", from: "Acme", to: "FIN" });

  const d = hs.deliver(hs_id, { recipient: "Priya Nair", xdocPayload: { total: "1000.00" } });
  assert.equal(d.recipient, "Priya Nair");
  assert.equal(d.copy_sha256, pat.prepare("SELECT sha256 FROM documents WHERE document_id = ?").get(document_id).sha256, "the copy hash equals the evidence hash");

  const copyAbs = path.join(ROOT.documentsRoot, d.copy_path);
  assert.ok(fs.existsSync(copyAbs), "the copy exists on disk");
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(copyAbs)).digest("hex"), d.copy_sha256);

  const row = hs.get(hs_id);
  assert.equal(row.deliveries.length, 1);
  assert.ok(row.deliveries[0].trace_hash, "the chain head at hand-off is recorded");
  assert.ok(hs.trace(hs_id).some((t) => t.event === "delivered"));
});

test("an entry with no stored document cannot be delivered", () => {
  const out = hs.registerOutgoing({ department: "Finance", person: "Priya Nair", subject: "letter", place: "HQ" });
  assert.throws(() => hs.deliver(out.hs_id, { recipient: "X" }), /no stored document/);
});

// --- closure (decision 7) --------------------------------------------------
test("a document closes only when its workflow finishes", async () => {
  const { hs_id, workflow_instance_id } = await hs.receive({ buffer: PDF, filename: "c.pdf", mime: "application/pdf", from: "Acme", to: "CEO" });
  assert.equal(hs.get(hs_id).state, "stored");

  const closed = hs.closeOnWorkflow(hs_id, { instanceId: workflow_instance_id, actor: "Alex Morgan" });
  assert.equal(closed.state, "closed");
  assert.equal(pat.prepare("SELECT status FROM workflow_instances WHERE instance_id = ?").get(workflow_instance_id).status, "completed");
  assert.ok(hs.trace(hs_id).some((t) => t.event === "closed"));
});

// --- trace -----------------------------------------------------------------
test("the trace is hash-chained and append-only", async () => {
  const { hs_id } = await hs.receive({ buffer: PDF, filename: "h.pdf", mime: "application/pdf", from: "Acme", to: "FIN" });
  hs.forward(hs_id, { to: "Finance", reason: "amount above threshold" });
  hs.linkXdoc(hs_id, { xdocType: "ADOC.PUR.INVOICE" });

  const chain = hs.verifyChain();
  assert.equal(chain.ok, true, JSON.stringify(chain));
  assert.ok(chain.count >= 8);

  assert.throws(() => pat.prepare("UPDATE hs_trace SET actor = 'someone'").run(), /append-only/);
  assert.throws(() => pat.prepare("DELETE FROM hs_trace").run(), /append-only/);
});

test("the registry lists entries by corridor and state", async () => {
  const inbound = hs.list({ corridor: "in" });
  const outbound = hs.list({ corridor: "out" });
  assert.ok(inbound.length > 0);
  assert.ok(outbound.length > 0);
  assert.ok(inbound.every((r) => r.corridor === "in"));

  const closed = hs.list({ state: "closed" });
  assert.ok(closed.every((r) => r.state === "closed"));
});

test("records can never be deleted — evidence, not convenience", () => {
  const any = hs.list()[0];
  assert.ok(any, "there is at least one register entry");
  // documents already refuse DELETE; the register must too, via its FK
  assert.throws(() => pat.prepare("DELETE FROM documents WHERE document_id = ?").run(any.document_id), /never deleted/);
});
