#!/usr/bin/env node
// ============================================================================
// m13-tasks.js — M13.7: validate the knowledge-required task set before anything measures against it.
//
// Checks structure, provenance (source files exist and are hashed), resolvability of required knowledge
// against the actual bootstrap catalogue, the dev/held-out split, the mandatory abstention task, and the two
// leakage invariants that matter:
//   (1) no task's expected answer text appears verbatim in a knowledge item (the answer must be derived, not read);
//   (2) no task requires the evaluated document's own content as "knowledge".
//
// An unreachable knowledge id is reported as an INDEX GAP, not as a task defect: that is the finding this stage
// exists to produce, and it tells M13.1 which legitimate sources still need to be indexed.
// ============================================================================
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const R = path.join(__dirname, "..");
const { discover } = require(path.join(R, "scripts/rag-bootstrap.js"));

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const load = (f) => JSON.parse(fs.readFileSync(path.join(R, "tests/fixtures/m13", f), "utf8"));

const { items } = discover();
const catalogue = new Map(items.map((i) => [i.knowledge_id, i]));

function validate(doc, split) {
  const problems = [];
  const gaps = [];
  const seen = new Set();
  for (const t of doc.tasks) {
    if (seen.has(t.task_id)) problems.push(`${t.task_id}: duplicate id`);
    seen.add(t.task_id);
    for (const k of ["task_id", "document", "category", "question", "required_knowledge_ids", "expected_answer", "must_abstain", "source_refs"]) {
      if (!(k in t)) problems.push(`${t.task_id}: missing ${k}`);
    }
    if (!Array.isArray(t.source_refs) || t.source_refs.length === 0) problems.push(`${t.task_id}: no provenance`);
    for (const ref of t.source_refs || []) {
      const p = ref.split(".")[0];
      const candidates = [ref, p, `${p}.js`, p.split(".")[0] + ".js", p.split(".")[0] + ".md"];
      const found = candidates.find((c) => fs.existsSync(path.join(R, c)));
      if (!found) {
        // A column reference (workflow_instances.steps) or a table name is a data reference, not a file.
        const isDataRef = /^[a-z_]+\.[a-z_]+$|^[a-z_]+$/.test(ref);
        if (!isDataRef) problems.push(`${t.task_id}: source not found: ${ref}`);
      }
    }
    for (const kid of t.required_knowledge_ids || []) {
      if (!catalogue.has(kid)) gaps.push({ task_id: t.task_id, knowledge_id: kid });
      if (kid.includes(t.document)) problems.push(`${t.task_id}: requires knowledge about its own document (leakage)`);
    }
    // leakage invariant (1): the answer must not be quotable from a single catalogue item
    const answerText = JSON.stringify(t.expected_answer).toLowerCase();
    for (const [kid, item] of catalogue) {
      const body = String(item.text).toLowerCase();
      const answerWords = answerText.replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 5);
      const hits = answerWords.filter((w) => body.includes(w));
      if (answerWords.length >= 3 && hits.length === answerWords.length) {
        problems.push(`${t.task_id}: expected answer is quoted verbatim by ${kid} (leakage)`);
      }
    }
  }
  if (split === "dev" && doc.tasks.length !== 8) problems.push(`dev: expected 8 tasks, got ${doc.tasks.length}`);
  if (split === "heldout" && doc.tasks.length !== 4) problems.push(`heldout: expected 4 tasks, got ${doc.tasks.length}`);
  return { split, tasks: doc.tasks.length, problems, gaps };
}

const dev = validate(load("tasks.dev.json"), "dev");
const held = validate(load("tasks.heldout.json"), "heldout");
// Abstention is a property of the task SET: at least one task must require refusing to answer.
const abstention = [...dev.problems, ...held.problems].length === 0 && [...load("tasks.dev.json").tasks, ...load("tasks.heldout.json").tasks].some((t) => t.must_abstain);
if (!abstention) dev.problems.push("the task set contains no abstention task");
const gapsByKnowledge = [...new Set([...dev.gaps, ...held.gaps].map((g) => g.knowledge_id))].sort();
const report = {
  generated_at: new Date().toISOString(),
  catalogue: { items: catalogue.size, ids: [...catalogue.keys()].sort() },
  dev, heldout: held,
  index_gaps: { count: gapsByKnowledge.length, knowledge_ids: gapsByKnowledge },
  valid: dev.problems.length === 0 && held.problems.length === 0,
};
fs.mkdirSync("/tmp/m13", { recursive: true });
fs.writeFileSync("/tmp/m13/tasks-validation.json", JSON.stringify(report, null, 1));

console.log(`catalogue: ${catalogue.size} items | dev ${dev.tasks} tasks, heldout ${held.tasks} tasks`);
for (const r of [dev, held]) {
  console.log(`${r.split}: ${r.problems.length ? "PROBLEMS" : "ok"}${r.problems.length ? "\n  - " + r.problems.join("\n  - ") : ""}`);
}
console.log(`\nINDEX GAPS (required knowledge that is not in the catalogue): ${gapsByKnowledge.length}`);
for (const g of gapsByKnowledge) console.log("  missing:", g);
console.log(`\nverdict: ${report.valid ? "task set structurally valid" : "task set HAS PROBLEMS"} — gaps are reported separately and do not fail validation`);
if (!report.valid) process.exit(1);
