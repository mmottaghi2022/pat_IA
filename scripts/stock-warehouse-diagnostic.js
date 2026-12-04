#!/usr/bin/env node
// ============================================================================
// stock-warehouse-diagnostic.js — READ-ONLY. Reproduces the tool's warehouse resolution and the Rust core's
// validation query, and prints the identity each side sees. Posts nothing, mutates nothing.
//
//   APP_DB_URL=<dsn> CORE_DB_URL=<dsn> node scripts/stock-warehouse-diagnostic.js WH-North
// ============================================================================
const path = require("node:path");
const { Client } = require(path.join(__dirname, "..", "node_modules/pg"));
const Database = require(path.join(__dirname, "..", "node_modules/better-sqlite3"));

const CODE = process.argv[2] || "WH-North";
const APP = process.env.APP_DB_URL, CORE = process.env.CORE_DB_URL || APP;

async function identity(client, label) {
  const r = await client.query(`SELECT current_database() AS db,
      coalesce(inet_server_addr()::text,'local') AS host, coalesce(inet_server_port(),0) AS port`);
  return { boundary: label, ...r.rows[0] };
}

(async () => {
  const app = new Client({ connectionString: APP }); await app.connect();
  const core = new Client({ connectionString: CORE }); await core.connect();
  const pat = new Database(path.join(__dirname, "..", "pat.db"), { readonly: true });

  // --- boundary 1: the application tool ------------------------------------------------------------
  const sqliteHit = pat.prepare("SELECT warehouse_id, code FROM warehouses WHERE upper(code) = ? AND active = 1 LIMIT 1")
    .get(String(CODE).toUpperCase());
  let appResolved = null, appSource = null;
  if (sqliteHit) { appResolved = sqliteHit.warehouse_id; appSource = "sqlite.warehouses"; }
  else {
    const r = await app.query(
      "SELECT warehouse_id, name, is_active FROM core.warehouses WHERE is_active AND (lower(name) = lower($1) OR warehouse_id::text = $1) LIMIT 1", [CODE]);
    if (r.rows[0]) { appResolved = r.rows[0].warehouse_id; appSource = "core.warehouses (app pool)"; }
  }
  const appId = await identity(app, "app");
  const appRow = appResolved
    ? (await app.query("SELECT warehouse_id, name, is_active FROM core.warehouses WHERE warehouse_id::text = $1", [appResolved])).rows[0] || null
    : null;

  // --- boundary 2: the Rust core (same query stock.rs runs, against the service's database) --------
  const coreId = await identity(core, "service");
  const candidates = [appResolved].filter(Boolean);
  const coreCheck = candidates.length
    ? (await core.query("SELECT count(*)::int AS n FROM core.warehouses WHERE warehouse_id::text = ANY($1::text[]) AND is_active = true", [candidates])).rows[0].n
    : 0;
  const coreRow = appResolved
    ? (await core.query("SELECT warehouse_id, name, is_active FROM core.warehouses WHERE warehouse_id::text = $1", [appResolved])).rows[0] || null
    : null;
  const coreAnyRow = (await core.query("SELECT warehouse_id, name, is_active FROM core.warehouses ORDER BY name LIMIT 3")).rows;

  const report = {
    requested_code: CODE,
    app_boundary: { database: appId, resolved_warehouse_id: appResolved, resolved_via: appSource,
      row_in_app_db: appRow, scope: { tenant: process.env.PAT_TENANT_ID || null, organisation: process.env.PAT_ORGANISATION_ID || null } },
    rust_boundary: { database: coreId, received_warehouse_id: appResolved,
      validation_query: "SELECT count(*) FROM core.warehouses WHERE warehouse_id::text = ANY($1) AND is_active = true",
      count_matched: coreCheck, expected: candidates.length, row_in_service_db: coreRow },
    service_db_warehouses: coreAnyRow,
    verdict: (() => {
      if (!appResolved) return "D_NO_APP_RESOLUTION";
      if (appId.db !== coreId.db || appId.port !== coreId.port) return "B_DIFFERENT_DATABASES";
      if (coreCheck === candidates.length) return "MATCH_ACCEPTED_BY_CORE";
      if (!coreRow) return "A_ID_NOT_IN_SERVICE_DB";
      if (!coreRow.is_active) return "C_INACTIVE_IN_SERVICE_DB";
      return "D_OTHER";
    })(),
  };
  console.log(JSON.stringify(report, null, 1));
  await app.end(); await core.end(); pat.close();
})().catch((e) => { console.error("DIAGNOSTIC FAILED:", e.message); process.exit(1); });
