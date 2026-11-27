// ============================================================================
// House Secretary — the front office (design: documents/house_secretary.md).
//
// What it owns: identity, custody, routing, tracing.
// What it must never do: post to the ledger, approve, correct extracted data,
// delete evidence, or renumber an ID.
//
// ID grammar (immutable, decision 1):
//   in    IN-<FROM>-<TO>-<YYYYMMDD>-<NNN>[-CC]
//   out   OUT-<DEPT>-<PERSON>-<YYYYMMDD>-<NNN>[-CC]
//   int   INT-<FROM>-<TO>-<YYYYMMDD>-<NNN>[-CC]
//
// The Xdoc is a TAG applied after ingest (§3b), never a rewrite of the ID.
// ============================================================================

const crypto = require("crypto");

const { db, getConfig } = require("./config");
const store = require("./store");
const audit = require("./audit");
const pipeline = require("./pipeline");
const xdocs = require("./xdocs");
const intake = require("./intake");

const FAMILY_FOR_CORRIDOR = { in: "in", out: "out", internal: "internal" };
const DEFAULT_PLACE = "HQ";

// --- places (decision 5: append-only) ---------------------------------------
const PLACES = [
  ["HQ", "Head office"],
  ["WH-N", "Warehouse North"],
  ["WH-S", "Warehouse South"],
  ["DOCK", "Receiving dock"],
];

const nowIso = () => new Date().toISOString(); // ms resolution: datetime('now') collides on rename

function seed(pat = db()) {
  const upsertPlace = (code, name) => {
    const existing = pat.prepare("SELECT place_code FROM hs_places WHERE place_code = ? AND valid_to IS NULL").get(code);
    if (!existing) pat.prepare("INSERT INTO hs_places (place_code, name, valid_from) VALUES (?,?,?)").run(code, name, nowIso());
  };
  for (const [code, name] of PLACES) upsertPlace(code, name);

  // the default custody workflow: every document must trigger one (decision 7)
  pat
    .prepare(
      `INSERT INTO hs_workflow_kinds (kind, skill_name, steps) VALUES ('custody','Document Custody',?)
       ON CONFLICT(kind) DO NOTHING`
    )
    .run(JSON.stringify([
      { step: 1, role: "secretary", action: "register the document and place it in custody" },
      { step: 2, role: "desk", action: "acknowledge receipt at the receiving desk" },
      { step: 3, role: "secretary", action: "close once the document's purpose is served" },
    ]));

  return {
    places: pat.prepare("SELECT count(*) c FROM hs_places WHERE valid_to IS NULL").get().c,
    workflows: pat.prepare("SELECT count(*) c FROM hs_workflow_kinds").get().c,
  };
}

function places() {
  return db().prepare("SELECT place_code, name FROM hs_places WHERE valid_to IS NULL ORDER BY place_code").all();
}

/** Renaming a place inserts a new row and closes the old one — never an UPDATE. */
function renamePlace(code, newName) {
  const pat = db();
  const current = pat.prepare("SELECT * FROM hs_places WHERE place_code = ? AND valid_to IS NULL").get(code);
  if (!current) throw new Error(`unknown place ${code}`);
  const now = nowIso();
  pat.prepare("UPDATE hs_places SET valid_to = ?, superseded_by = ? WHERE place_code = ? AND valid_from = ?").run(now, newName, code, current.valid_from);
  pat.prepare("INSERT INTO hs_places (place_code, name, valid_from) VALUES (?,?,?)").run(code, newName, now);
  return places();
}

// --- ID allocation (decisions 1 + 3) ----------------------------------------
const TOKEN_RE = /^[A-Z0-9]{2,8}$/;

// Department codes, the "org chart codes" the design calls for. Explicit, so an
// ID reads FIN not FINANCE and stays short enough to print on a document.
const DEPT_CODES = {
  FINANCE: "FIN", ACCOUNTING: "ACC", OPERATIONS: "OPS", WAREHOUSE: "WH",
  PRODUCTION: "PROD", PROCUREMENT: "PROC", PURCHASE: "PUR", EXECUTIVE: "CEO",
  CEO: "CEO", IT: "IT", HIL: "HIL",
};

