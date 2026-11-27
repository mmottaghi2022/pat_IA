// ============================================================================
// Migration runner — SQLite (`pat.db`), forward-only, PRAGMA user_version.
//
// The rest of the app still bootstraps its tables with inline
// CREATE TABLE IF NOT EXISTS (server.js initDb). New work goes here so each
// change is reviewable and idempotent; initDb() calls runMigrations() so an
// existing pat.db upgrades in place without losing data.
// ============================================================================

const fs = require("fs");
const path = require("path");

const MIGRATIONS_DIR = __dirname;

/** Apply every .sql file whose sequence number is above PRAGMA user_version. */
function runMigrations(pat) {
  if (!pat) throw new Error("runMigrations: sqlite handle required");

  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .sort();

  const current = pat.pragma("user_version", { simple: true }) || 0;
  const applied = [];

  for (const file of files) {
    const version = parseInt(file.split("_")[0], 10);
    if (!Number.isFinite(version) || version <= current) continue;

    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    // One transaction per migration: a half-applied schema is worse than a retry.
    const apply = pat.transaction(() => {
      pat.exec(sql);
      pat.pragma(`user_version = ${version}`);
    });
    apply();
    applied.push(file);
  }

  return { from: current, to: pat.pragma("user_version", { simple: true }), applied };
}

module.exports = { runMigrations };
