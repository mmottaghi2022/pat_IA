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
const search = require("./search");
const xdocs = require("./xdocs");
const registry = require("./registry");
const statements = require("./statements");
const registers = require("./registers");
const retention = require("./retention");
const auditfile = require("./auditfile");
const resolve = require("./resolve");
const houseSecretary = require("./house_secretary");
const workcost = require("./workcost");
const production = require("./production");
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

  // Install/refresh the system-default Xdoc catalog (idempotent; never clobbers
  // a type a human has edited or deprecated).
  let xdocSeed = { created: 0, updated: 0, skipped: 0 };
  try {
    xdocSeed = xdocs.seed(pat);
  } catch (err) {
    console.error("[documents] xdoc catalog seed failed:", err.message);
  }

  // Crash recovery before anything new is accepted: a document that entered the
  // system must never be silently stranded (queued forever, or stuck
  // 'converting' because the process that owned it died).
  let recovery = { requeued: 0, interrupted: 0, queued: 0, stranded: [] };
  try {
    recovery = pipeline.resumeQueued({ actor: "boot" });
    if (recovery.requeued || recovery.interrupted) {
      console.log(
        `[documents] recovery: ${recovery.requeued} requeued, ${recovery.interrupted} failed, ${recovery.queued} pending`
      );
    }
  } catch (err) {
    console.error("[documents] recovery failed:", err.message);
  }

  // House secretary: places + the default custody workflow.
  let hsSeed = { places: 0, workflows: 0 };
  try {
    hsSeed = houseSecretary.seed(pat);
  } catch (err) {
    console.error("[documents] house secretary seed failed:", err.message);
  }

  // Retention policies (Layer 6 defaults from the registry's §6 column).
  try {
    retention.seed(pat);
  } catch (err) {
    console.error("[documents] retention seed failed:", err.message);
  }

  // Accounting registry coverage (95 documents across six layers). Data, not prose.
  let registrySeed = { total: 0 };
  try {
    registrySeed = registry.seed(pat);
  } catch (err) {
    console.error("[documents] registry seed failed:", err.message);
  }

  if (watch) {
    try {
      pipeline.startWatcher();
    } catch (err) {
      console.error("[documents] intake watcher disabled:", err.message);
    }
  }
  return { ...migrations, recovery, xdocs: xdocSeed, registry: registrySeed, houseSecretary: hsSeed };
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
  search,
  xdocs,
  registry,
  statements,
  registers,
  retention,
  auditfile,
  resolve,
  houseSecretary,
  workcost,
  production,
  audit,
  pipeline,
  tools,
  routes: () => routes.createRouter(),
  requireAuth: routes.requireAuth,
  runMigrations,
};
