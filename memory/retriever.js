// ============================================================================
// Retriever (RAG over structured memory) — L2.
// Given the router's envelope, assembles ONLY the relevant context: matched
// skill + decision points, entity completeness bundles, recent decisions
// (precedents), open tasks, and the matching active workflow.
// ============================================================================

const { computeCompleteness } = require("./schemas");

const DOCUMENT_LIMIT = 6;

/**
 * Read a table that may not exist yet (a fresh pat.db, or a bare test database).
 * A missing table means "no context here", not "no context at all" — the packet
 * must degrade, not throw, or every caller needs a full schema fixture.
 */
const q = (fn, fallback) => {
  try {
    return fn();
  } catch (_) {
    return fallback;
  }
};

/**
 * Page-cited document snippets for this turn.
 *
 * Deliberately lexical (FTS5) and deliberately small: the evidence goes in the
 * prompt, so it must be short, cited and relevant. Anything bigger is a tool call
 * the model can make itself (search_document_content / get_document_summary).
 */
function searchDocuments(envelope, persona, db) {
  let search;
  try {
    search = require("../documents/search");
  } catch (_) {
    return []; // the harness is optional for a bare install
  }

  const query = [
    envelope.raw || "",
    ...envelope.entities.objects.map((o) => o.name),
    ...envelope.entities.parties.map((p) => p.name),
  ]
    .join(" ")
    .trim();

  if (!query || query.length < 3) return [];

  let result;
  try {
    result = search.search(query, { limit: DOCUMENT_LIMIT });
  } catch (_) {
    return []; // no index yet (nothing converted) is not an error
  }
  if (!result || !result.hits || !result.hits.length) return [];

  // One hit per document, and no repeated snippet: three copies of the same
  // paragraph from three uploads of one file is not three pieces of evidence.
  const kindOf = { get: (id) => q(() => db.pat.prepare("SELECT doc_type, original_filename, status FROM documents WHERE document_id = ?").get(id), {}) };
  const byDoc = new Map();
  const seenSnippets = new Set();
  for (const h of result.hits) {
    const key = String(h.snippet || "").replace(/\s+/g, " ").trim();
    if (byDoc.has(h.document_id) || seenSnippets.has(key)) continue;
    seenSnippets.add(key);
    const doc = kindOf.get(h.document_id) || {};
    byDoc.set(h.document_id, {
      document_id: h.document_id,
      document_type: doc.doc_type || "unknown",
      filename: doc.original_filename || null,
      status: doc.status || null,
      page: h.page,
      kind: h.kind,
      snippet: h.snippet,
      strategy: result.strategy,
    });
  }
  return [...byDoc.values()];
}

