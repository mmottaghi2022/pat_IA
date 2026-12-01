// ============================================================================
// Warehouse master — the identifier a movement has to point at.
//
// A goods receipt cannot invent a UUID. It has to resolve the code the paper
// prints ("Warehouse D", "WH-1") to a row that exists, or refuse. Resolution is
// exact on the code, then exact on the name, then nothing: a fuzzy match on a
// warehouse is a movement into the wrong stock location, and stock that is in the
// wrong location is stock that does not exist.
// ============================================================================

const crypto = require("crypto");
const { db } = require("./config");

const norm = (s) => String(s || "").trim().toUpperCase().replace(/^WAREHOUSE\s+/i, "").replace(/\s+/g, " ");

/**
 * @returns {{warehouse_id:string, code:string, name:string, site:string|null}|null}
 */
function resolve(codeOrName, { activeOnly = true } = {}) {
  const wanted = norm(codeOrName);
  if (!wanted) return null;
  const rows = db().prepare(`SELECT * FROM warehouses ${activeOnly ? "WHERE active = 1" : ""}`).all();
  const byCode = rows.find((r) => norm(r.code) === wanted);
  if (byCode) return { ...byCode, via: "code" };
  const byName = rows.find((r) => norm(r.name) === wanted);
  if (byName) return { ...byName, via: "name" };
  return null;
}

function list({ activeOnly = true } = {}) {
  return db()
    .prepare(`SELECT * FROM warehouses ${activeOnly ? "WHERE active = 1" : ""} ORDER BY code`)
    .all();
}

function add({ code, name = null, site = null, workCenterCode = null }) {
  if (!code || !String(code).trim()) throw new Error("a warehouse needs a code");
  const existing = db().prepare("SELECT * FROM warehouses WHERE code = ?").get(String(code).trim());
  if (existing) return existing;
  const row = {
    warehouse_id: crypto.randomUUID(),
    code: String(code).trim(),
    name: name || `Warehouse ${String(code).trim()}`,
    site,
    work_center_code: workCenterCode,
  };
  db()
    .prepare("INSERT INTO warehouses (warehouse_id, code, name, site, work_center_code) VALUES (?,?,?,?,?)")
    .run(row.warehouse_id, row.code, row.name, row.site, row.work_center_code);
  return row;
}

/** Deactivate, never delete: movements cite this row forever. */
function deactivate(code) {
  const row = db().prepare("SELECT * FROM warehouses WHERE code = ?").get(String(code).trim());
  if (!row) throw new Error(`unknown warehouse ${code}`);
  db().prepare("UPDATE warehouses SET active = 0, deactivated_at = datetime('now') WHERE code = ?").run(String(code).trim());
  return { ...row, active: 0 };
}

module.exports = { resolve, list, add, deactivate, norm };
