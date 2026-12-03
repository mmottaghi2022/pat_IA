// ============================================================================
// Document harness — configuration + shared context.
//
// Every module reads its handles from here instead of requiring server.js, so
// the harness has no circular dependency and can be exercised by tests with a
// throwaway SQLite DB and storage root.
//
// Local-only by design: there is no outbound network call anywhere in this
// module besides the Docling URL below.
// ============================================================================

const path = require("path");

const int = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : d;
};

function buildConfig(env = process.env) {
  const projectRoot = path.resolve(__dirname, "..");
  return {
    // --- storage ---------------------------------------------------------
    // Deliberately NOT served: server.js installs a deny rule for /var before
    // express.static('.'). Nothing outside this root is ever read or written.
    storageRoot: path.resolve(env.PAT_DOCUMENT_ROOT || path.join(projectRoot, "var", "documents")),
    intakeRoot: path.resolve(env.PAT_INTAKE_DIR || path.join(projectRoot, "var", "intake")),
    // --- intake limits ---------------------------------------------------
    maxBytes: int(env.DOC_MAX_BYTES, 25 * 1024 * 1024),
    maxPages: int(env.DOC_MAX_PAGES, 50),
    maxFilename: int(env.DOC_MAX_FILENAME, 200),
    allowedExtensions: (env.DOC_ALLOWED_EXTENSIONS ||
      "pdf,png,jpg,jpeg,tif,tiff,docx,xlsx,pptx,txt,md,xml")
      .split(",")
      .map((s) => s.trim().toLowerCase().replace(/^\./, ""))
      .filter(Boolean),
    // --- conversion ------------------------------------------------------
    doclingUrl: (env.DOCLING_URL || "http://127.0.0.1:5001").replace(/\/+$/, ""),
    doclingApiKey: env.DOCLING_API_KEY || "",
    doclingTimeoutMs: int(env.DOCLING_TIMEOUT_MS, 180000),
    doclingPollMs: int(env.DOCLING_POLL_MS, 1000),
    doclingOcr: (env.DOCLING_OCR || "auto") === "true" ? "on" : (env.DOCLING_OCR || "auto"),
    doclingTableMode: env.DOCLING_TABLE_MODE || "accurate",
    doclingImageExport: env.DOCLING_IMAGE_EXPORT || "placeholder",
    converterVersion: env.DOCLING_VERSION || "", // pinned tag, recorded as provenance
    maxAttempts: int(env.DOC_MAX_ATTEMPTS, 2),
    // --- behaviour -------------------------------------------------------
    watchIntake: env.DOC_WATCH_INTAKE === "1",
    scanCommand: env.DOC_SCAN_COMMAND || "", // e.g. "clamdscan --no-summary -"
    apiToken: env.PAT_API_TOKEN || "",
    // TAXDOC_FX: tax declarations must be stated in the entity's functional
    // currency (IAS 21.8). Configurable per deployment.
    functionalCurrency: (env.PAT_FUNCTIONAL_CURRENCY || "USD").toUpperCase(),
    // FX boundary model (documents/FX_TRANSLATION_RULES.md §9). The presentation currency is the
    // currency statements are translated into; when it differs from the functional currency the
    // difference is a translation reserve in equity (IAS 21.38-43), not profit. Defaults to the
    // functional currency, which makes presentation a no-op until someone sets it.
    presentationCurrency: (env.PAT_PRESENTATION_CURRENCY || env.PAT_FUNCTIONAL_CURRENCY || "USD").toUpperCase(),
    // How stale a rate may be before lookup refuses it. Three days by default: a rate from last
    // quarter is not a spot rate, it is an assumption, and an assumption in the ledger is a defect.
    fxRateMaxAgeDays: int(env.PAT_FX_MAX_AGE_DAYS, 3),
    allowRemote: env.PAT_ALLOW_REMOTE === "1",
  };
}

let ctx = {
  config: buildConfig(),
  pat: null,
  pool: null,
};

function configure(handles = {}) {
  if (handles.pat) ctx.pat = handles.pat;
  if (handles.pool) ctx.pool = handles.pool;
  if (handles.config) ctx.config = { ...ctx.config, ...handles.config };
  return ctx;
}

function getConfig() {
  return ctx.config;
}

/** SQLite handle. Throws a readable error instead of a null deref. */
function db() {
  if (!ctx.pat) throw new Error("document harness not configured — call configure({ pat }) first");
  return ctx.pat;
}

/** Postgres pool, or null when the core DB is unavailable. */
function pg() {
  return ctx.pool || null;
}

module.exports = { buildConfig, configure, getConfig, db, pg, ctx };
