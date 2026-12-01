// ============================================================================
// M4 — the accounting registry as data.
//
// The registry is owned by another agent and written as prose. These tests keep
// the parsed index honest (it must match the markdown), keep the coverage
// opinions honest (every gap names a reason), and keep the coverage mapping
// honest (a type it claims exists must actually be in the catalog).
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { setupEnv, freshDb } = require("./helpers");
setupEnv();

const documents = require("../documents");
const registry = documents.registry;
const xdocs = documents.xdocs;
const { parseRegistry, REGISTRY } = require("../scripts/parse-registry");
const { MAP } = require("../documents/registry-map");

const pat = freshDb();
documents.configure({ pat });
xdocs.seed(pat);

// --- the parsed index matches the markdown ---------------------------------
test("the committed index matches a fresh parse of the registry (drift guard)", () => {
  const fresh = parseRegistry(fs.readFileSync(REGISTRY, "utf8"));
  const committed = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "documents", "registry-index.json"), "utf8"));
  assert.deepEqual(committed, fresh, "run `npm run registry:sync` — the registry changed");
});

test("the index covers all six layers and the expected prefixes", () => {
  const index = registry.loadIndex();
  assert.ok(index.length >= 90, `only ${index.length} documents parsed`);
  const layers = new Set(index.map((r) => r.layer_primary));
  assert.deepEqual([...layers].sort(), [1, 2, 3, 4, 5, 6]);

  const prefixes = new Set(index.map((r) => r.id.split("-")[0]));
  for (const p of ["SD", "BE", "GL", "FS", "TX", "RT"]) assert.ok(prefixes.has(p), `no ${p}-* rows`);

  // Composite layers keep their raw form but resolve to a primary layer.
  const composite = index.find((r) => r.id === "SD-22");
  assert.equal(composite.layer_raw, "1/2");
  assert.equal(composite.layer_primary, 1);
});

test("every parsed row has an obligation and a retention period", () => {
  for (const r of registry.loadIndex()) {
    assert.ok(r.name && r.name.length > 2, `${r.id} has no name`);
    assert.ok(r.obligation && r.obligation.length > 2, `${r.id} has no obligation`);
    assert.ok(r.retention, `${r.id} has no retention`);
  }
});

// --- seeding ---------------------------------------------------------------
test("seeding loads every registry document exactly once", () => {
  const result = registry.seed(pat);
  assert.equal(result.total, registry.loadIndex().length);
  assert.equal(registry.list().length, result.total);

  const ids = registry.list().map((r) => r.registry_id);
  assert.equal(new Set(ids).size, ids.length, "duplicate registry rows");
});

test("re-seeding is idempotent", () => {
  const before = registry.seed(pat);
  const after = registry.seed(pat);
  assert.deepEqual(after, before);
});

// --- coverage integrity ----------------------------------------------------
test("every coverage opinion names a reason when it is not covered", () => {
  for (const row of registry.list()) {
    if (row.coverage === "missing" || row.coverage === "partial") {
      assert.ok(row.coverage_note && row.coverage_note.length > 8, `${row.registry_id} has no coverage note`);
    }
  }
});

test("every type the map claims exists is really in the catalog", () => {
  const missing = [];
  for (const [registryId, entry] of Object.entries(MAP)) {
    for (const type of entry[1] || []) {
      if (!xdocs.get(type)) missing.push(`${registryId} -> ${type}`);
    }
  }
  assert.deepEqual(missing, [], "the coverage map references a type that does not exist");
});

test("the coverage map covers every document in the index", () => {
  const unmapped = registry.loadIndex().map((r) => r.id).filter((id) => !MAP[id]);
  assert.deepEqual(unmapped, [], "a registry document has no coverage opinion");
});

test("no catalog type claims a registry document that does not exist", () => {
  const ids = new Set(registry.loadIndex().map((r) => r.id));
  for (const [registryId] of Object.entries(MAP)) assert.ok(ids.has(registryId), `${registryId} is not in the registry`);
});

// --- the actual query ------------------------------------------------------
test("coverage totals add up and the weighted score is sane", () => {
  const c = registry.coverage();
  assert.equal(
    c.totals.covered + c.totals.partial + c.totals.missing + c.totals.not_applicable,
    c.totals.total
  );
  assert.equal(c.totals.total, registry.loadIndex().length);
  assert.ok(c.percentCovered > 0 && c.percentCovered <= 100);
  assert.equal(
    Object.values(c.byLayer).reduce((s, l) => s + l.total, 0),
    c.totals.total
  );
  assert.equal(c.gaps.length, c.totals.missing + c.totals.partial);
});

