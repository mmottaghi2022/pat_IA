// ============================================================================
// A .env loader — thirty lines, no dependency.
//
// Debug_1 M10: `.env.example` documented the whole configuration and nothing ever read
// `.env`, so copying the example produced no effect and every setting had to be exported
// by hand. `dotenv` is a fine package; it is also 4 KB of code for this.
//
// Rules, deliberately narrow:
//   · `KEY=value`, optional surrounding quotes, `#` comments, blank lines ignored;
//   · an existing process.env value WINS — a real environment must not be overridden by a
//     file that happens to sit in the directory;
//   · no expansion, no multiline, no JSON. A config file that needs those is a program.
// ============================================================================

const fs = require("fs");
const path = require("path");

function parse(text) {
  const out = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) out[key] = value;
  }
  return out;
}

/** Load `.env` from the project root (or PAT_ENV_FILE). Returns the keys applied. */
function load({ file = process.env.PAT_ENV_FILE || path.join(__dirname, "..", ".env"), env = process.env } = {}) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (_) {
    return { file, applied: [], missing: true };
  }
  const parsed = parse(text);
  const applied = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (env[key] !== undefined && env[key] !== "") continue; // the real environment wins
    env[key] = value;
    applied.push(key);
  }
  return { file, applied, missing: false };
}

module.exports = { load, parse };
