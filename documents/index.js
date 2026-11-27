// ============================================================================
// Document harness — public entry point.
//
// server.js calls configure() once after its own DB init, then mounts routes()
// and lets executeTool() delegate the eight document tools here.
// ============================================================================

const { configure, getConfig, db, pg } = require("./config");
const { runMigrations } = require("../migrations");
const store = require("./store");
const intake = require("./intake");
const docling = require("./docling");
const extract = require("./extract");
const validate = require("./validate");
const audit = require("./audit");
const pipeline = require("./pipeline");
const tools = require("./tools");
const routes = require("./routes");

/**
 * Wire the harness to the running app.
 * @param {{pat:object, pool?:object, migrate?:boolean, watch?:boolean}} handles
 */
function setup({ pat, pool = null, migrate = true, watch = true } = {}) {
  configure({ pat, pool });
  const migrations = migrate ? runMigrations(pat) : { applied: [] };
  store.ensureRoots();
  if (watch) {
    try {
      pipeline.startWatcher();
    } catch (err) {
      console.error("[documents] intake watcher disabled:", err.message);
    }
  }
  return migrations;
}

module.exports = {
  setup,
  configure,
  getConfig,
  db,
  pg,
  store,
  intake,
  docling,
  extract,
  validate,
  audit,
  pipeline,
  tools,
  routes: () => routes.createRouter(),
  requireAuth: routes.requireAuth,
  runMigrations,
};
