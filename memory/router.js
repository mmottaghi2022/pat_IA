// ============================================================================
// Router — deterministic message intake (Stage 0).
// Classifies intent and extracts entities by matching against the existing
// tables. Runs BEFORE the LLM; the LLM never chooses its own context.
// ============================================================================

function classifyIntent(text) {
  const t = " " + String(text).toLowerCase() + " ";
  // Document work first: "read this invoice" must not be read as a purchase request.
  // Document work first: "read this invoice" must not be read as a purchase request.
  // The vocabulary covers the harness, the Xdoc catalog, the registry, statements,
  // registers, retention and the secretary register — all of it is the same intent.
  if (/(document|invoice|receipt|bank statement|statement|pdf|scan|ingest|converted|docling|bill|xdoc|secretary|register|retention|coverage|balance sheet|trial balance|aging|vat return|tax return|financial statement)\b/.test(t) &&
      /(upload|ingest|convert|document|invoice|receipt|statement|pdf|scan|summar|extract|validat|read|check|where|status|show|list|render|propose|what|which|how much)/.test(t)) {
    return "document";
  }
  if (/(need|order|purchase|buy|procure|rfq|quote|price inquiry|\bpi\b)/.test(t)) return "purchase_request";
  if (/(approve|reject|confirm|sign|review)/.test(t) && /(amendment|object|party|pending|hil)/.test(t)) return "hil_review";
  if (/(task|followup|todo|what.*open|deadline|my tasks)/.test(t)) return "query";
  if (/(workflow|advance|step|route|amend)/.test(t)) return "workflow_action";
  if (/(balance|ledger|cash|money|bank|treasury)/.test(t)) return "ledger_query";
  return "chat";
}

function extractQuantities(text) {
  const out = [];
  const re = /(\d+)\s*(?:pcs|pieces|units|pc|ea)?/gi;
  let m;
  while ((m = re.exec(text))) {
    const n = parseInt(m[1], 10);
    if (n > 0 && n < 1000000) out.push(n);
  }
  return out;
}

/** Normalize a name for fuzzy matching: lowercase, non-alphanumerics → spaces,
 *  collapse whitespace, trim. */
function normalize(name) {
  return String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Match an entity name against the message. First try the full normalized name
 *  as a substring, then fall back to token overlap (a token of one is a substring
 *  of the other — e.g. 'frontlights' matches 'front'). */
function nameMatches(name, lowerText) {
  if (!name) return false;
  const n = normalize(name);
  const text = String(lowerText || "").toLowerCase();
  if (!n) return false;
  if (text.includes(n)) return true;

  const nameTokens = n.split(" ").filter((w) => w.length >= 3);
  const textTokens = normalize(text).split(" ").filter((w) => w.length >= 3);
  return nameTokens.some((nt) => textTokens.some((tt) => nt.includes(tt) || tt.includes(nt)));
}

/** Route a raw message into an envelope: { intent, entities, quantities, confidence }. */
async function route(message, db) {
  const text = String(message || "");
  const lower = text.toLowerCase();
  const entities = { objects: [], parties: [], persons: [], skills: [] };

  // Objects (SQLite)
  const objects = db.pat.prepare("SELECT object_id, name, object_type, sku, promotion_status FROM objects").all();
  for (const o of objects) {
    if (nameMatches(o.name, lower)) entities.objects.push(o);
  }

  // Parties (Postgres) + pending (SQLite)
  try {
    const parties = (await db.pool.query("SELECT party_id, name, party_type FROM core.parties")).rows;
    for (const p of parties) {
      if (nameMatches(p.name, lower)) entities.parties.push({ ...p, pending_id: null });
    }
  } catch (_) {}
  const pending = db.pat.prepare("SELECT pending_id, name, party_type, promotion_status FROM pending_parties").all();
  for (const p of pending) {
    if (nameMatches(p.name, lower)) entities.parties.push({ party_id: null, name: p.name, party_type: p.party_type, pending_id: p.pending_id });
  }

  // Persons (SQLite)
  const persons = db.pat.prepare("SELECT person_id, name, role FROM persons").all();
  for (const p of persons) {
    if (nameMatches(p.name, lower)) entities.persons.push(p);
  }

  // Skills (SQLite)
  const skills = db.pat.prepare("SELECT skill_id, name, version, status FROM skills").all();
  for (const s of skills) {
    if (nameMatches(s.name, lower)) entities.skills.push(s);
  }

  const quantities = extractQuantities(text);
  const intent = classifyIntent(text);
  const confidence = entities.objects.length || entities.parties.length || entities.skills.length ? 0.9 : 0.5;

  return { intent, entities, quantities, confidence };
}

module.exports = { route, classifyIntent, extractQuantities, normalize, nameMatches };