/** Uppercase, alphanumerics only, 2–8 chars. Deterministic, never random. */
function token(raw, fallback = "XX") {
  const t = String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  if (t.length >= 2) return t.slice(0, 8);
  return (t + fallback).slice(0, 8);
}

/** An organisation token from a name: first word, capped at 8 ("Acme Metals" → ACME). */
function orgToken(raw) {
  const words = String(raw || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "XX";
  return token(words[0]).slice(0, 8);
}

/** A person token: initials for multi-word names ("Priya Nair" → PN), else the name. */
function personToken(raw) {
  const words = String(raw || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "XX";
  if (words.length === 1) return token(words[0]).slice(0, 3);
  return token(words.map((w) => w[0]).join("")).slice(0, 4);
}

/** A department token from a department name or a free-text role. */
function deptToken(raw) {
  const key = String(raw || "").toUpperCase().replace(/[^A-Z]/g, "");
  return DEPT_CODES[key] || token(key).slice(0, 5);
}

/** 2-char checksum over the ID body, so a mistyped ID is detectable. */
function checksum(body) {
  return crypto.createHash("sha256").update(body).digest("hex").slice(0, 2).toUpperCase();
}

/** A place must exist and be current — an ID with an unknown place is unusable. */
function assertPlace(code) {
  const place = db().prepare("SELECT name FROM hs_places WHERE place_code = ? AND valid_to IS NULL").get(code);
  if (!place) {
    const err = new Error(`unknown place "${code}" — known places: ${places().map((p) => p.place_code).join(", ")}`);
    err.code = "UNKNOWN_PLACE";
    err.status = 400;
    throw err;
  }
  return place;
}

const serverDate = () => {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
};

/**
 * Allocate the next ID for a corridor. Transactional, gap-free, never reused.
 */
function allocateId({ corridor, from, to, createdByDepartment = null, createdByPerson = null }) {
  if (!FAMILY_FOR_CORRIDOR[corridor]) throw new Error(`unknown corridor ${corridor}`);
  const pat = db();
  const date = serverDate();

  const allocate = pat.transaction(() => {
    pat
      .prepare("INSERT INTO hs_sequences (corridor, id_date, last_seq) VALUES (?,?,1) ON CONFLICT(corridor, id_date) DO UPDATE SET last_seq = last_seq + 1")
      .run(corridor, date);
    const seq = pat.prepare("SELECT last_seq FROM hs_sequences WHERE corridor = ? AND id_date = ?").get(corridor, date).last_seq;

    const prefix = corridor === "out" ? "OUT" : corridor === "internal" ? "INT" : "IN";
    const a = corridor === "out" ? deptToken(createdByDepartment) : orgToken(from);
    const b = corridor === "out" ? personToken(createdByPerson) : token(to);
    const body = `${prefix}-${a}-${b}-${date}-${String(seq).padStart(3, "0")}`;
    return { hs_id: `${body}-${checksum(body)}`, date, seq, from_code: a, to_code: b };
  });

  return allocate();
}

// --- trace (append-only, hash-chained) --------------------------------------
function appendTrace(hsId, event, { actor = "hs", ruleId = null, ruleVersion = null, detail = null } = {}) {
  const pat = db();
  const prev = pat.prepare("SELECT hash FROM hs_trace ORDER BY created_at DESC, rowid DESC LIMIT 1").get();
  const createdAt = new Date().toISOString();
  const payload = { hs_id: hsId, event, actor, rule_id: ruleId, rule_version: ruleVersion, detail, created_at: createdAt };
  const hash = crypto.createHash("sha256").update((prev ? prev.hash : "") + JSON.stringify(payload)).digest("hex");

  pat
    .prepare("INSERT INTO hs_trace (trace_id, hs_id, event, actor, rule_id, rule_version, detail, prev_hash, hash, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(crypto.randomUUID(), hsId, event, actor, ruleId, ruleVersion, detail == null ? null : JSON.stringify(detail), prev ? prev.hash : null, hash, createdAt);
  return hash;
}

function trace(hsId) {
  return db()
    .prepare("SELECT * FROM hs_trace WHERE hs_id = ? ORDER BY created_at ASC, rowid ASC")
    .all(hsId)
    .map((r) => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
}

function verifyChain() {
  const rows = db().prepare("SELECT * FROM hs_trace ORDER BY created_at ASC, rowid ASC").all();
  let prev = null;
  for (const r of rows) {
    const payload = { hs_id: r.hs_id, event: r.event, actor: r.actor, rule_id: r.rule_id, rule_version: r.rule_version, detail: r.detail ? JSON.parse(r.detail) : null, created_at: r.created_at };
    const expected = crypto.createHash("sha256").update((prev || "") + JSON.stringify(payload)).digest("hex");
    if (r.prev_hash !== prev || r.hash !== expected) return { ok: false, brokenAt: r.trace_id };
    prev = r.hash;
  }
  return { ok: true, count: rows.length };
}

// --- workflow (decision 7: every document triggers one) ---------------------
function startCustodyWorkflow(hsId, { createdBy, assignedTo, subject }) {
  const pat = db();
  const kind = pat.prepare("SELECT * FROM hs_workflow_kinds WHERE kind = 'custody'").get();
  const skill = pat.prepare("SELECT skill_id FROM skills WHERE lower(name) = lower(?)").get(kind.skill_name);

  const instanceId = crypto.randomUUID();
  const steps = JSON.parse(kind.steps);
  pat
    .prepare(
      `INSERT INTO workflow_instances (instance_id, skill_id, status, current_step, total_steps, context, created_by, assigned_to, steps)
       VALUES (?,?,?,?,?,?,?,?,?)`
    )
    .run(instanceId, skill ? skill.skill_id : null, "active", 1, steps.length, JSON.stringify({ hs_id: hsId, subject: subject || null, kind: "custody" }), createdBy || "hs", assignedTo || null, JSON.stringify(steps));

  appendTrace(hsId, "workflow_opened", { actor: "hs", detail: { instance_id: instanceId, skill: kind.skill_name, steps: steps.length } });
  return instanceId;
}

function closeOnWorkflow(hsId, { instanceId, actor = "hs" } = {}) {
  const pat = db();
  const row = pat.prepare("SELECT * FROM hs_register WHERE hs_id = ?").get(hsId);
  if (!row) throw new Error(`unknown hs_id ${hsId}`);
  const id = instanceId || row.workflow_instance_id;
  if (!id) throw new Error("this document has no workflow to close");
  pat.prepare("UPDATE workflow_instances SET status = 'completed', current_step = total_steps, updated_at = datetime('now') WHERE instance_id = ?").run(id);
  setState(hsId, "closed", { handling: row.handling });
  appendTrace(hsId, "closed", { actor, detail: { instance_id: id } });
  return get(hsId);
}

// --- register reads/writes ---------------------------------------------------
function setState(hsId, state, extra = {}) {
  const fields = ["state = ?", "updated_at = datetime('now')"];
  const params = [state];
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) continue;
    fields.push(`${k} = ?`);
    params.push(v);
  }
  db().prepare(`UPDATE hs_register SET ${fields.join(", ")} WHERE hs_id = ?`).run(...params, hsId);
}

function get(hsId) {
  const row = db().prepare("SELECT * FROM hs_register WHERE hs_id = ?").get(hsId);
  if (!row) return null;
  return {
    ...row,
    tags: JSON.parse(row.tags || "{}"),
    deliveries: db().prepare("SELECT * FROM hs_deliveries WHERE hs_id = ? ORDER BY delivered_at").all(hsId),
  };
}

function list({ corridor = null, state = null, assignee = null, limit = 100 } = {}) {
  const where = [];
  const params = [];
  if (corridor) { where.push("corridor = ?"); params.push(corridor); }
  if (state) { where.push("state = ?"); params.push(state); }
  if (assignee) { where.push("assignee = ?"); params.push(assignee); }
  return db()
    .prepare(`SELECT * FROM hs_register ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT ?`)
    .all(...params, Math.min(Number(limit) || 100, 500))
    .map((r) => ({ ...r, tags: JSON.parse(r.tags || "{}") }));
}

// --- inbound (decision: from → to → when) -----------------------------------
/**
 * Receive an inbound document: allocate the ID BEFORE conversion starts, store
 * through the existing harness, open the custody workflow.
 *
 * @param {{buffer:Buffer, filename:string, mime:string, from?:string, to?:string,
 *          partyName?:string, subject?:string, place?:string, uploadedBy?:string}} input
 */
async function receive(input) {
  const { buffer, filename, mime = "", from = null, to = "PAT", partyName = null, subject = null, uploadedBy = "api" } = input;
  const place = input.place || DEFAULT_PLACE;

  assertPlace(place);
  const addr = classifyAddress(to);
  const alloc = allocateId({ corridor: "in", from: from || partyName || "UNKNOWN", to: addr.token });
  const hsId = alloc.hs_id;

  // The document goes through the SAME harness as any upload — no second store,
  // no second converter.
  const { document } = await pipeline.accept(buffer, { filename, mime }, { uploadedBy: `hs:${uploadedBy}`, channel: "api" });

  const workflowId = startCustodyWorkflow(hsId, { createdBy: uploadedBy, assignedTo: addr.assignee, subject });

  db()
    .prepare(
      `INSERT INTO hs_register (hs_id, corridor, id_date, seq, from_code, to_code, to_person, to_department, to_company,
        counterparty_name, place_code, subject, document_id, workflow_instance_id, state, assignee, checksum)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    .run(
      hsId, "in", alloc.date, alloc.seq, alloc.from_code, alloc.to_code,
      addr.person, addr.department, addr.company,
      partyName, place, subject, document.document_id, workflowId, "stored",
      addr.assignee, document.sha256
    );

  appendTrace(hsId, "received", { actor: `hs:${uploadedBy}`, detail: { filename, bytes: buffer.length, sha256: document.sha256 } });
  appendTrace(hsId, "id_allocated", { actor: "hs", detail: { hs_id: hsId, corridor: "in", from: alloc.from_code, to: alloc.to_code, date: alloc.date } });
  appendTrace(hsId, "address_resolved", { actor: "hs", detail: { to: alloc.to_code, ...addr } });
  audit.append(document.document_id, "hs_received", { actor: "hs", detail: { hs_id: hsId } });

  return { hs_id: hsId, document_id: document.document_id, state: "stored", workflow_instance_id: workflowId, address: addr };
}

/** Map an addressee to a person / department / company token. */
function classifyAddress(to) {
  const pat = db();
  const raw = String(to || "PAT").trim();
  let person = null;
  try {
    person = pat.prepare("SELECT name, role FROM persons WHERE lower(name) = lower(?)").get(raw);
  } catch (_) {
    // `persons` is created by server.js, not by migrations: fall back to the
    // department map rather than failing to address a document.
  }
  if (person) {
    return { token: personToken(person.name), person: person.name, department: null, company: null, assignee: person.name };
  }
  const DEPTS = { FIN: "Priya Nair", ACCOUNTING: "Priya Nair", OPS: "Tom Reyes", WAREHOUSE: "Sam Okafor", WH: "Sam Okafor", PROD: "Lee Park", PRODUCTION: "Lee Park", PROC: "Pip", PROCUREMENT: "Pip", IT: "Ink", HIL: "Ink", CEO: "Alex Morgan", EXEC: "Alex Morgan" };
  const dept = DEPTS[raw.toUpperCase()];
  if (dept) return { token: token(raw), person: null, department: raw.toUpperCase(), company: null, assignee: dept };
  // Anything else is the company desk: the document is addressed to us.
  return { token: "PAT", person: null, department: null, company: "PAT", assignee: "PAT" };
}

// --- outbound (department → person → date → place) --------------------------
const OUT_REQUIRED = ["department", "person", "subject", "place"];

/**
 * Register an outgoing document. Department, person, date and place are
 * mandatory: an outgoing document without an author is unattributable.
 */
function registerOutgoing(input) {
  const missing = OUT_REQUIRED.filter((k) => !input[k]);
  if (missing.length) {
    const err = new Error(`outgoing documents require: ${missing.join(", ")}`);
    err.code = "OUTGOING_INCOMPLETE";
    err.status = 400;
    err.fields = missing;
    throw err;
  }
  const { department, person, subject, documentId = null, xdocRef = null, to = "EXTERNAL", checksumValue = null } = input;
  const place = input.place || DEFAULT_PLACE;

  assertPlace(place);
  const alloc = allocateId({ corridor: "out", createdByDepartment: department, createdByPerson: person });
  const hsId = alloc.hs_id;
  const workflowId = startCustodyWorkflow(hsId, { createdBy: person, assignedTo: person, subject });

  db()
    .prepare(
      `INSERT INTO hs_register (hs_id, corridor, id_date, seq, from_code, to_code, to_person, to_department, to_company,
        counterparty_name, place_code, created_by_person, created_by_department, subject, document_id, xdoc_ref,
        workflow_instance_id, state, handling, assignee, checksum)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    .run(
      hsId, "out", alloc.date, alloc.seq, alloc.from_code, alloc.to_code,
      null, department, null, to, place, person, department, subject, documentId, xdocRef,
      workflowId, "stored", "auto_filed", person, checksumValue
    );

  appendTrace(hsId, "registered_outgoing", { actor: `hs:${person}`, detail: { department, person, place, subject, to } });
  appendTrace(hsId, "id_allocated", { actor: "hs", detail: { hs_id: hsId, corridor: "out", dept: alloc.from_code, person: alloc.to_code } });
  appendTrace(hsId, "workflow_opened", { actor: "hs", detail: { instance_id: workflowId } });

  return { hs_id: hsId, state: "stored", workflow_instance_id: workflowId };
}

// --- routing ----------------------------------------------------------------
/**
 * Forward, with a reason. The reason is not decoration: it is the record of why
 * a document went to a desk, and the trace keeps the rule version that decided.
 */
function forward(hsId, { to, reason, actor = "hs", ruleId = null, ruleVersion = null } = {}) {
  if (!to) throw new Error("forward requires a recipient");
  if (!reason) throw new Error("forward requires a reason");
  const row = get(hsId);
  if (!row) throw new Error(`unknown hs_id ${hsId}`);

  setState(hsId, "forwarded", { handling: "forwarded", assignee: to, rule_id: ruleId, rule_version: ruleVersion });
  appendTrace(hsId, "forwarded", { actor, ruleId, ruleVersion, detail: { to, reason } });
  return get(hsId);
}

function hold(hsId, { reason, actor = "hs" } = {}) {
  setState(hsId, "held", { handling: "held" });
  appendTrace(hsId, "held", { actor, detail: { reason } });
  return get(hsId);
}

/**
 * Tag the Xdoc reference (decision 1: the ID never changes; the tag is additive
 * and versioned, so a re-tag keeps its history).
 */
function linkXdoc(hsId, { xdocType, xdocNumber = null, actor = "hs" } = {}) {
  const row = get(hsId);
  if (!row) throw new Error(`unknown hs_id ${hsId}`);
  if (!xdocs.get(xdocType)) throw new Error(`unknown xdoc type ${xdocType}`);

  const version = (row.tags.tag_version || 0) + 1;
  const tags = { ...row.tags, xdoc: xdocType, xdoc_no: xdocNumber, tag_version: version, tagged_at: new Date().toISOString() };

  setState(hsId, "linked", { tags: JSON.stringify(tags), xdoc_ref: `${xdocType}${xdocNumber ? ":" + xdocNumber : ""}` });
  if (row.document_id) {
    const doc = db().prepare("SELECT tags FROM documents WHERE document_id = ?").get(row.document_id);
    if (doc) {
      const docTags = { ...(doc.tags ? JSON.parse(doc.tags) : {}), hs_id: hsId, xdoc: xdocType, xdoc_no: xdocNumber, tag_version: version };
      db().prepare("UPDATE documents SET tags = ? WHERE document_id = ?").run(JSON.stringify(docTags), row.document_id);
    }
  }
  appendTrace(hsId, "xdoc_tagged", { actor, detail: { xdoc_type: xdocType, xdoc_number: xdocNumber, tag_version: version } });
  return get(hsId);
}

// --- delivery (decision 6: the Xdoc plus a COPY of the original) ------------
/**
 * Hand a document over: the Xdoc reference plus a byte copy of the original, with
 * its own checksum. A link proves neither what was sent nor that it is unchanged.
 */
function deliver(hsId, { recipient, xdocPayload = null, actor = "hs" } = {}) {
  if (!recipient) throw new Error("deliver requires a recipient");
  const row = get(hsId);
  if (!row) throw new Error(`unknown hs_id ${hsId}`);
  if (!row.document_id) {
    const err = new Error("this register entry has no stored document to deliver");
    err.code = "NO_DOCUMENT";
    throw err;
  }

  const artifact = db()
    .prepare("SELECT relative_path, sha256 FROM document_artifacts WHERE document_id = ? AND kind = 'original'")
    .get(row.document_id);
  if (!artifact) throw new Error("original artifact missing — cannot deliver a copy");

  const source = store.resolveArtifact(artifact.relative_path);
  const fs = require("fs");
  const bytes = fs.readFileSync(source);
  const copySha = crypto.createHash("sha256").update(bytes).digest("hex");
  if (copySha !== artifact.sha256) {
    const err = new Error("the stored original does not match its recorded checksum — refusing to deliver");
    err.code = "CHECKSUM_MISMATCH";
    throw err;
  }

  const dir = store.documentDir(row.document_id);
  const copyPath = require("path").join(dir, `delivery-${hsId}-${Date.now()}.pdf`);
  store.writeDerived(copyPath, bytes);

  const deliveryId = crypto.randomUUID();
  const chainHead = db().prepare("SELECT hash FROM hs_trace ORDER BY created_at DESC, rowid DESC LIMIT 1").get();
  db()
    .prepare("INSERT INTO hs_deliveries (delivery_id, hs_id, recipient, xdoc_ref, copy_path, copy_sha256, trace_hash) VALUES (?,?,?,?,?,?,?)")
    .run(deliveryId, hsId, recipient, row.xdoc_ref, store.relativeToRoot(copyPath), copySha, chainHead ? chainHead.hash : null);

  appendTrace(hsId, "delivered", { actor, detail: { recipient, copy_sha256: copySha, xdoc: row.tags.xdoc || null, has_payload: !!xdocPayload } });
  return { delivery_id: deliveryId, hs_id: hsId, recipient, copy_sha256: copySha, copy_path: store.relativeToRoot(copyPath), xdoc_ref: row.xdoc_ref };
}

/** A register entry may only be rejected for a stated reason, and never deleted. */
function reject(hsId, { reason, actor = "hs" } = {}) {
  setState(hsId, "rejected", { handling: "rejected" });
  appendTrace(hsId, "rejected", { actor, detail: { reason } });
  return get(hsId);
}

module.exports = {
  seed,
  places,
  renamePlace,
  allocateId,
  checksum,
  token,
  receive,
  registerOutgoing,
  classifyAddress,
  forward,
  hold,
  linkXdoc,
  deliver,
  reject,
  closeOnWorkflow,
  get,
  list,
  trace,
  verifyChain,
  appendTrace,
  startCustodyWorkflow,
  DEFAULT_PLACE,
  assertPlace,
  orgToken,
  personToken,
  deptToken,
  DEPT_CODES,
};
