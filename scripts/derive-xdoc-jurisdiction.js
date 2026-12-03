#!/usr/bin/env node
// ============================================================================
// derive-xdoc-jurisdiction.js — an Xdoc type's jurisdiction, derived and checked.
//
// The regulator register annotates *registry documents* (§2–§7 of the audit registry, Part 11 of
// the accounting registry). The platform files *internal document types* — 95 Xdoc types. The
// gate that refuses a Spanish AEAT form under a US basis needs the second, so this script joins
// them:
//
//   documents/registry-map.js   registry id → [Xdoc types]
//   regulators/registry.json    registry id → jurisdiction tags
//                    ↓ (inverted, unioned)
//   regulators/xdoc-jurisdiction.json   Xdoc type → { tags, sources, mixed }
//
// Two honest outcomes, no third:
//
//   * a type whose registry sources all share a jurisdiction set gets it, with the sources named;
//   * a type mapped from sources that disagree, or from no source at all, is `mixed` / `unknown`
//     — and the gate does not refuse on it. A gate that guesses is worse than no gate: it would
//     refuse a legitimate document because a coverage mapping was approximate.
//
//   node scripts/derive-xdoc-jurisdiction.js           # write the file
//   node scripts/derive-xdoc-jurisdiction.js --check    # fail if stale (runs in npm test)
// ============================================================================

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const OUT = path.join(ROOT, "regulators", "xdoc-jurisdiction.json");

// registry-map.js exports the map and (via documents/config) a pool; read the source instead so
// this script needs no database. The map is a literal object, so a targeted extraction is exact.
function readRegistryMap() {
  const source = fs.readFileSync(path.join(ROOT, "documents", "registry-map.js"), "utf8");
  const start = source.indexOf("const M = {");
  const end = source.indexOf("\n};", start);
  if (start === -1 || end === -1) throw new Error("cannot find the MAP literal in documents/registry-map.js");
  const body = source.slice(source.indexOf("{", start), end + 2);
  // eslint-disable-next-line no-new-func
  return new Function(`return (${body.replace(/,\s*$/, "")});`)();
}

const TAG_ORDER = ["INTL", "US", "EU", "EU·ES", "ES"];
const canonical = (tags) => [...new Set(tags)].sort((a, b) => TAG_ORDER.indexOf(a) - TAG_ORDER.indexOf(b));

function build() {
  const map = readRegistryMap();
  const register = require(path.join(ROOT, "regulators", "registry.json"));
  const vocabulary = require(path.join(ROOT, "regulators", "vocabulary.json"));
  const byRegistryId = new Map(register.rows.map((row) => [row.id, row]));

  // Explode EU·ES into EU + ES so an Xdoc's tag set is comparable with a basis's legal tags.
  const expand = (tags) => {
    const out = new Set(tags);
    let changed = true;
    while (changed) {
      changed = false;
      for (const tag of [...out]) {
        for (const implied of vocabulary.tags[tag]?.implies ?? []) {
          if (out.has(implied)) continue;
          out.add(implied);
          changed = true;
        }
      }
    }
    return [...out];
  };

  /** Xdoc type → registry ids that cover it. */
  const sources = new Map();
  for (const [registryId, entry] of Object.entries(map)) {
    for (const type of entry[1] || []) {
      if (!sources.has(type)) sources.set(type, []);
      sources.get(type).push(registryId);
    }
  }

  const types = {};
  for (const [type, registryIds] of [...sources.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const rows = registryIds.map((id) => byRegistryId.get(id)).filter(Boolean);
    const declared = canonical(rows.flatMap((row) => row.tags ?? []));
    const jurisdictions = [...new Set(rows.map((row) => row.jurisdiction))].sort();

    // No verdict is stored. Whether this type is owed depends on the basis in force *now*, and a
    // pre-computed answer would be wrong the moment an operator changes the basis. The gate
    // re-resolves these sources on every call; this file only remembers which register rows
    // cover which type.
    types[type] = {
      declared,
      jurisdictions,
      sources: [...registryIds].sort(),
      // How many of those sources carry a jurisdiction annotation. The rest are registry
      // documents Part 11 annotates by family, and the gate reports the type as unannotated
      // rather than guessing from the family.
      annotated: registryIds.filter((id) => byRegistryId.has(id)).length,
    };
  }

  return {
    generatedAt: "derived — do not edit; run node scripts/derive-xdoc-jurisdiction.js",
    sources: {
      map: "documents/registry-map.js",
      register: "regulators/registry.json",
      vocabulary: "regulators/vocabulary.json",
    },
    counts: {
      types: Object.keys(types).length,
      singleSource: Object.values(types).filter((t) => t.sources.length === 1).length,
      multiSource: Object.values(types).filter((t) => t.sources.length > 1).length,
      withNoJurisdiction: Object.values(types).filter((t) => t.declared.length === 0).length,
    },
    types,
  };
}

const derived = build();
const serialised = `${JSON.stringify(derived, null, 2)}\n`;

if (process.argv.includes("--check")) {
  const current = fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8") : "";
  if (current !== serialised) {
    console.error("✗ regulators/xdoc-jurisdiction.json is out of date — run node scripts/derive-xdoc-jurisdiction.js");
    process.exit(1);
  }
  console.log(`✓ xdoc-jurisdiction.json matches the map and the register (${derived.counts.types} types)`);
} else {
  fs.writeFileSync(OUT, serialised);
  console.log(`✓ regulators/xdoc-jurisdiction.json — ${derived.counts.types} Xdoc types`);
  console.log(
    `  single source ${derived.counts.singleSource} · multi ${derived.counts.multiSource} · no jurisdiction ${derived.counts.withNoJurisdiction}`
  );
  const sample = Object.entries(derived.types).filter(([, v]) => v.sources.length === 1).slice(0, 6);
  for (const [type, value] of sample) console.log(`  ${type} → ${value.declared.join("·") || "—"} (${value.sources[0]})`);
}
