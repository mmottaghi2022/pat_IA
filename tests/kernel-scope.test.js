// ============================================================================
// Kernel authority (Slice A): scope + actor enforcement at the one gate.
//
// Before this, `scope` was decoration: it went into the trace and the tool ran
// anyway. These tests pin the behaviour AND the security property that the role
// is resolved server-side — a caller cannot claim its own authority.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const { setupEnv, freshDb } = require("./helpers");
setupEnv();

const authority = require("../kernel/authority");
const { execute } = require("../kernel/execute");
const { getTool } = require("../kernel/registry");

const pat = freshDb();

// The `persons` table is created by server.js initDb (not by migrations), so a
// bare test DB needs it explicitly — mirroring the real columns.
pat.exec(`
  CREATE TABLE IF NOT EXISTS persons (
    person_id TEXT PRIMARY KEY,
    name      TEXT NOT NULL,
    role      TEXT,
    dept      TEXT
  );
`);
const person = (name, role) => pat.prepare("INSERT INTO persons (person_id, name, role) VALUES (?,?,?)").run(`${name}-id`, name, role);

for (const [name, role] of [
  ["Alex Morgan", "ceo"],
  ["Ink", "hil"],
  ["Priya Nair", "accounting"],
  ["Jane Lee", "finance"],
  ["Pip", "procurement"],
]) {
  person(name, role);
}

authority.configure({ pat, mode: "enforce", grants: "" });

/** Run a tool call through the real gate with a stubbed implementation. */
async function call(toolName, persona, args = {}) {
  const traces = [];
  const ran = [];
  const result = await execute(
    { name: toolName, args: { ...defaultArgs(toolName), ...args } },
    persona,
    async (call) => {
      ran.push(call.name);
      return { success: true, executed: call.name };
    },
    (t) => traces.push(t)
  );
  return { result, traces, ran: ran.length > 0 };
}

// Required args per tool, so these tests exercise authority rather than validation.
function defaultArgs(name) {
  const map = {
    record_invoice: { direction: "incoming", party_name: "Acme Metals", total_amount: "10.00" },
    record_payment: { direction: "outgoing", party_name: "Acme Metals", amount: "10.00" },
    confirm_object: { item_id: "i1", status: "hil_approved" },
    hil_approve_all: {},
    approve_amendment: { amendment_id: "a1", decision: "approved" },
    send_message: { to_role: "Ink", body: "hi" },
    get_document_status: { document_id: "d1" },
    get_ledger: {},
  };
  return map[name] || {};
}

const ink = { name: "Ink", title: "HIL", dept: "IT" };
const priya = { name: "Priya Nair", title: "Accountant", dept: "Finance" };
const alex = { name: "Alex Morgan", title: "CEO", dept: "Executive" };

// --- allow -----------------------------------------------------------------
test("accounting persona may call accounting-scoped tools", async () => {
  for (const tool of ["record_invoice", "record_payment"]) {
    const { result, ran } = await call(tool, priya);
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(ran, true);
  }
});

test("HIL persona may call HIL-scoped tools", async () => {
  for (const tool of ["hil_approve_all", "confirm_object", "approve_amendment"]) {
    const { result, ran } = await call(tool, ink);
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(ran, true);
  }
});

test("unscoped tools work for everyone identified", async () => {
  const { result } = await call("send_message", alex);
  assert.equal(result.success, true);
});

// --- deny ------------------------------------------------------------------
test("HIL persona cannot record invoices or payments", async () => {
  for (const tool of ["record_invoice", "record_payment"]) {
    const { result, ran } = await call(tool, ink);
    assert.equal(result.success, false);
    assert.equal(result.code, "FORBIDDEN_SCOPE");
    assert.equal(ran, false, "a denied tool must never execute");
  }
});

