// ============================================================================
// Deterministic BOM parser — converts indented/raw-text BOMs into explicit
// parent→child→qty rows BEFORE the LLM sees them, so indentation ambiguity
// never causes the LLM to mis-nest components.
// ============================================================================

/**
 * Parse a raw-text BOM into flat rows [{ parent, child, qty, type }].
 * Handles:
 *   Electric Scooter (SCOOT-100) — finished      (root: no qty)
 *     1× Frame Assembly (SCOOT-FRAME) — wip      (indented child)
 *        4× M8 Bolt (BOLT-M8) — raw              (deeper child)
 * and flat lines like "BOM SCOOT-100: SCOOT-FRAME qty 1".
 * Returns null if the text doesn't look like a BOM.
 */
function parseBom(text) {
  const lines = String(text || "").split("\n");
  const items = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const indent = (line.match(/^\s*/) || [""])[0].length;

    // "1× Name (SKU) — type"  (or "1x", "1*")
    const child = trimmed.match(/^(\d+)\s*[×xX*]\s*(.+?)\s*\(([A-Za-z0-9_.-]+)\)(?:\s*[-–—:]\s*([A-Za-z]+))?$/);
    if (child) {
      items.push({
        indent,
        qty: parseInt(child[1], 10),
        name: child[2].trim(),
        sku: child[3],
        type: (child[4] || "raw").toLowerCase(),
      });
      continue;
    }

    // "Name (SKU) — type"  (root/output line, no quantity)
    const root = trimmed.match(/^(.+?)\s*\(([A-Za-z0-9_.-]+)\)(?:\s*[-–—:]\s*([A-Za-z]+))?$/);
    if (root) {
      items.push({
        indent,
        qty: 1,
        name: root[1].trim(),
        sku: root[2],
        type: (root[3] || "finished").toLowerCase(),
      });
      continue;
    }

    // Flat tagged: "BOM SCOOT-100: SCOOT-FRAME qty 1, MOTOR-500W qty 2"
    const flat = trimmed.match(/^(?:BOM\s+)?([A-Za-z0-9_.-]+)\s*:\s*(.+)$/i);
    if (flat) {
      const parentSku = flat[1];
      const parts = flat[2].split(/[,;]/);
      for (const part of parts) {
        const pm = part.trim().match(/^([A-Za-z0-9_.-]+)\s*(?:qty\s*|×|x)?\s*(\d+)?/i);
        if (pm) {
          items.push({
            indent: 1,
            qty: pm[2] ? parseInt(pm[2], 10) : 1,
            name: pm[1],
            sku: pm[1],
            type: "raw",
            flatParent: parentSku,
          });
        }
      }
    }
  }

  if (items.length < 2) return null;

  // Build parent→child rows using an indent stack.
  const stack = []; // { indent, sku }
  const rows = [];
  for (const item of items) {
    let parent = null;
    if (item.flatParent) {
      parent = item.flatParent;
    } else {
      while (stack.length && stack[stack.length - 1].indent >= item.indent) stack.pop();
      parent = stack.length ? stack[stack.length - 1].sku : null;
    }
    rows.push({ parent, child: item.sku, name: item.name, qty: item.qty, type: item.type });
    stack.push({ indent: item.indent, sku: item.sku });
  }

  return rows;
}

/** Format parsed rows into a compact, unambiguous string for the LLM. */
function formatBom(rows) {
  const byParent = {};
  for (const r of rows) {
    const k = r.parent || "__root__";
    (byParent[k] = byParent[k] || []).push(`${r.child} ×${r.qty} (${r.type})`);
  }
  return Object.entries(byParent)
    .map(([k, v]) => (k === "__root__" ? "output " + v.join(", ") : `${k} → ${v.join(", ")}`))
    .join("; ");
}

module.exports = { parseBom, formatBom };