async function buildContext(envelope, persona, db) {
  const packet = {
    router: envelope,
    persona: { name: persona.name, title: persona.title, dept: persona.dept, role: null },
    skill_index: [],
    skill: null,
    entities: [],
    precedents: [],
    decision_outcomes: [],
    open_tasks: [],
    messages: [],
    active_workflow: null,
    // Document evidence: page-cited snippets from the ingested corpus. This is
    // the bridge that was missing — the harness stored and validated documents,
    // and the packet never mentioned them, so Pat could only see a document by
    // deciding to call a tool.
    documents: [],
  };

  // --- Persona role (so Pat always knows WHO it is acting as) ---
  const p = q(() => db.pat.prepare("SELECT role FROM persons WHERE lower(name) = lower(?)").get(persona.name), null);
  if (p) packet.persona.role = p.role;

  // --- Skill INDEX only (names + one-line description), NOT full steps.
  // Full steps are loaded for the matched skill (below) or on demand via lookup_skill. ---
  packet.skill_index = q(
    () => db.pat.prepare("SELECT name, version, status, description FROM skills ORDER BY name").all(),
    []
  );

  // --- Matched skill (the one most relevant to this turn, if any) ---
  const skillName =
    envelope.entities.skills[0]?.name ||
    (envelope.intent === "purchase_request" ? "Purchase Procedure" : null);
  if (skillName) {
    const skill = q(() => db.pat.prepare("SELECT * FROM skills WHERE name = ?").get(skillName), null);
    if (skill) {
      const dpts = q(
        () => db.pat.prepare("SELECT * FROM decision_points WHERE skill_id = ? AND status = 'approved'").all(skill.skill_id),
        []
      );
      const latestVersion = q(
        () =>
          db.pat
            .prepare("SELECT version, diff, approved_by, created_at FROM skill_versions WHERE skill_id = ? ORDER BY version DESC LIMIT 1")
            .get(skill.skill_id),
        null
      );
      packet.skill = {
        name: skill.name,
        version: skill.version,
        status: skill.status,
        steps: JSON.parse(skill.steps || "[]"),
        decision_points: dpts,
        last_change: latestVersion
          ? { version: latestVersion.version, diff: JSON.parse(latestVersion.diff || "{}"), approved_by: latestVersion.approved_by }
          : null,
      };
    }
  }

  // --- Entity completeness bundles ---
  for (const o of envelope.entities.objects) {
    const obj = q(() => db.pat.prepare("SELECT * FROM objects WHERE object_id = ?").get(o.object_id), null);
    if (!obj) continue;
    const specs = q(() => db.pat.prepare("SELECT * FROM object_specs WHERE object_id = ?").all(o.object_id), []);
    packet.entities.push({
      type: "object",
      name: obj.name,
      object_type: obj.object_type,
      promotion_status: obj.promotion_status,
      completeness: computeCompleteness("object", {
        name: obj.name,
        object_type: obj.object_type,
        uom: obj.uom,
        sku: obj.sku,
        specs,
      }),
    });
  }
  for (const p of envelope.entities.parties) {
    if (!p.pending_id) continue; // only pending parties have completeness to track
    const rec = q(() => db.pat.prepare("SELECT * FROM pending_parties WHERE pending_id = ?").get(p.pending_id), null);
    if (!rec) continue;
    packet.entities.push({
      type: "party",
      name: rec.name,
      party_type: rec.party_type,
      promotion_status: rec.promotion_status,
      completeness: computeCompleteness("party", {
        name: rec.name,
        party_type: rec.party_type,
        tax_id: rec.tax_id,
        payment_terms_days: rec.payment_terms_days,
      }),
    });
  }

  // --- Precedents: recent decisions on the gates ---
  packet.precedents = q(
    () =>
      db.pat
        .prepare("SELECT decision_point_id, mode, decision, decided_by, context, created_at FROM approvals ORDER BY created_at DESC, rowid DESC LIMIT 5")
        .all(),
    []
  );

  // --- Decision outcomes: what happened after those decisions (feedback) ---
  packet.decision_outcomes = q(
    () =>
      db.pat
        .prepare("SELECT result, reason, amount, decision_point_id, created_at FROM decision_outcomes ORDER BY created_at DESC, rowid DESC LIMIT 5")
        .all(),
    []
  );

  // --- Open tasks for this persona ---
  try {
    packet.open_tasks = (
      await db.pool.query(
        "SELECT followup_id, task_type, description, due_date FROM core.followups WHERE status = 'open' AND assigned_role = $1 ORDER BY due_date NULLS LAST LIMIT 5",
        [persona.name]
      )
    ).rows;
  } catch (_) {}

  // --- The persona's recent inbox (what they were just told) ---
  packet.messages = q(
    () =>
      db.pat
        .prepare("SELECT message_id, from_role, subject, body, status, created_at FROM messages WHERE to_role = ? ORDER BY created_at DESC LIMIT 5")
        .all(persona.name),
    []
  );

  // --- Document evidence (FTS5 over page-bounded chunks) -------------------
  // The query is the message plus the names the router matched: a question about
  // an object should surface the invoices that mention it, without the model
  // having to guess a search term.
  packet.documents = searchDocuments(envelope, persona, db);

  // --- Active workflow matching a mentioned object OR assigned to the persona ---
  const objName = envelope.entities.objects[0]?.name;
  let wf = null;
  if (objName) {
    wf = q(
      () =>
        db.pat
          .prepare("SELECT * FROM workflow_instances WHERE status = 'active' AND context LIKE ? ORDER BY created_at DESC LIMIT 1")
          .get(`%${objName}%`),
      null
    );
  }
  // Fallback: find any active workflow assigned to this persona
  if (!wf) {
    wf = q(
      () =>
        db.pat
          .prepare("SELECT * FROM workflow_instances WHERE status = 'active' AND assigned_to = ? ORDER BY created_at DESC LIMIT 1")
          .get(persona.name),
      null
    );
  }
  if (wf) packet.active_workflow = wf;

  return packet;
}

module.exports = { buildContext };