test("accounting persona cannot use HIL-only tools", async () => {
  for (const tool of ["hil_approve_all", "confirm_object", "approve_amendment"]) {
    const { result, ran } = await call(tool, priya);
    assert.equal(result.success, false);
    assert.equal(result.code, "FORBIDDEN_SCOPE");
    assert.equal(ran, false);
  }
});

test("CEO is not an implicit superuser (no silent elevation)", async () => {
  const { result } = await call("record_payment", alex);
  assert.equal(result.success, false);
  assert.equal(result.code, "FORBIDDEN_SCOPE");
});

test("an unknown person cannot use a scoped tool", async () => {
  const { result } = await call("record_invoice", { name: "Random Vendor", title: "Sales" });
  assert.equal(result.success, false);
  assert.equal(result.code, "FORBIDDEN_SCOPE");
  assert.equal(result.role, null);
});

// --- identity forgery ------------------------------------------------------
test("a caller-asserted role is ignored — authority comes from persons", async () => {
  const forged = { name: "Ink", title: "HIL", dept: "IT", role: "accounting" };
  const { result, ran } = await call("record_invoice", forged);
  assert.equal(result.success, false);
  assert.equal(result.code, "FORBIDDEN_SCOPE");
  assert.equal(result.role, "hil", "role must come from the DB, not the payload");
  assert.equal(ran, false);
});

// --- write requires an actor ----------------------------------------------
test("anonymous writes are refused, anonymous reads are not", async () => {
  const write = await call("send_message", null);
  assert.equal(write.result.code, "ACTOR_REQUIRED");
  assert.equal(write.ran, false);

  const read = await call("get_document_status", null);
  assert.equal(read.result.success, true, JSON.stringify(read.result));
});

test("the system/MCP identity is not a wildcard", async () => {
  const { result } = await call("record_invoice", { name: "system", title: "MCP", dept: "system" });
  assert.equal(result.success, false);
  assert.equal(result.code, "FORBIDDEN_SCOPE");
});

// --- evidence --------------------------------------------------------------
test("a denial is written to the trace as its own phase", async () => {
  const { traces } = await call("record_invoice", ink);
  assert.equal(traces.length, 1);
  assert.equal(traces[0].blocked, true);
  assert.equal(traces[0].scope, "accounting");
  assert.match(traces[0].content, /denied record_invoice/);
  assert.equal(traces[0].toolResult.code, "FORBIDDEN_SCOPE");
});

// --- rollout mode ----------------------------------------------------------
test("log mode runs the call but records would_block", async () => {
  authority.configure({ pat, mode: "log" });
  try {
    const { result, traces, ran } = await call("record_invoice", ink);
    assert.equal(result.success, true, "log mode must not block");
    assert.equal(ran, true);
    assert.equal(traces[0].blocked, true);
    assert.match(traces[0].content, /would_block/);
  } finally {
    authority.configure({ pat, mode: "enforce" });
  }
});

// --- explicit grants -------------------------------------------------------
test("explicit grants work and are the only way to elevate", async () => {
  authority.configure({ pat, mode: "enforce", grants: "ceo:accounting" });
  try {
    const allowed = await call("record_invoice", alex);
    assert.equal(allowed.result.success, true, JSON.stringify(allowed.result));

    const stillDenied = await call("hil_approve_all", alex);
    assert.equal(stillDenied.result.code, "FORBIDDEN_SCOPE", "a grant for one scope must not open another");
  } finally {
    authority.configure({ pat, mode: "enforce", grants: "" });
  }
});

// --- registry coverage -----------------------------------------------------
test("every scoped tool in the registry is covered by these tests", () => {
  const { TOOLS } = require("../kernel/registry");
  const scoped = TOOLS.filter((t) => t.scope !== "*").map((t) => t.name).sort();
  const covered = ["approve_amendment", "confirm_object", "hil_approve_all", "record_invoice", "record_payment"];
  assert.deepEqual(scoped, covered, "scoped tool set changed — update the authority tests");
});
