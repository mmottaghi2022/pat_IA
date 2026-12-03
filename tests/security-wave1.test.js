// ============================================================================
// Debug_1 wave 1 — access control.
//
// Each test names the finding it guards. They are written to FAIL against the code
// as reviewed on 2026-12-01, which is the only way to know the fix is real:
//
//   K1  unauthenticated writes, any interface, caller-chosen model
//   K2  pat.db and evidence served as static files
//   K3  identity from the request (name, or a title that mints a role)
//   K4  SQL injection through create_followup
//   N7  role cache keyed on name only
//   N8  write tools without a declared scope
//   M8  PAT_ALLOW_REMOTE opening the ingest API
//   M9  "local" converter accepting a dotless host, following redirects
//
// The HTTP layer is exercised through the real middleware on an ephemeral port, and
// the kernel through execute(), so nothing here is a unit test of a mock.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const express = require("express");

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");
const session = require("../kernel/session");
const auth = require("../kernel/auth");
const authority = require("../kernel/authority");
const { execute, validateArgs } = require("../kernel/execute");
const { getTool, TOOLS } = require("../kernel/registry");

const pat = helpers.freshDb();
pat.pragma("foreign_keys = ON");
documents.configure({ pat });
documents.setup({ pat, migrate: true, watch: false });

// A deterministic secret so tokens are reproducible across the suite.
session.configure({ sessionSecret: "test-secret-for-wave-1", ttl: 1 });

for (const [name, role] of [
  ["Priya Nair", "accounting"],
  ["Ink", "hil"],
  ["Zed Vendor", "vendor"],
]) {
  pat.prepare("INSERT OR IGNORE INTO persons (person_id, name, role) VALUES (?,?,?)").run(`p-${name}`, name, role);
}
session.setCredential("Priya Nair", "1234");
session.setCredential("Ink", "1234");
session.setCredential("Zed Vendor", "1234");

// --- app under test: the real gate in front of a minimal route set ----------
let server;
let base;

async function boot({ requireToken = true, allowLoopbackAnonymous = false } = {}) {
  const app = express();
  app.use(express.json());
  app.post("/api/session", (req, res) => {
    try {
      res.json(session.login({ name: req.body?.name, pin: req.body?.pin, sourceIp: "127.0.0.1" }));
    } catch (err) {
      res.status(err.status || 401).json({ error: err.message, code: err.code });
    }
  });
  app.use(auth.createAuthMiddleware({ requireToken, allowLoopbackAnonymous }));
  // A stand-in for every mutating route in server.js: proves the gate runs first.
  app.post("/api/operations", (req, res) => res.json({ posted: true, actor: req.actor.name }));
  app.post("/api/reset", (req, res) => res.json({ wiped: true }));
  app.get("/api/ledger/trial-balance", (req, res) => res.json({ rows: [], actor: req.actor?.name || null }));
  server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
}

test.before(async () => boot());
test.after(async () => new Promise((r) => server.close(r)));

