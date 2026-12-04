// ============================================================================
// tests/m13-knowledge.test.js — authority ranks and the leakage guard, without a database or a model.
// ============================================================================
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { TYPES, rankOf, isRule } = require("../documents/knowledge.js");

test("authority ranks separate rules from evidence", () => {
  assert.equal(rankOf(TYPES.AUTHORITATIVE_POLICY), 1);
  assert.equal(rankOf(TYPES.DOCUMENT_PROCEDURE), 2);
  assert.equal(rankOf(TYPES.REFERENCE_MATERIAL), 3);
  assert.equal(rankOf(TYPES.VALIDATED_EXAMPLE), 4);
  assert.equal(rankOf(TYPES.EXPERIMENTAL_HYPOTHESIS), 6);
});

test("an example or a hypothesis may never be framed as a rule", () => {
  assert.equal(isRule(TYPES.AUTHORITATIVE_POLICY), true);
  assert.equal(isRule(TYPES.ORGANISATION_CONFIGURATION), true);
  assert.equal(isRule(TYPES.VALIDATED_EXAMPLE), false, "an example is evidence, not a rule");
  assert.equal(isRule(TYPES.HISTORICAL_OBSERVATION), false);
  assert.equal(isRule(TYPES.EXPERIMENTAL_HYPOTHESIS), false);
  assert.equal(isRule("unknown_type"), false, "unknown types default to the weakest authority");
});

test("only legitimate repository sources are discovered, with provenance", () => {
  const { discover } = require("../scripts/rag-bootstrap.js");
  const { items, unavailable } = discover();
  assert.ok(items.length >= 5, "at least the policy/procedure/configuration items");
  for (const i of items) {
    assert.ok(i.source_path, `${i.knowledge_id} has no source path`);
    assert.ok(i.source_hash && i.source_hash.length === 64, `${i.knowledge_id} has no source hash`);
    assert.ok(Array.isArray(i.related_document_ids));
  }
  // The unavailable categories must be reported, not padded with inventions.
  assert.ok(unavailable.some((u) => u.type === TYPES.VALIDATED_EXAMPLE));
  assert.ok(unavailable.some((u) => u.type === TYPES.SUPPLIER_PROFILE));
});

test("the leakage guard refuses knowledge tied to an evaluated document", () => {
  const { filterLeakage } = require("../scripts/rag-bootstrap.js");
  const items = [
    { knowledge_id: "validated_example:acme", related_document_ids: ["acme-inv-1001"] },
    { knowledge_id: "authoritative_policy:money", related_document_ids: [] },
  ];
  const leaked = filterLeakage(items, new Set(["acme-inv-1001"]));
  assert.equal(leaked.length, 1);
  assert.equal(leaked[0].knowledge_id, "validated_example:acme");
  assert.equal(filterLeakage(items, new Set()).length, 0, "nothing is a leak when nothing is excluded");
});
