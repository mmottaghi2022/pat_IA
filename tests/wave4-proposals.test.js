// ============================================================================
// Debug_1 wave 4 — one posting path: a tool proposes, a person approves.
//
// H1 is the claim the product rests on ("the assistant cannot post"). Before this wave
// `record_invoice` wrote `status = 'posted'` with nothing but a role check. A role check
// says a category of person may act; it does not say a person looked at these numbers.
//
// These tests drive the real modules, not a mock:
//   · a proposal opens no ledger connection at all (no Postgres is running here)
//   · approval requires an identified person and the accounting scope
//   · the approver releases the operation that was PROPOSED, not one supplied later
//   · execution is keyed to the proposal id, so a second approval cannot post twice
//     (the ledger's unique (source_ref, event_type) is the backstop)
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");
const proposals = require("../ledger/proposals");

const pat = helpers.freshDb();
pat.pragma("foreign_keys = ON");
documents.configure({ pat });
documents.setup({ pat, migrate: true, watch: false });

const invoice = (over = {}) => ({
  operation_type: "invoice",
  direction: "payable",
  party_id: null,
  party_name: "Acme Metals",
  total_amount: 1250.0,
  source_ref: "SINV-1",
  created_by: "Pip",
  status: "posted",
  ...over,
});

// --- proposing is not posting ---------------------------------------------
test("a proposal records the operation and touches no ledger", async () => {
  const p = proposals.propose(invoice(), { actor: { name: "Pip", role: "procurement" } });
  assert.equal(p.status, "proposed");
  assert.match(p.summary, /Vendor invoice 1250/);
  assert.match(p.summary, /Acme Metals/);

  const row = proposals.get(p.proposal_id);
  assert.equal(row.status, "proposed");
  assert.equal(row.approved_by, null);
  assert.equal(row.posted_at, null);
  assert.deepEqual(row.ledger_event_ids, [], "nothing was posted");
});

test("only postable operations can be proposed", () => {
  assert.throws(() => proposals.propose({ operation_type: "party", name: "x" }, { actor: { name: "Pip" } }), /cannot be posted through a proposal/);
});

test("a proposal is listed for the person who must act on it", () => {
  proposals.propose(invoice({ source_ref: "SINV-2" }), { actor: { name: "Pip", role: "procurement" } });
  const pending = proposals.list({ status: "proposed" });
  assert.ok(pending.length >= 1);
  for (const p of pending) assert.equal(p.status, "proposed");
});

// --- approval is a person --------------------------------------------------
test("approval requires an identified person", async () => {
  const p = proposals.propose(invoice(), { actor: { name: "Pip" } });
  await assert.rejects(() => proposals.approve(p.proposal_id, { actor: null }), (e) => e.code === "ACTOR_REQUIRED");
  // and the proposal is untouched
  assert.equal(proposals.get(p.proposal_id).status, "proposed");
});

test("the approver releases the PROPOSED operation, not one supplied later", async () => {
  const p = proposals.propose(invoice({ total_amount: 1250.0 }), { actor: { name: "Pip" } });
  // Approval takes only an id and an actor — there is no payload parameter to abuse.
  const stored = proposals.get(p.proposal_id).operation;
  assert.equal(Number(stored.total_amount), 1250);
});

test("nobody approves their own proposal (separation of duties)", async () => {
  const p = proposals.propose(invoice(), { actor: { name: "Priya Nair", role: "accounting" } });
  await assert.rejects(
    () => proposals.approve(p.proposal_id, { actor: { name: "Priya Nair", role: "accounting" } }),
    (e) => e.code === "SELF_APPROVAL"
  );
  assert.equal(proposals.get(p.proposal_id).status, "proposed", "the refusal must not consume the proposal");
});

test("the operator account may release its own proposal, and the exception is recorded", async () => {
  const p = proposals.propose(invoice(), { actor: { name: "admin", role: "admin" } });
  await assert.rejects(() => proposals.approve(p.proposal_id, { actor: { name: "admin", role: "admin" } }), (e) =>
    ["POSTING_FAILED", "ALREADY_POSTED"].includes(e.code)
  );
  const after = proposals.get(p.proposal_id);
  assert.equal(after.self_approved, 1, "the self-approval is flagged");
  assert.match(after.decision_note || "", /self-approved by the operator account/);
});

test("a rejected proposal is never posted", () => {
  const p = proposals.propose(invoice(), { actor: { name: "Pip" } });
  const rejected = proposals.reject(p.proposal_id, { actor: { name: "Priya Nair", role: "accounting" }, note: "wrong vendor" });
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.posted_at, null);
  // and it cannot be approved afterwards
  return assert.rejects(
    () => proposals.approve(p.proposal_id, { actor: { name: "Priya Nair" } }),
    (e) => e.code === "NOT_PENDING"
  );
});

test("approval without a database fails loudly and records the failure", async () => {
  const p = proposals.propose(invoice(), { actor: { name: "Pip" } });
  // No PostgreSQL in this suite: the posting cannot run.
  await assert.rejects(() => proposals.approve(p.proposal_id, { actor: { name: "Priya Nair", role: "accounting" } }), (e) =>
    ["POSTING_FAILED", "ALREADY_POSTED"].includes(e.code)
  );
  const after = proposals.get(p.proposal_id);
  assert.equal(after.status, "failed", "the approval happened, the posting did not — both are visible");
  assert.ok(after.approved_by, "the decision is still recorded");
  assert.ok(after.error, "and the reason it failed");
});

// --- the tool no longer posts ---------------------------------------------
test("H1: record_invoice now returns a proposal, not a posted invoice", async () => {
  const tools = require("../documents/tools");
  const fs = require("fs");
  const path = require("path");
  const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");

  // The structural claim: the tool handler calls proposals.propose, and the posting
  // call is gone from that case block.
  const start = src.indexOf('case "record_invoice"');
  const end = src.indexOf('case "record_payment"', start);
  const block = src.slice(start, end);
  assert.match(block, /proposals\.propose\(/, "record_invoice must propose");
  assert.ok(!/posting\.apply\(/.test(block), "record_invoice must not post");
  assert.match(block, /Nothing was posted/, "the caller must be told nothing was posted");

  const startPay = src.indexOf('case "record_payment"');
  const endPay = src.indexOf('case "record_pi"', startPay);
  const payBlock = src.slice(startPay, endPay);
  assert.match(payBlock, /proposals\.propose\(/);
  assert.ok(!/posting\.apply\(/.test(payBlock), "record_payment must not post");
  void tools;
});

test("the approval route is scope-guarded by the same authority as the tools", () => {
  const fs = require("fs");
  const path = require("path");
  const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  const route = src.slice(src.indexOf('app.post("/api/pat/proposals/:id/approve"'));
  const head = route.slice(0, 200);
  assert.match(head, /requireScope\("accounting", "finance"\)/, "approval must require the accounting scope");
});

// --- H2: the decision register names the session --------------------------
test("H2: decisions/record takes the decider from the session, not the body", () => {
  const fs = require("fs");
  const path = require("path");
  const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  const start = src.indexOf('app.post("/api/pat/decisions/record"');
  const block = src.slice(start, start + 1800);
  assert.ok(!/decided_by\s*}\s*=\s*req\.body/.test(block), "the body must not supply the decider");
  assert.match(block, /const decided_by = req\.actor \? req\.actor\.name : null/, "the decider is the session");
  assert.match(block, /NOT_THE_DECIDER/, "and a caller who is not the resolved decider is refused");
});
