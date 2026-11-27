#!/usr/bin/env node
// ============================================================================
// Verify the local Docling Serve against what the harness expects.
//
//   npm run documents:check
//
// Reads the RUNNING service's /openapi.json (never a hardcoded assumption) and
// prints the endpoint + option mapping the harness will use. Exits non-zero if
// the deployed version is incompatible, so a silent image bump fails loudly
// here instead of halfway through an invoice.
// ============================================================================

const documents = require("../documents");
const { getConfig } = require("../documents/config");

(async () => {
  const cfg = getConfig();
  console.log(`Docling URL : ${cfg.doclingUrl}`);
  console.log(`Pinned tag  : ${cfg.converterVersion || "(not set — set DOCLING_VERSION)"}`);
  console.log(`Storage root: ${cfg.storageRoot}`);
  console.log(`Intake dir  : ${cfg.intakeRoot} (watch=${cfg.watchIntake})`);
  console.log("");

  try {
    const info = await documents.docling.probe({ force: true });
    console.log("✔ reachable");
    console.log(`  title           : ${info.title}`);
    console.log(`  version         : ${info.version || "(not reported)"}`);
    console.log(`  convert path    : ${info.createPath}`);
    console.log(`  media type      : ${info.mediaType}`);
    console.log(`  async task API  : ${info.isAsync ? `yes (${info.pollPath} -> ${info.resultPath})` : "no (synchronous)"}`);
    console.log(`  file field      : ${info.fileField || "(server-side path only)"}`);
    console.log(`  auth scheme     : ${info.authHeader ? `${info.authHeader.kind} via ${info.authHeader.name}` : "none declared"}`);
    console.log(`  declared options: ${info.optionKeys.join(", ")}`);

    const built = documents.docling.buildOptions(info);
    console.log("");
    console.log("Request options the harness will send:");
    console.log("  " + JSON.stringify(built.options));
    if (built.warnings.length) {
      console.log("");
      for (const w of built.warnings) console.log("  ! " + w);
    }
    if (cfg.converterVersion && info.version && cfg.converterVersion !== info.version && !info.version.includes(cfg.converterVersion)) {
      console.log("");
      console.log(`  ! DOCLING_VERSION=${cfg.converterVersion} does not match the running service (${info.version}).`);
      console.log("    Provenance would record a different version than the one converting.");
    }
    if (info.authHeader && !cfg.doclingApiKey) {
      console.log("");
      console.log("  ! The service declares API-key auth but DOCLING_API_KEY is empty.");
    }
    process.exit(0);
  } catch (err) {
    console.error(`✗ ${err.code || "ERROR"}: ${err.message}`);
    if (err.detail) console.error("  " + JSON.stringify(err.detail).slice(0, 600));
    console.error("");
    console.error("Start the converter first:");
    console.error("  docker compose -f docker-compose.docling.yml up -d");
    process.exit(1);
  }
})();
