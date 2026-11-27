#!/usr/bin/env node
// ============================================================================
// Parse the accounting registry (§2 master index) into a committed JSON index.
//
//   npm run registry:sync
//
// Why a build step instead of parsing at boot: the registry is prose owned by a
// different agent (cons_acc). The app must not fail because a markdown table
// gained a column, and a regenerated index shows up as a diff someone reviews.
// `tests/registry.test.js` fails if the committed JSON drifts from the markdown.
//
// Output: documents/registry-index.json
//   [{ id, name, layer_raw, layer_primary, obligation, retention }]
// ============================================================================

const fs = require("fs");
const path = require("path");

const REGISTRY = path.join(__dirname, "..", "documents", "ACCOUNTING_DOCUMENTS_REGISTRY.md");
const OUT = path.join(__dirname, "..", "documents", "registry-index.json");

const LAYER_PREFIX = { SD: 1, BE: 2, GL: 3, FS: 4, TX: 5, RT: 6 };

/** Parse the master index table out of the registry markdown. */
function parseRegistry(markdown) {
  const start = markdown.indexOf("## 2. Master index");
  if (start === -1) throw new Error("registry: '## 2. Master index' section not found");
  const rest = markdown.slice(start);
  const end = rest.indexOf("\n---");
  const section = end === -1 ? rest : rest.slice(0, end);

  const rows = [];
  for (const line of section.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    const cells = trimmed.split("|").slice(1, -1).map((c) => c.trim());
    if (cells.length < 5) continue;
    const [id, name, layerRaw, obligation, retention] = cells;
    if (!/^(SD|BE|GL|FS|TX|RT)-[A-Z0-9]+/i.test(id)) continue;

    const prefix = id.split("-")[0].toUpperCase();
    const firstNumber = parseInt(String(layerRaw).match(/\d+/)?.[0] || "", 10);
    rows.push({
      id,
      name,
      layer_raw: layerRaw,
      layer_primary: Number.isFinite(firstNumber) ? firstNumber : LAYER_PREFIX[prefix] || 0,
      obligation,
      retention,
    });
  }

  if (!rows.length) throw new Error("registry: master index parsed zero rows");

  // Duplicate ids would silently overwrite each other on seed.
  const seen = new Set();
  for (const r of rows) {
    if (seen.has(r.id)) throw new Error(`registry: duplicate id ${r.id}`);
    seen.add(r.id);
  }
  return rows;
}

function main() {
  const markdown = fs.readFileSync(REGISTRY, "utf8");
  const rows = parseRegistry(markdown);
  fs.writeFileSync(OUT, JSON.stringify(rows, null, 2) + "\n");

  const byLayer = rows.reduce((a, r) => ({ ...a, [r.layer_primary]: (a[r.layer_primary] || 0) + 1 }), {});
  console.log(`registry index: ${rows.length} documents → ${path.relative(process.cwd(), OUT)}`);
  console.log("by layer:", Object.entries(byLayer).sort().map(([l, n]) => `L${l}=${n}`).join(" "));
}

if (require.main === module) main();
module.exports = { parseRegistry, OUT, REGISTRY };