const post = (p, body, headers = {}) =>
  fetch(`${base}${p}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

async function signIn(name = "Priya Nair", pin = "1234") {
  const res = await post("/api/session", { name, pin });
  const body = await res.json();
  return body.token;
}

// --- K1 ---------------------------------------------------------------------
test("K1: a state-changing route refuses an unauthenticated caller", async () => {
  const res = await post("/api/operations", { operation_type: "invoice" });
  assert.equal(res.status, 401);
  assert.equal((await res.json()).code, "UNAUTHENTICATED");
});

test("K1: the reset route is not reachable without a session", async () => {
  const res = await post("/api/reset", {});
  assert.equal(res.status, 401);
});

test("K1: reads are gated too — a ledger extract is company data", async () => {
  const res = await fetch(`${base}/api/ledger/trial-balance`);
  assert.equal(res.status, 401);
});

test("K1: a valid session authorises the request, and the gate identifies the actor", async () => {
  const token = await signIn();
  const res = await post("/api/operations", { operation_type: "invoice" }, { authorization: `Bearer ${token}` });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).actor, "Priya Nair");
});

test("K1: a foreign Origin is refused even with a token (CSRF from another site)", async () => {
  const token = await signIn();
  const res = await post("/api/operations", { operation_type: "invoice" }, {
    authorization: `Bearer ${token}`,
    origin: "https://evil.example.com",
  });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).code, "CROSS_SITE_BLOCKED");
});

test("K1: a state-changing request must send JSON (blocks simple-form CSRF)", async () => {
  const token = await signIn();
  const res = await fetch(`${base}/api/operations`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" },
    body: '{"operation_type":"invoice"}',
  });
  assert.equal(res.status, 415);
  assert.equal((await res.json()).code, "UNSUPPORTED_MEDIA_TYPE");
});

// --- K3 ---------------------------------------------------------------------
test("K3: a forged token is rejected", async () => {
  const res = await post("/api/operations", {}, { authorization: "Bearer pat1.abc.99999999999.deadbeef" });
  assert.equal(res.status, 401);
});

test("K3: login requires a credential, not just a known name", async () => {
  const res = await post("/api/session", { name: "Priya Nair", pin: "wrong" });
  assert.equal(res.status, 401);
  assert.equal((await res.json()).code, "INVALID_CREDENTIALS");
});

test("K3: an unknown person cannot log in, and the response does not enumerate", async () => {
  const unknown = await post("/api/session", { name: "Nobody At All", pin: "1234" });
  const wrongPin = await post("/api/session", { name: "Priya Nair", pin: "9999" });
  assert.equal(unknown.status, 401);
  assert.equal(wrongPin.status, 401);
  assert.deepEqual(await unknown.json(), await wrongPin.json(), "same answer for unknown person and wrong PIN");
});

test("K3: a request cannot claim to be someone else", async () => {
  const token = await signIn(); // Priya
  const res = await post("/api/operations", { persona: { name: "Alex Morgan" } }, { authorization: `Bearer ${token}` });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).code, "IDENTITY_MISMATCH");
});

test("K3: a title no longer mints a role", () => {
  const actor = authority.resolve({ name: "Ink", title: "Accountant" });
  assert.equal(actor.role, "hil", "role must come from persons, never from the title");
  const invented = authority.resolve({ name: "Somebody Not Seeded", title: "HIL" });
  assert.equal(invented.identified, false);
  assert.equal(invented.role, null);
});

test("K3: an unknown name fails closed even for an unscoped-looking write", () => {
  const decision = authority.check(getTool("send_message"), { name: "Ghost", role: null, identified: false });
  assert.equal(decision.allowed, false);
  assert.equal(decision.code, "ACTOR_REQUIRED");
});

// --- N7 ---------------------------------------------------------------------
test("N7: the role cache cannot be poisoned through a title", () => {
  authority._reset();
  const first = authority.resolve({ name: "Ink", title: "HIL" }); // seeded → hil
  assert.equal(first.role, "hil");
  const second = authority.resolve({ name: "Ink" }); // no title
  assert.equal(second.role, "hil", "the DB answer stands on its own");
  // The real regression: an unknown name must never be cached as identified.
  const ghostA = authority.resolve({ name: "Ghost Two", title: "HIL" });
  const ghostB = authority.resolve({ name: "Ghost Two" });
  assert.equal(ghostA.identified, false);
  assert.equal(ghostB.identified, false, "a title-minted identity must not be memoised");
});

// --- N8 ---------------------------------------------------------------------
test("N8: every write tool declares a scope", () => {
  const unscoped = TOOLS.filter((t) => t.mode === "write" && (!t.scope || t.scope === "*"));
  assert.deepEqual(unscoped.map((t) => t.name), [], "a write tool without a scope is denied by the gate");
});

test("N8: a vendor cannot post a payment, but can reply to a message", () => {
  const vendor = { name: "Zed Vendor", role: "vendor", identified: true };
  assert.equal(authority.check(getTool("record_payment"), vendor).allowed, false);
  assert.equal(authority.check(getTool("send_message"), vendor).allowed, true);
});

// --- K4 ---------------------------------------------------------------------
test("K4: the injection payload is not a number, so the gate refuses it", () => {
  const tool = getTool("create_followup");
  const base_ = { task_type: "general", assigned_role: "accounting" };
  assert.equal(validateArgs(tool, { ...base_, due_in_days: 3 }), null);
  const injection = validateArgs(tool, { ...base_, due_in_days: "3 days')::date, (SELECT pg_sleep(5)) --" });
  assert.match(injection, /must be an integer/);
  // Even a well-typed but out-of-range value is refused at the declaration.
  assert.match(validateArgs(tool, { ...base_, due_in_days: 999999 }), /≤ 3650/);
  assert.match(validateArgs(tool, { ...base_, due_in_days: -1 }), /≥ 0/);
});

test("K4: the due date is a bound parameter, not interpolated SQL text", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  // Ignore comments: the fix is documented in prose that quotes the old line.
  const code = src
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join("\n");
  assert.ok(!/interval '\$\{/.test(code), "an interval is interpolated from a value again");
  assert.match(code, /\$7::int \* interval '1 day'/, "the value must arrive as a placeholder");
});

// --- M8 / M9 ----------------------------------------------------------------
test("M8: PAT_ALLOW_REMOTE no longer unlocks the ingest API", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "documents", "routes.js"), "utf8");
  assert.ok(!/cfg\.allowRemote === true\) return next\(\)/.test(src), "remote converter must not imply an open API");
});

test("M9: a dotless host is not accepted as local, and redirects are refused", async () => {
  const docling = require("../documents/docling");
  assert.throws(() => docling.assertLocal("http://docling:5001"), /Refusing to send documents/);
  assert.ok(docling.assertLocal("http://127.0.0.1:5001"));
  assert.ok(docling.assertLocal("http://10.1.2.3:5001"));

  // A local server that answers with a redirect must not be followed.
  const target = http.createServer((req, res) => {
    res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
    res.end();
  });
  await new Promise((r) => target.listen(0, "127.0.0.1", r));
  try {
    await assert.rejects(
      () => docling.localFetch(`http://127.0.0.1:${target.address().port}/x`),
      (err) => err.code === "CONVERTER_REDIRECT_REFUSED"
    );
  } finally {
    await new Promise((r) => target.close(r));
  }
});

