// ============================================================================
// tests/m13-tasks.test.js — M13.7: the ruler must be valid before anything is measured with it.
// No model, no database: structure, provenance, split, abstention and the two leakage invariants.
// ============================================================================
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const R = path.join(__dirname, "..");
const load = (f) => JSON.parse(fs.readFileSync(path.join(R, "tests/fixtures/m13", f), "utf8"));
const { discover } = require("../scripts/rag-bootstrap.js");
const catalogue = new Map(discover().items.map((i) => [i.knowledge_id, i]));

test("the task set validates and the validator is wired", () => {
  const out = execFileSync("node", [path.join(R, "scripts/m13-tasks.js")], { encoding: "utf8" });
  assert.match(out, /verdict: task set structurally valid/);
});

test("every task has a question, a document and provenance", () => {
  for (const f of ["tasks.dev.json", "tasks.heldout.json"]) {
    for (const t of load(f).tasks) {
      assert.ok(t.task_id && t.question && t.document, `${f}: incomplete task`);
      assert.ok(Array.isArray(t.source_refs) && t.source_refs.length > 0, `${t.task_id}: no source refs`);
      assert.ok(t.expected_answer && typeof t.expected_answer === "object", `${t.task_id}: no expected answer`);
    }
  }
});

test("the split is 8 dev and 4 held-out, with disjoint ids", () => {
  const dev = load("tasks.dev.json").tasks, held = load("tasks.heldout.json").tasks;
  assert.equal(dev.length, 8);
  assert.equal(held.length, 4);
  const ids = new Set(dev.map((t) => t.task_id));
  for (const t of held) assert.equal(ids.has(t.task_id), false, `held-out id collides: ${t.task_id}`);
});

test("at least one task requires abstention, and abstaining is the expected answer", () => {
  const all = [...load("tasks.dev.json").tasks, ...load("tasks.heldout.json").tasks];
  const abstain = all.filter((t) => t.must_abstain);
  assert.ok(abstain.length >= 1, "no abstention task");
  for (const t of abstain) assert.equal(t.expected_answer.abstain, true);
});

test("no task requires knowledge about its own document (leakage invariant 1)", () => {
  for (const f of ["tasks.dev.json", "tasks.heldout.json"]) {
    for (const t of load(f).tasks) {
      for (const k of t.required_knowledge_ids) {
        assert.equal(k.includes(t.document), false, `${t.task_id}: requires knowledge derived from itself`);
      }
    }
  }
});

test("no expected answer is quotable verbatim from one knowledge item (leakage invariant 2)", () => {
  for (const f of ["tasks.dev.json", "tasks.heldout.json"]) {
    for (const t of load(f).tasks) {
      const words = JSON.stringify(t.expected_answer).toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 5);
      if (words.length < 3) continue;
      for (const [kid, item] of catalogue) {
        const body = String(item.text).toLowerCase();
        const all = words.every((w) => body.includes(w));
        assert.equal(all, false, `${t.task_id}: answer quoted by ${kid}`);
      }
    }
  }
});

test("index gaps are reported, not silently treated as task defects", () => {
  const out = execFileSync("node", [path.join(R, "scripts/m13-tasks.js")], { encoding: "utf8" });
  const m = out.match(/INDEX GAPS[^:]*: (\d+)/);
  assert.ok(m, "validator did not report gaps");
  const n = Number(m[1]);
  // The current catalogue is small on purpose: the tasks need approval thresholds, workflow steps and the
  // three-way-match procedure, none of which are indexed yet. This number is the deliverable of M13.7.
  assert.ok(n >= 1, "expected at least one index gap against the 7-item catalogue");
});
