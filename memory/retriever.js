// ============================================================================
// Retriever (RAG over structured memory) — L2.
// Given the router's envelope, assembles ONLY the relevant context: matched
// skill + decision points, entity completeness bundles, recent decisions
// (precedents), open tasks, and the matching active workflow.
// ============================================================================

const { computeCompleteness } = require("./schemas");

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
  };

  // --- Persona role (so Pat always knows WHO it is acting as) ---
  const p = db.pat.prepare("SELECT role FROM persons WHERE lower(name) = lower(?)").get(persona.name);
  if (p) packet.persona.role = p.role;

  // --- Skill INDEX only (names + one-line description), NOT full steps.
  // Full steps are loaded for the matched skill (below) or on demand via lookup_skill. ---
  packet.skill_index = db.pat
    .prepare("SELECT name, version, status, description FROM skills ORDER BY name")
    .all();

  // --- Matched skill (the one most relevant to this turn, if any) ---
  const skillName =
    envelope.entities.skills[0]?.name ||
    (envelope.intent === "purchase_request" ? "Purchase Procedure" : null);
  if (skillName) {
    const skill = db.pat.prepare("SELECT * FROM skills WHERE name = ?").get(skillName);
    if (skill) {
      const dpts = db.pat
        .prepare("SELECT * FROM decision_points WHERE skill_id = ? AND status = 'approved'")
        .all(skill.skill_id);
      const latestVersion = db.pat
        .prepare("SELECT version, diff, approved_by, created_at FROM skill_versions WHERE skill_id = ? ORDER BY version DESC LIMIT 1")
        .get(skill.skill_id);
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
    const obj = db.pat.prepare("SELECT * FROM objects WHERE object_id = ?").get(o.object_id);
    if (!obj) continue;
    const specs = db.pat.prepare("SELECT * FROM object_specs WHERE object_id = ?").all(o.object_id);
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
    const rec = db.pat.prepare("SELECT * FROM pending_parties WHERE pending_id = ?").get(p.pending_id);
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
  packet.precedents = db.pat
    .prepare("SELECT decision_point_id, mode, decision, decided_by, context, created_at FROM approvals ORDER BY created_at DESC, rowid DESC LIMIT 5")
    .all();

  // --- Decision outcomes: what happened after those decisions (feedback) ---
  packet.decision_outcomes = db.pat
    .prepare("SELECT result, reason, amount, decision_point_id, created_at FROM decision_outcomes ORDER BY created_at DESC, rowid DESC LIMIT 5")
    .all();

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
  packet.messages = db.pat
    .prepare("SELECT message_id, from_role, subject, body, status, created_at FROM messages WHERE to_role = ? ORDER BY created_at DESC LIMIT 5")
    .all(persona.name);

  // --- Active workflow matching a mentioned object OR assigned to the persona ---
  const objName = envelope.entities.objects[0]?.name;
  let wf = null;
  if (objName) {
    wf = db.pat
      .prepare("SELECT * FROM workflow_instances WHERE status = 'active' AND context LIKE ? ORDER BY created_at DESC LIMIT 1")
      .get(`%${objName}%`);
  }
  // Fallback: find any active workflow assigned to this persona
  if (!wf) {
    wf = db.pat
      .prepare("SELECT * FROM workflow_instances WHERE status = 'active' AND assigned_to = ? ORDER BY created_at DESC LIMIT 1")
      .get(persona.name);
  }
  if (wf) packet.active_workflow = wf;

  return packet;
}

module.exports = { buildContext };
