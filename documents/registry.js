// ============================================================================
// Accounting registry — the 95 documents the books must be able to produce or
// receive, loaded as data.
//
//   index     parsed from the registry markdown (§2 master index) — a build
//             artifact, so the app never depends on markdown formatting
//   coverage  explicit opinions from registry-map.js — covered / partial /
//             missing / not_applicable, each with a reason
//
// The value is the query: what is missing, per layer, with the obligation that
// makes it missing. The registry's cardinal rule is that a filing must be
// derivable from the books, so a Layer-5 gap next to a Layer-2 gap is a
// different risk than a Layer-5 gap on its own.
// ============================================================================

const fs = require("fs");
const path = require("path");

const { db } = require("./config");
const { coverageOf } = require("./registry-map");

const INDEX_PATH = path.join(__dirname, "registry-index.json");
const REGISTRY_VERSION = "v1.1";
const COVERAGE_ORDER = ["covered", "partial", "missing", "not_applicable"];

function loadIndex() {
  return JSON.parse(fs.readFileSync(INDEX_PATH, "utf8"));
}

/**
 * Install/refresh the registry rows. Idempotent: rows are upserted, so a
 * registry change is `npm run registry:sync` + restart, not a migration.
 */
function seed(pat = db()) {
  const exists = pat.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='registry_documents'").get();
  if (!exists) throw new Error("registry_documents missing — run migrations first");

  const index = loadIndex();
  const upsert = pat.prepare(`
    INSERT INTO registry_documents
      (registry_id, name, layer_raw, layer_primary, obligation, retention, coverage, xdoc_types, coverage_note, registry_version, updated_at)
    VALUES (@registry_id, @name, @layer_raw, @layer_primary, @obligation, @retention, @coverage, @xdoc_types, @coverage_note, @registry_version, datetime('now'))
    ON CONFLICT(registry_id) DO UPDATE SET
      name=@name, layer_raw=@layer_raw, layer_primary=@layer_primary, obligation=@obligation,
      retention=@retention, coverage=@coverage, xdoc_types=@xdoc_types, coverage_note=@coverage_note,
      registry_version=@registry_version, updated_at=datetime('now')`);

  const counts = { covered: 0, partial: 0, missing: 0, not_applicable: 0 };
  const run = pat.transaction(() => {
    for (const row of index) {
      const { coverage, types, note } = coverageOf(row.id);
      upsert.run({
        registry_id: row.id,
        name: row.name,
        layer_raw: String(row.layer_raw),
        layer_primary: row.layer_primary,
        obligation: row.obligation,
        retention: row.retention || null,
        coverage,
        xdoc_types: JSON.stringify(types),
        // A gap without a reason is how a deliberate decision gets "fixed" by
        // someone inventing a type later. Never leave it blank.
        coverage_note: note || (coverage === "missing" ? "not yet assessed" : null),
        registry_version: REGISTRY_VERSION,
      });
      counts[coverage]++;
    }
  });
  run();

  return { total: index.length, ...counts, registry_version: REGISTRY_VERSION };
}

function list({ layer = null, coverage = null, ids = null } = {}) {
  const where = [];
  const params = [];
  if (layer) {
    where.push("layer_primary = ?");
    params.push(Number(layer));
  }
  if (coverage) {
    where.push("coverage = ?");
    params.push(coverage);
  }
  if (ids) {
    where.push(`registry_id IN (${ids.map(() => "?").join(",")})`);
    params.push(...ids);
  }
  return db()
    .prepare(`SELECT * FROM registry_documents ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY layer_primary, registry_id`)
    .all(...params)
    .map((r) => ({ ...r, xdoc_types: JSON.parse(r.xdoc_types) }));
}

function get(registryId) {
  const row = db().prepare("SELECT * FROM registry_documents WHERE registry_id = ?").get(registryId);
  return row ? { ...row, xdoc_types: JSON.parse(row.xdoc_types) } : null;
}

/** Which registry documents does a given Xdoc type satisfy? (reverse lookup) */
function forXdocType(typeCode) {
  return list().filter((r) => r.xdoc_types.includes(typeCode));
}

/**
 * Coverage summary: totals per coverage class and per layer, plus the gaps.
 * This is what "which documents are missing" should have been all along.
 */
function coverage() {
  const rows = list();
  const byLayer = {};
  for (const r of rows) {
    const l = (byLayer[r.layer_primary] = byLayer[r.layer_primary] || { covered: 0, partial: 0, missing: 0, not_applicable: 0, total: 0 });
    l[r.coverage]++;
    l.total++;
  }
  const totals = { covered: 0, partial: 0, missing: 0, not_applicable: 0, total: rows.length };
  for (const r of rows) totals[r.coverage]++;

  const addressable = totals.total - totals.not_applicable;
  return {
    totals,
    byLayer,
    percentCovered: addressable ? Math.round(((totals.covered + totals.partial * 0.5) / addressable) * 1000) / 10 : 0,
    gaps: rows
      .filter((r) => r.coverage === "missing" || r.coverage === "partial")
      .map((r) => ({
        registry_id: r.registry_id,
        name: r.name,
        layer: r.layer_primary,
        coverage: r.coverage,
        obligation: r.obligation,
        xdoc_types: r.xdoc_types,
        reason: r.coverage_note,
      })),
  };
}

/**
 * Layer-4/5 readiness: a filing can only be trusted if the layers beneath it can
 * produce its inputs. Returns the count of missing documents a layer depends on.
 */
function dependencies(layer) {
  const rows = list({ layer: Number(layer) });
  const upstream = list().filter((r) => r.layer_primary < Number(layer) && r.coverage === "missing");
  // The shape is stable: a caller reading `own.missing` must get 0, not undefined.
  // "No gaps" and "this key does not exist" are different answers.
  const counts = rows.reduce((a, r) => ({ ...a, [r.coverage]: (a[r.coverage] || 0) + 1 }), {});
  return {
    layer: Number(layer),
    own: {
      covered: counts.covered || 0,
      partial: counts.partial || 0,
      missing: counts.missing || 0,
      not_applicable: counts.not_applicable || 0,
      total: rows.length,
    },
    upstreamMissing: upstream.length,
    upstreamMissingIds: upstream.map((r) => r.registry_id),
  };
}

module.exports = { seed, list, get, coverage, forXdocType, dependencies, loadIndex, COVERAGE_ORDER, REGISTRY_VERSION };