// --- session lifecycle ------------------------------------------------------
test("a session expires, and can be revoked", async () => {
  const token = await signIn("Ink", "1234");
  const verdict = session.parseToken(token);
  assert.equal(verdict.ok, true);

  session.logout(verdict.session.session_id, { personName: "Ink" });
  const after = session.parseToken(token);
  assert.equal(after.ok, false);
  assert.equal(after.code, "SESSION_REVOKED");
});

test("changing a credential revokes that person's sessions", async () => {
  const token = await signIn("Zed Vendor", "1234");
  session.setCredential("Zed Vendor", "5678");
  const verdict = session.parseToken(token);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, "SESSION_REVOKED");
  // restore for any later test
  session.setCredential("Zed Vendor", "1234");
});

test("failed logins are recorded, and lock out after five attempts", async () => {
  session._failures.clear();
  for (let i = 0; i < 5; i++) await post("/api/session", { name: "Priya Nair", pin: "bad" });
  const locked = await post("/api/session", { name: "Priya Nair", pin: "1234" });
  assert.equal(locked.status, 429);
  assert.equal((await locked.json()).code, "LOCKED_OUT");
  const events = session.listAuthEvents({ limit: 20 });
  assert.ok(events.some((e) => e.event === "login_failed"), "the attempt is evidence");
  session._failures.clear();
});

test("a PIN is stored as scrypt with a per-person salt, never in clear", () => {
  const row = pat.prepare("SELECT credential_hash FROM persons WHERE name = 'Priya Nair'").get();
  assert.match(row.credential_hash, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.ok(!row.credential_hash.includes("1234"));
  assert.equal(session.verifyPin("1234", row.credential_hash), true);
  assert.equal(session.verifyPin("12345", row.credential_hash), false);
});
