// ============================================================================
// tests/agent-reply.test.js — the reply must survive a missing object, a missing workflow, a failing kernel
// call and a failing model. Creation is attempted; the reply is never blocked.
// ============================================================================
const test = require("node:test");
const assert = require("node:assert");
const Database = require("better-sqlite3");
const { replyTo, identifiersIn } = require("../documents/agent-reply.js");
const diag = require("../documents/diagnostics.js");

function db() {
  const d = new Database(":memory:");
  d.exec(`CREATE TABLE objects (object_id TEXT PRIMARY KEY, name TEXT, object_type TEXT, sku TEXT, promotion_status TEXT);
          CREATE TABLE workflow_instances (instance_id TEXT PRIMARY KEY, status TEXT, current_step INTEGER, context TEXT, created_at TEXT DEFAULT (datetime('now')));
          CREATE TABLE skills (skill_id TEXT PRIMARY KEY, name TEXT);`);
  d.prepare("INSERT INTO skills VALUES ('s1','Purchase Procedure')").run();
  diag.ensure(d);
  return d;
}
const chatOk = async () => JSON.stringify({ reply: "INV-1001 is matched to its PO; the GRN is missing.", used_evidence: [], created: ["object INV-1001"], uncertain: false });

test("identifiers are found in prose", () => {
  assert.deepEqual(identifiersIn("please check INV-1001 and PO-ACME-1001"), ["INV-1001", "PO-ACME-1001"]);
});

test("a missing object and workflow are created, and the reply still happens", async () => {
  const pat = db(); const calls = [];
  const callTool = async (name, args) => { calls.push({ name, args }); return { success: true, result: { id: "x" } }; };
  const r = await replyTo({ pat, text: "Please look at INV-1001 for me.", chat: chatOk, callTool });
  assert.deepEqual(calls.map((c) => c.name), ["create_object", "start_workflow"]);
  assert.equal(r.created.length, 2);
  assert.match(r.reply, /INV-1001/);
  assert.equal(r.hil, null);
});

test("creation failure does NOT block the reply and is routed to HIL", async () => {
  const pat = db();
  const callTool = async (name) => ({ success: false, code: "UNAUTHORISED", error: `${name} refused` });
  const r = await replyTo({ pat, text: "Check INV-2002 please.", chat: chatOk, callTool });
  assert.ok(r.reply && r.reply.length > 10, "the reply exists even though creation failed");
  assert.equal(r.errors.length, 2);
  assert.ok(r.hil, "creation failure must create a HIL case");
  assert.equal(pat.prepare("SELECT count(*) n FROM document_failures").get().n, 1);
});

test("a throwing kernel tool is caught, not propagated", async () => {
  const pat = db();
  const callTool = async () => { throw new Error("kernel unreachable"); };
  const r = await replyTo({ pat, text: "Check INV-3003", chat: chatOk, callTool });
  assert.equal(r.errors.length, 2);
  assert.match(r.errors[0].error, /kernel unreachable/);
  assert.ok(r.reply);
});

test("an existing object and workflow are not re-created", async () => {
  const pat = db();
  pat.prepare("INSERT INTO objects VALUES ('o1','INV-4004','document','INV-4004','active')").run();
  pat.prepare("INSERT INTO workflow_instances (instance_id,status,current_step,context) VALUES ('w1','running',1,?)").run(JSON.stringify({ reference: "INV-4004" }));
  const calls = [];
  const r = await replyTo({ pat, text: "What about INV-4004?", chat: chatOk, callTool: async (n, a) => { calls.push(n); return { success: true }; } });
  assert.deepEqual(calls, [], "nothing to create");
  assert.equal(r.created.length, 0);
});

test("a malformed model answer still yields a usable reply", async () => {
  const pat = db();
  const r = await replyTo({ pat, text: "Check INV-5005", chat: async () => "Sure, looks fine to me.", callTool: async () => ({ success: true }) });
  assert.ok(r.reply && r.reply.length > 0);
  assert.match(r.reply_error, /unparseable/);
});

test("no model at all still yields an honest reply", async () => {
  const pat = db();
  const r = await replyTo({ pat, text: "Check INV-6006", callTool: async () => ({ success: true }) });
  assert.match(r.reply, /created|human reviewer/);
  assert.match(r.reply_error, /no chat function/);
  assert.equal(r.uncertain, true);
});

// --- duplicate-workflow check: Pat must not start a second workflow; HIL decides duplication -------------
test("related workflows are listed and nothing is created while they exist", async () => {
  const pat = db();
  pat.prepare("INSERT INTO workflow_instances (instance_id,status,current_step,context) VALUES ('w-existing','running',2,?)").run(JSON.stringify({ reference: "INV-7777" }));
  const calls = [];
  const r = await replyTo({ pat, text: "Start a workflow for INV-7777", chat: chatOk, callTool: async (n) => { calls.push(n); return { success: true }; } });
  assert.equal(calls.includes("start_workflow"), false, "must not start a duplicate workflow");
  assert.equal(r.duplicateChecks.length, 1);
  assert.deepEqual(r.duplicateChecks[0].related, ["w-existing"]);
  assert.ok(r.hil_duplicate, "HIL case created for the duplicate decision");
  const row = pat.prepare("SELECT notes FROM document_failures WHERE failure_id = ?").get(r.hil_duplicate);
  assert.match(row.notes, /duplicate/);
});

test("the proposed workflow name identifies the reference, so HIL can judge duplication", async () => {
  const pat = db();
  pat.prepare("INSERT INTO workflow_instances (instance_id,status,current_step,context) VALUES ('w1','running',1,?)").run(JSON.stringify({ reference: "INV-8888" }));
  const r = await replyTo({ pat, text: "INV-8888 please", chat: chatOk });
  assert.equal(r.duplicateChecks[0].proposedName, "custody:INV-8888");
});