test("the headline gaps are the ones the registry calls blockers", () => {
  const gaps = registry.coverage().gaps.map((g) => g.registry_id);
  // The twenty-six documents that had no type at all are now closed; what remains
  // open is a field or a view, never a missing document.
  for (const id of ["SD-09", "SD-28", "GL-12", "FS-06", "TX-US-06", "TX-EU-09"]) {
    assert.ok(!gaps.includes(id), `${id} was closed and must not appear as a gap`);
  }
  for (const id of ["SD-13", "SD-14", "BE-06", "BE-07", "FS-04", "RT-03"]) {
    assert.ok(gaps.includes(id), `${id} is still partial and must stay visible`);
  }
  assert.equal(registry.coverage().totals.missing, 0, "no registry document is without a type");
  // SD-22 stays partial on purpose: M2 added the Art 226 fields but the invoice
  // still has no line_items with quantity/nature and per-line discount.
  assert.equal(registry.get("SD-22").coverage, "partial");
  assert.ok(gaps.includes("SD-22"));

  // The things M1–M3 actually closed must not appear as gaps.
  for (const id of ["SD-11", "SD-27", "TX-EU-01", "GL-03", "GL-06", "TX-EU-02", "BE-01", "BE-09"]) {
    assert.ok(!gaps.includes(id), `${id} was closed and must not appear as a gap`);
  }
});

test("coverage is filterable by layer and state, and a document resolves to its Xdoc", () => {
  const layer5 = registry.list({ layer: 5 });
  assert.ok(layer5.length >= 20);
  for (const r of layer5) assert.equal(r.layer_primary, 5);

  // Nothing is missing any more; the filter still has to work.
  const partial = registry.list({ coverage: "partial" });
  assert.ok(partial.length > 0);
  for (const r of partial) assert.equal(r.coverage, "partial");
  assert.equal(registry.list({ coverage: "missing" }).length, 0);

  const invoice = registry.get("SD-27");
  assert.deepEqual(invoice.xdoc_types, ["ADOC.PUR.INVOICE"]);
  assert.equal(invoice.coverage, "covered");

  // Reverse lookup: which registry documents does a type satisfy?
  const satisfied = registry.forXdocType("TAXDOC.VAT.RETURN").map((r) => r.registry_id);
  assert.deepEqual(satisfied, ["TX-EU-01"]);
});

test("a filing's upstream dependencies are countable", () => {
  const deps = registry.dependencies(4); // financial statements
  assert.equal(deps.layer, 4);
  assert.equal(deps.own.covered, 7, "FS-01, FS-02 and the narrative/audit/publication package");
  assert.equal(deps.own.partial, 3);
  assert.equal(deps.own.missing, 0, "FS-06 … FS-10 are now documents");
  // Upstream missing is now zero — the point of the assertion is that the count is
  // reported and consistent with the ids it names, not that gaps exist.
  assert.equal(deps.upstreamMissing, deps.upstreamMissingIds.length);
  assert.ok(deps.upstreamMissingIds.every((id) => registry.get(id).layer_primary < 4));
  assert.equal(deps.own.covered + deps.own.partial + deps.own.missing + deps.own.not_applicable, deps.own.total);
});

// --- kernel tool -----------------------------------------------------------
test("the kernel tool answers with totals, gaps and per-document detail", async () => {
  const tools = documents.tools;
  const summary = await tools.run("get_accounting_registry", {});
  assert.equal(summary.success, true);
  assert.equal(summary.totals.total, registry.loadIndex().length);
  assert.ok(summary.gapCount >= 18, "partial coverage stays visible");
  assert.ok(summary.gaps.length > 0);

  const filtered = await tools.run("get_accounting_registry", { layer: 5 });
  assert.equal(filtered.success, true);
  assert.ok(filtered.documents.length >= 20);
  assert.ok(filtered.documents.every((d) => d.layer === 5));

  const one = await tools.run("get_accounting_registry", { registry_id: "TX-EU-01" });
  assert.equal(one.success, true);
  assert.equal(one.coverage, "covered");
  assert.deepEqual(one.satisfied_by, [{ type_code: "TAXDOC.VAT.RETURN", exists: true }]);

  const none = await tools.run("get_accounting_registry", { registry_id: "XX-99" });
  assert.equal(none.success, false);
  assert.equal(none.code, "NOT_FOUND");
});
