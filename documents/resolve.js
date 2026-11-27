// ============================================================================
// Item-master resolution (finding F3).
//
// The extractor reads object_ids and SKUs out of a document; nothing resolved
// them to anything. That is the difference between "the text mentions a UUID" and
// "this line is for THAT inventory object".
//
// Resolution is deterministic and ordered: object_id → SKU → exact name → nothing.
// An unresolved line becomes a review item, never a silent null, because a line
// item that quietly loses its object is how a receivable ends up unallocated.
// ============================================================================

const { db } = require("./config");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Resolve one line item against the object master.
 * @returns {{object_id:string|null, sku:string|null, name:string|null, confidence:number, via:string}}
 */
/** The object master is created by server.js, not by migrations — tolerate its absence. */
function hasObjectMaster(pat) {
  try {
    return !!pat.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='objects'").get();
  } catch (_) {
    return false;
  }
}

function resolveLine(item, pat = db()) {
  if (!hasObjectMaster(pat)) {
    return { object_id: null, sku: (item?.identifiers?.skus || [])[0] || null, name: null, confidence: 0, via: "no_object_master" };
  }
  const ids = item?.identifiers?.object_ids || [];
  const skus = item?.identifiers?.skus || [];

  // 1. An object_id is authoritative — it is the warehouse's own identifier.
  for (const candidate of ids) {
    if (!UUID_RE.test(candidate)) continue;
    const row = pat.prepare("SELECT object_id, name, sku, promotion_status FROM objects WHERE object_id = ?").get(candidate);
    if (row) return { object_id: row.object_id, sku: row.sku, name: row.name, confidence: 0.99, via: "object_id", promotion_status: row.promotion_status };
  }

  // 2. SKU is the business key printed on documents.
  for (const candidate of skus) {
    const row = pat.prepare("SELECT object_id, name, sku, promotion_status FROM objects WHERE lower(sku) = lower(?)").get(candidate);
    if (row) return { object_id: row.object_id, sku: row.sku, name: row.name, confidence: 0.95, via: "sku", promotion_status: row.promotion_status };
  }

  // 3. A UUID that is not in the master is worth telling someone about.
  if (ids.length) {
    return { object_id: null, sku: skus[0] || null, name: null, confidence: 0, via: "unknown_object_id", unknown_object_id: ids[0] };
  }

  // 4. Exact-ish name match, last resort.
  const wanted = norm(item?.description);
  if (wanted) {
    const rows = pat.prepare("SELECT object_id, name, sku, promotion_status FROM objects").all();
    for (const row of rows) {
      const n = norm(row.name);
      if (n && (n === wanted || wanted.includes(n) || n.includes(wanted))) {
        return { object_id: row.object_id, sku: row.sku, name: row.name, confidence: 0.7, via: "name", promotion_status: row.promotion_status };
      }
    }
  }

  return { object_id: null, sku: skus[0] || null, name: null, confidence: 0, via: "unresolved" };
}

/**
 * Resolve every line and report what could not be matched.
 * @returns {{lines:object[], resolved:number, unresolved:object[], warnings:object[]}}
 */
function resolveLines(lineItems, pat = db()) {
  if (!hasObjectMaster(pat)) {
    return {
      lines: (Array.isArray(lineItems) ? lineItems : []).map((item) => ({ ...item, resolved: { object_id: null, confidence: 0, via: "no_object_master" } })),
      resolved: 0,
      unresolved: [],
      warnings: [{ code: "OBJECT_MASTER_UNAVAILABLE", message: "the object master is not available, so line items could not be resolved", unresolved: [] }],
    };
  }
  const lines = [];
  const unresolved = [];

  for (const item of Array.isArray(lineItems) ? lineItems : []) {
    const resolved = resolveLine(item, pat);
    lines.push({ ...item, resolved });
    if (!resolved.object_id) unresolved.push({ description: item?.description || null, sku: resolved.sku, via: resolved.via });
  }

  const warnings = [];
  if (unresolved.length) {
    warnings.push({
      code: "LINE_ITEM_UNRESOLVED",
      message: `${unresolved.length} line item(s) do not match the object master: ${unresolved.map((u) => u.sku || u.description || "(unnamed)").join(", ")}`,
      unresolved,
    });
  }

  return { lines, resolved: lines.length - unresolved.length, unresolved, warnings };
}

module.exports = { resolveLine, resolveLines, hasObjectMaster, UUID_RE };
