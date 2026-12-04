// ============================================================================
// BACKEND IMPLEMENTATION — Pat ERP core
// Node.js + Express + node-postgres (pg). Single-file prototype; split into
// modules (routes/, services/, db/) once it grows past this.
//
// Run: npm init -y && npm i express pg
//      DATABASE_URL=postgres://localhost/core node server.js
// ============================================================================

// Debug_1 M10: `.env` was never loaded, so the documented file did nothing and every
// setting had to be exported by hand. Loaded before anything reads process.env.
require("./kernel/env").load();

const express = require("express");
const { Pool } = require("pg");
const { buildSystemPrompt, chat } = require("./pat-ai");
const crypto = require("crypto"); // Node crypto: randomUUID, createHash, randomBytes
const { getToolSchemas, getToolsByIntent, getMcpToolSchemas, getTool } = require("./kernel/registry");
const { execute } = require("./kernel/execute");
const authority = require("./kernel/authority");
const { route, nameMatches } = require("./memory/router");
const { buildContext } = require("./memory/retriever");
const { parseBom, formatBom } = require("./memory/bom-parser");
const { computeCompleteness } = require("./memory/schemas");
// Offline document-ingestion harness (Docling Serve -> artifacts -> review -> tools)
const documents = require("./documents");
// The posting core lives in its own module (Debug_1 D-CORE-1b): it owns the posting
// transaction and is the only code that turns an operation into journal lines.
const posting = require("./ledger/posting");
const ledgerCore = require("./ledger/core");
const jurisdictionSettings = require("./settings/jurisdiction");
const proposals = require("./ledger/proposals");

const pool = new Pool({ connectionString: process.env.DATABASE_URL || "postgres://localhost/core" });

// An idle client in the pool raises an unhandled 'error' event when Postgres
// goes away (e.g. the DB is stopped before the server). Without a listener the
// whole process crashes with a FATAL 57P01 instead of shutting down cleanly.
pool.on("error", (err) => {
  console.error("[pg] idle client error:", err.message);
});

// ============================================================================
// PAT LAYER — SQLite for chat, messages, skills, workflows
// Separate from the Postgres accounting/warehouse core.
// ============================================================================
const Database = require("better-sqlite3");
const path = require("path");
const patDbPath = path.join(__dirname, "pat.db");
const pat = new Database(patDbPath);
pat.pragma("journal_mode = WAL");
pat.pragma("foreign_keys = ON");

pat.exec(`
  CREATE TABLE IF NOT EXISTS skills (
    skill_id        TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    description     TEXT,
    version         INTEGER NOT NULL DEFAULT 1,
    status          TEXT NOT NULL DEFAULT 'proposed'
                    CHECK (status IN ('proposed','approved','deprecated')),
    steps           TEXT NOT NULL DEFAULT '[]',
    tags            TEXT DEFAULT '{}',
    created_by      TEXT,
    approved_by     TEXT,
    created_at      TEXT DEFAULT (datetime('now')),
    updated_at      TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS workflow_instances (
    instance_id         TEXT PRIMARY KEY,
    skill_id            TEXT REFERENCES skills(skill_id),
    status              TEXT NOT NULL DEFAULT 'active'
                        CHECK (status IN ('active','paused','completed','cancelled')),
    current_step        INTEGER NOT NULL DEFAULT 1,
    total_steps         INTEGER NOT NULL DEFAULT 1,
    context             TEXT DEFAULT '{}',
    created_by          TEXT,
    assigned_to         TEXT,
    linked_operation_id TEXT,
    created_at          TEXT DEFAULT (datetime('now')),
    updated_at          TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS messages (
    message_id          TEXT PRIMARY KEY,
    from_role           TEXT NOT NULL,
    to_role             TEXT NOT NULL,
    subject             TEXT,
    body                TEXT,
    status              TEXT NOT NULL DEFAULT 'unread'
                        CHECK (status IN ('unread','read','archived')),
    linked_operation_id TEXT,
    linked_workflow_id  TEXT,
    thread_id           TEXT,
    created_at          TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS conversations (
    conversation_id     TEXT PRIMARY KEY,
    persona_role        TEXT NOT NULL,
    persona_name        TEXT NOT NULL,
    thread_label        TEXT,
    messages            TEXT NOT NULL DEFAULT '[]',
    linked_operation_id TEXT,
    summary             TEXT DEFAULT '',
    created_at          TEXT DEFAULT (datetime('now')),
    updated_at          TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS objects (
    object_id        TEXT PRIMARY KEY,
    name             TEXT NOT NULL,
    object_type      TEXT NOT NULL DEFAULT 'part' CHECK (object_type IN ('product','part','material','service','assembly')),
    sku              TEXT,
    uom              TEXT DEFAULT 'EA',
    status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','draft','deprecated')),
    promotion_status TEXT NOT NULL DEFAULT 'pending' CHECK (promotion_status IN ('pending','hil_approved','accounting_approved','promoted','rejected')),
    postgres_id      TEXT,
    created_by       TEXT,
    created_at       TEXT DEFAULT (datetime('now')),
    updated_at       TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS pending_parties (
    pending_id       TEXT PRIMARY KEY,
    name             TEXT NOT NULL,
    party_type       TEXT NOT NULL CHECK (party_type IN ('vendor','customer')),
    tax_id           TEXT,
    payment_terms_days INTEGER DEFAULT 30,
    promotion_status TEXT NOT NULL DEFAULT 'pending' CHECK (promotion_status IN ('pending','hil_approved','accounting_approved','promoted','rejected')),
    postgres_id      TEXT,
    created_by       TEXT,
    created_at       TEXT DEFAULT (datetime('now')),
    updated_at       TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS followups (
    followup_id       TEXT PRIMARY KEY,
    task_type         TEXT NOT NULL,
    description       TEXT,
    assigned_to       TEXT NOT NULL,
    due_date          TEXT,
    status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','cancelled')),
    source_operation_id TEXT,
    source_type       TEXT,
    linked_workflow_id TEXT,
    created_at        TEXT DEFAULT (datetime('now')),
    updated_at        TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS vendor_terms (
    term_id           TEXT PRIMARY KEY,
    vendor_name       TEXT NOT NULL,
    item_sku          TEXT,
    incoterm          TEXT,
    freight_cost      NUMERIC(18,2),
    currency          TEXT DEFAULT 'USD',
    source            TEXT DEFAULT 'learned',
    notes             TEXT,
    learned_at        TEXT DEFAULT (datetime('now')),
    updated_at        TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS object_specs (
    spec_id          TEXT PRIMARY KEY,
    object_id        TEXT NOT NULL REFERENCES objects(object_id),
    attribute        TEXT NOT NULL,
    value            TEXT,
    unit             TEXT,
    source           TEXT,
    created_at       TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS object_relations (
    relation_id      TEXT PRIMARY KEY,
    parent_object_id TEXT NOT NULL REFERENCES objects(object_id),
    child_object_id  TEXT NOT NULL REFERENCES objects(object_id),
    relation_type    TEXT NOT NULL DEFAULT 'contains' CHECK (relation_type IN ('contains','requires','alternate_of','replaces')),
    quantity_per_unit NUMERIC(12,4),
    unit             TEXT DEFAULT 'EA',
    notes            TEXT,
    discovered_by    TEXT,
    created_at       TEXT DEFAULT (datetime('now')),
    UNIQUE(parent_object_id, child_object_id, relation_type)
  );

  CREATE TABLE IF NOT EXISTS vendor_supplies (
    supply_id        TEXT PRIMARY KEY,
    vendor_id        TEXT NOT NULL,
    object_id        TEXT NOT NULL REFERENCES objects(object_id),
    unit_price       NUMERIC(18,2),
    lead_time_days   INTEGER,
    min_order_qty    NUMERIC(12,4),
    is_preferred     INTEGER DEFAULT 0,
    notes            TEXT,
    discovered_by    TEXT,
    created_at       TEXT DEFAULT (datetime('now')),
    UNIQUE(vendor_id, object_id)
  );
`);

// Idempotent migration for pre-existing pat.db files: add the HIL→accounting
// promotion-gate columns to `objects` (fresh installs get them via CREATE TABLE).
{
  const objCols = new Set(pat.prepare("PRAGMA table_info(objects)").all().map((c) => c.name));
  if (!objCols.has("promotion_status")) {
    pat.exec("ALTER TABLE objects ADD COLUMN promotion_status TEXT NOT NULL DEFAULT 'pending' CHECK (promotion_status IN ('pending','hil_approved','accounting_approved','promoted','rejected'))");
  }
  if (!objCols.has("postgres_id")) {
    pat.exec("ALTER TABLE objects ADD COLUMN postgres_id TEXT");
  }
}

// ============================================================================
// DECISION ENGINE SCHEMA — approval gates, delegation, signature keys, and an
// immutable (hash-chained) approvals register. Plus an editable per-instance
// step snapshot and the amendment audit trail.
// ============================================================================
pat.exec(`
  CREATE TABLE IF NOT EXISTS persons (
    person_id      TEXT PRIMARY KEY,
    name           TEXT NOT NULL,
    role           TEXT,
    public_key     TEXT,
    key_algorithm  TEXT DEFAULT 'ed25519',
    key_status     TEXT NOT NULL DEFAULT 'active' CHECK (key_status IN ('active','revoked','expired')),
    created_at     TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS decision_points (
    decision_point_id   TEXT PRIMARY KEY,
    skill_id            TEXT REFERENCES skills(skill_id),
    name                TEXT NOT NULL,
    step_index          INTEGER,
    authority           TEXT NOT NULL,
    rules               TEXT NOT NULL DEFAULT '[]',
    cumulative_limit    TEXT,
    standing_delegation TEXT,
    version             INTEGER NOT NULL DEFAULT 1,
    status              TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','approved','deprecated')),
    created_by          TEXT,
    approved_by         TEXT,
    created_at          TEXT DEFAULT (datetime('now')),
    updated_at          TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS delegations (
    delegation_id   TEXT PRIMARY KEY,
    from_person     TEXT NOT NULL,
    to_person       TEXT NOT NULL,
    decision_points TEXT NOT NULL DEFAULT '["*"]',
    valid_from      TEXT,
    valid_to        TEXT,
    reason          TEXT,
    scope           TEXT,
    status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired','revoked')),
    created_at      TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS approvals (
    approval_id         TEXT PRIMARY KEY,
    decision_point_id   TEXT,
    workflow_instance_id TEXT,
    mode                TEXT NOT NULL CHECK (mode IN ('must','notify','auto')),
    decision            TEXT NOT NULL CHECK (decision IN ('approved','rejected','auto_passed')),
    decided_by          TEXT NOT NULL,
    delegated_from      TEXT,
    authority           TEXT,
    context             TEXT NOT NULL DEFAULT '{}',
    payload_hash        TEXT,
    signature           TEXT,
    rule                TEXT,
    prev_hash           TEXT,
    hash                TEXT,
    created_at          TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS decision_outcomes (
    outcome_id           TEXT PRIMARY KEY,
    approval_id          TEXT,
    workflow_instance_id TEXT,
    decision_point_id    TEXT,
    result               TEXT NOT NULL,
    reason               TEXT,
    amount               NUMERIC,
    recorded_by          TEXT,
    created_at           TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS workflow_amendments (
    amendment_id  TEXT PRIMARY KEY,
    instance_id   TEXT,
    skill_id      TEXT,
    type          TEXT NOT NULL CHECK (type IN ('insert_step','remove_step','reorder','change_role','change_action','change_policy')),
    position      INTEGER,
    new_step      TEXT,
    reason        TEXT,
    status        TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','approved','rejected')),
    proposed_by   TEXT,
    approved_by   TEXT,
    diff          TEXT,
    created_at    TEXT DEFAULT (datetime('now')),
    approved_at   TEXT
  );

  CREATE TABLE IF NOT EXISTS pat_traces (
    trace_id         TEXT PRIMARY KEY,
    conversation_id  TEXT,
    persona          TEXT,
    workflow_instance_id TEXT,
    iteration        INTEGER,
    phase            TEXT,
    content          TEXT,
    tool_name        TEXT,
    tool_args        TEXT,
    tool_result      TEXT,
    mode             TEXT,
    scope            TEXT,
    model            TEXT,
    tokens_in        INTEGER,
    tokens_out       INTEGER,
    prev_hash        TEXT,
    hash             TEXT,
    created_at       TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS skill_versions (
    version_id    TEXT PRIMARY KEY,
    skill_id      TEXT NOT NULL REFERENCES skills(skill_id),
    version       INTEGER NOT NULL,
    steps         TEXT NOT NULL,
    decision_points TEXT,
    diff          TEXT,
    status        TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('proposed','approved','deprecated')),
    approved_by   TEXT,
    prev_hash     TEXT,
    hash          TEXT,
    created_at    TEXT DEFAULT (datetime('now')),
    UNIQUE(skill_id, version)
  );
`);

// workflow_instances gets an editable step snapshot — copied from the skill at
// start, amendable per-instance without touching the skill until HIL approves.
{
  const wfCols = new Set(pat.prepare("PRAGMA table_info(workflow_instances)").all().map((c) => c.name));
  if (!wfCols.has("steps")) {
    pat.exec("ALTER TABLE workflow_instances ADD COLUMN steps TEXT DEFAULT '[]'");
  }
}

// New Object Approval skill — idempotent (insert only if not already present)
if (!pat.prepare("SELECT 1 FROM skills WHERE name = ?").get("New Object Approval")) {
  pat.prepare(`INSERT INTO skills (skill_id, name, description, steps, created_by, status)
    VALUES (?, ?, ?, ?, ?, ?)`).run(
    crypto.randomUUID(),
    'New Object Approval',
    'Gate process: discovered object → HIL review → Accounting approval → promoted to warehouse',
    JSON.stringify([
      {step: 1, role: "requester", action: "submit object with specs and description"},
      {step: 2, role: "Ink", action: "review and confirm object as HIL (verify specs, name, type)"},
      {step: 3, role: "Priya Nair", action: "assign warehouse accounts, costing method, and SKU"},
      {step: 4, role: "system", action: "promote to PostgreSQL warehouse (automated)"}
    ]),
    'architect',
    'proposed'
  );
}

// --- Seed personas (signature-key stubs; real keys come from the security engine) ---
{
  const SEED_PERSONS = [
    ["alex-morgan", "Alex Morgan", "ceo"],
    ["jane-lee", "Jane Lee", "finance"],
    ["priya-nair", "Priya Nair", "accounting"],
    ["tom-reyes", "Tom Reyes", "operations"],
    ["sam-okafor", "Sam Okafor", "warehouse"],
    ["lee-park", "Lee Park", "production"],
    ["ink", "Ink", "hil"],
    ["pip", "Pip", "procurement"],
    // External parties are people too, with their own role. A vendor can hold a
    // session and reply to messages; nothing else, because every write tool that
    // carries a scope excludes the `vendor` role (Debug_1 N8).
    ["vendor-acme-metals", "Acme Metals", "vendor"],
    ["vendor-bosch-inc", "Bosch Inc", "vendor"],
    ["vendor-continental", "Continental Tires GmbH", "vendor"],
    ["vendor-northwind", "Northwind Co", "vendor"],
  ];
  const insertPerson = pat.prepare("INSERT OR IGNORE INTO persons (person_id, name, role, public_key, key_algorithm, key_status) VALUES (?, ?, ?, ?, 'ed25519', 'active')");
  for (const [id, name, role] of SEED_PERSONS) {
    insertPerson.run(id, name, role, "stub:" + crypto.randomBytes(16).toString("hex"));
  }
}

// Purchase Procedure skill — idempotent (the current 7-step hypothesis).
if (!pat.prepare("SELECT 1 FROM skills WHERE name = ?").get("Purchase Procedure")) {
  pat.prepare(`INSERT INTO skills (skill_id, name, description, steps, created_by, status)
    VALUES (?, ?, ?, ?, ?, ?)`).run(
    crypto.randomUUID(),
    "Purchase Procedure",
    "Full purchase cycle: request → source → quote → PO → receive → invoice → payment",
    JSON.stringify([
      {step: 1, role: "requester", action: "request item with specs"},
      {step: 2, role: "procurement", action: "source vendors and get quotes with technical specs"},
      {step: 3, role: "requester", action: "review quotes and confirm technical spec approval"},
      {step: 4, role: "ceo", action: "create purchase order"},
      {step: 5, role: "warehouse", action: "receive goods and record batch"},
      {step: 6, role: "accounting", action: "match invoice to PO and receipt"},
      {step: 7, role: "accounting", action: "process payment"}
    ]),
    "architect",
    "proposed"
  );
}

// Sales Order and Stock Count procedures — idempotent, same shape as the purchase
// cycle. They exist because XDOC.SALES_ORDER and XDOC.STOCK_COUNT declare these
// skills as their workflow: a declared workflow that resolves to nothing is a
// dangling reference, and the catalog is checked for exactly that.
for (const [name, description, steps] of [
  [
    "Sales Order Procedure",
    "Customer order → credit check → commitment → shipment → invoice → collection",
    [
      { step: 1, role: "sales", action: "record the customer order and its reference" },
      { step: 2, role: "accounting", action: "credit check the customer before the order is accepted" },
      { step: 3, role: "ceo", action: "accept the order and commit the delivery date" },
      { step: 4, role: "warehouse", action: "ship and record the packing list" },
      { step: 5, role: "accounting", action: "issue the sales invoice against the shipment" },
      { step: 6, role: "accounting", action: "collect and reconcile the receipt" },
    ],
  ],
  [
    "Stock Count Procedure",
    "Freeze → count → variance → approval → adjustment",
    [
      { step: 1, role: "warehouse", action: "freeze the stock and record the freeze timestamp" },
      { step: 2, role: "warehouse", action: "count the shelves and record book vs counted" },
      { step: 3, role: "accounting", action: "approve the variance and post the adjustment" },
    ],
  ],
]) {
  if (!pat.prepare("SELECT 1 FROM skills WHERE name = ?").get(name)) {
    pat.prepare(`INSERT INTO skills (skill_id, name, description, steps, created_by, status)
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      crypto.randomUUID(),
      name,
      description,
      JSON.stringify(steps),
      "architect",
      "proposed"
    );
  }
}

// CEO purchase-commitment gate on Purchase Procedure step 4 (create PO).
// Rules: < $1,000 → notify (delegate decides, CEO notified); >= $1,000 → must
// (CEO signs). Standing delegation: CEO → accounting, $1,000 per item and a
// $10,000 weekly cumulative cap (above it escalates back to CEO).
{
  const purchaseSkill = pat.prepare("SELECT skill_id FROM skills WHERE name = ?").get("Purchase Procedure");
  if (purchaseSkill && !pat.prepare("SELECT 1 FROM decision_points WHERE decision_point_id = ?").get("dp-purchase-commit")) {
    pat.prepare(`INSERT INTO decision_points (decision_point_id, skill_id, name, step_index, authority, rules, cumulative_limit, standing_delegation, status, created_by, approved_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?)`).run(
      "dp-purchase-commit",
      purchaseSkill.skill_id,
      "Purchase commitment (CEO)",
      4,
      "ceo",
      JSON.stringify([
        { priority: 1, when: { field: "amount", op: "lt", value: 1000 }, mode: "notify" },
        { priority: 2, when: { field: "amount", op: "gte", value: 1000 }, mode: "must" }
      ]),
      null, // CEO has no own cumulative cap in this example
      JSON.stringify({ to: "accounting", scope: { amount_max: 1000 }, limit: { window: "weekly", cap: 10000 } }),
      "architect",
      "architect"
    );
  }
}

// Idempotent baseline: ensure every existing skill has a skill_versions row.
{
  for (const sk of pat.prepare("SELECT skill_id FROM skills").all()) {
    ensureSkillBaseline(sk.skill_id);
  }
}

const app = express();
app.use(express.json());

// ============================================================================
// SESSION AUTHENTICATION (Debug_1 K1/K3)
//
// This must be mounted before the FIRST route definition: Express matches in
// registration order, so a gate added further down leaves everything above it open.
// (That mistake was made and caught here: with the gate mounted after the routes,
// POST /api/operations still answered 400 instead of 401.)
//
// Scope of the gate: /api only. Static dashboard assets stay readable so the login
// page can load; no data lives outside /api, and the static root is public/.
// ============================================================================
const sessionAuth = require("./kernel/session");
const authGate = require("./kernel/auth");
const people = require("./security/people");

app.post("/api/session", (req, res) => {
  try {
    const { name, pin } = req.body || {};
    const result = sessionAuth.login({
      name,
      pin,
      sourceIp: authGate.clientIp(req),
      userAgent: String(req.get("user-agent") || "").slice(0, 200),
    });
    // The permissions travel with the session: the shell has to show a person what they may do,
    // and asking a second endpoint on every page load would be a second source of the same answer.
    const actor = authority.resolve({ name: result.person?.name });
    res.json({ success: true, ...result, permissions: permissionsFor(actor) });
  } catch (err) {
    res.status(err.status || 401).json({ error: err.message, code: err.code || "LOGIN_FAILED" });
  }
});

/** Effective permissions for an actor: declared in the product, plus deployment grants. */
function permissionsFor(actor) {
  const declared = [...authority.declaredScopes(actor)].sort();
  const deployment = [
    ...new Set(
      authority
        .deploymentGrants()
        .map((pair) => pair.split(":").map((s) => (s || "").trim().toLowerCase()))
        .filter(([role, scope]) => role && scope && role === String(actor.role || "").toLowerCase())
        .map(([, scope]) => scope)
    ),
  ].sort();
  // A deployment grant that restates a declared one is not a second grant: the two sources are
  // reported without overlap, so the screen cannot imply somebody has a permission twice.
  const deploymentOnly = deployment.filter((scope) => !declared.includes(scope));
  return {
    scopes: [...new Set([...declared, ...deploymentOnly])].sort(),
    sources: { declared, deployment: deploymentOnly },
  };
}

app.get("/api/session", (req, res) => {
  const verdict = sessionAuth.parseToken(req.get("authorization"));
  if (!verdict.ok) return res.status(401).json({ error: verdict.reason, code: verdict.code });
  const actor = authority.resolve({ name: verdict.session.person_name });
  res.json({
    success: true,
    person: { name: verdict.session.person_name, role: verdict.session.role },
    permissions: permissionsFor(actor),
    expires_at: verdict.session.expires_at,
    origin: verdict.session.origin,
  });
});

app.delete("/api/session", (req, res) => {
  const verdict = sessionAuth.parseToken(req.get("authorization"));
  if (!verdict.ok) return res.status(401).json({ error: verdict.reason, code: verdict.code });
  sessionAuth.logout(verdict.session.session_id, {
    personName: verdict.session.person_name,
    sourceIp: authGate.clientIp(req),
  });
  res.json({ success: true, revoked: true });
});

// Audit surfaces: sessions and auth events are evidence, like everything else.
app.get("/api/session/sessions", (req, res) => {
  res.json({ sessions: sessionAuth.listSessions({ personName: req.query.person || null }) });
});
app.get("/api/session/events", (req, res) => {
  res.json({ events: sessionAuth.listAuthEvents({ limit: Number(req.query.limit) || 50 }) });
});

const authMiddleware = authGate.createAuthMiddleware({
  requireToken: process.env.PAT_AUTH !== "0",
  allowLoopbackAnonymous: process.env.PAT_ALLOW_ANON === "1",
});
app.use("/api", authMiddleware);
console.log(
  "[auth] session gate on /api " + (process.env.PAT_AUTH === "0" ? "DISABLED (PAT_AUTH=0)" : "enforced") +
    (process.env.PAT_ALLOW_ANON === "1" ? " · anonymous loopback allowed" : "")
);

// ----------------------------------------------------------------------------
// Small helper: run a function inside a transaction, commit/rollback for you.
// ----------------------------------------------------------------------------
// ============================================================================
// DECISION ENGINE — approval gates with thresholds, delegation, cumulative
// limits, and an immutable (hash-chained) approvals register.
// ============================================================================

function evaluateCondition(when, context) {
  if (!when || when.op === "always") return true;
  const actual = context?.[when.field];
  if (actual === undefined || actual === null) return false;
  switch (when.op) {
    case "lt": return Number(actual) < Number(when.value);
    case "lte": return Number(actual) <= Number(when.value);
    case "gt": return Number(actual) > Number(when.value);
    case "gte": return Number(actual) >= Number(when.value);
    case "eq": return String(actual) === String(when.value);
    default: return false;
  }
}

function activeTemporaryDelegations(decisionPointId) {
  const now = new Date().toISOString();
  return pat.prepare("SELECT * FROM delegations WHERE status = 'active'").all().filter((d) => {
    if (d.valid_from && now < d.valid_from) return false;
    if (d.valid_to && now > d.valid_to) return false;
    const dps = JSON.parse(d.decision_points || '["*"]');
    return dps.includes("*") || dps.includes(decisionPointId);
  });
}

function weeklyApprovedTotal(decider, decisionPointId) {
  const since = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  const rows = pat.prepare(
    "SELECT context FROM approvals WHERE decided_by = ? AND decision_point_id = ? AND decision != 'rejected' AND created_at >= ?"
  ).all(decider, decisionPointId, since);
  return rows.reduce((s, r) => s + (Number(JSON.parse(r.context || "{}").amount) || 0), 0);
}

/** Resolve a decision point against a context: returns who decides, whether it's
 *  a notify (auto-pass) or must (signature) gate, and whether a cumulative cap
 *  forced an escalation back to the authority. */
function resolveDecision(dp, context, tempDelegations) {
  const rules = JSON.parse(dp.rules || "[]");
  const rule = rules.slice().sort((a, b) => (a.priority || 0) - (b.priority || 0))
    .find((r) => evaluateCondition(r.when, context)) || null;
  let mode = rule?.mode || "must";
  const amount = Number(context?.amount || 0);

  let decider = dp.authority;
  let delegatedFrom = null;
  let delegate = null;
  let delegateLimit = null;

  const standing = dp.standing_delegation ? JSON.parse(dp.standing_delegation) : null;
  const temp = (tempDelegations || []).find(() => true);

  if (temp) {
    delegate = temp.to_person;
    delegatedFrom = temp.from_person;
    const scope = temp.scope ? JSON.parse(temp.scope) : null;
    if (scope && scope.amount_max != null && amount > Number(scope.amount_max)) { delegate = null; delegatedFrom = null; }
  } else if (standing) {
    delegate = standing.to;
    delegatedFrom = dp.authority;
    delegateLimit = standing.limit || null;
    const scope = standing.scope || null;
    if (scope && scope.amount_max != null && amount > Number(scope.amount_max)) { delegate = null; delegatedFrom = null; delegateLimit = null; }
  }

  if (delegate) decider = delegate;

  let overLimit = false;
  // Delegate's cumulative weekly cap (e.g. accounting max $10,000/week).
  if (delegate && delegateLimit) {
    if (weeklyApprovedTotal(decider, dp.decision_point_id) + amount > Number(delegateLimit.cap)) {
      overLimit = true;
      decider = dp.authority;
      delegatedFrom = null;
      delegate = null;
      mode = "must";
    }
  }
  // Authority's own cumulative cap (optional, decision-point level).
  const authLimit = dp.cumulative_limit ? JSON.parse(dp.cumulative_limit) : null;
  if (!overLimit && authLimit) {
    if (weeklyApprovedTotal(dp.authority, dp.decision_point_id) + amount > Number(authLimit.cap)) {
      overLimit = true;
      mode = "must";
    }
  }

  return { mode, decider, delegatedFrom, rule, overLimit };
}

/** Append an approval to the immutable register (hash-chained like the ledger). */
function recordApproval({ decisionPointId, workflowInstanceId, mode, decision, decidedBy, delegatedFrom, authority, context, rule }) {
  const approvalId = crypto.randomUUID();
  const payloadHash = crypto.createHash("sha256")
    .update(JSON.stringify({ decisionPointId, workflowInstanceId, decision, decidedBy, delegatedFrom, authority, context }))
    .digest("hex");
  // Signature stub — the security engine (not yet built) will replace this with
  // a real Ed25519 signature keyed to the decider's public_key.
  const signature = JSON.stringify({ key_id: null, algorithm: "ed25519", value: "UNSIGNED", note: "security engine stub" });
  const prev = pat.prepare("SELECT hash FROM approvals ORDER BY created_at DESC, rowid DESC LIMIT 1").get();
  const prevHash = prev?.hash || "GENESIS";
  const hash = crypto.createHash("sha256")
    .update(prevHash + payloadHash + signature + decision + approvalId)
    .digest("hex");
  pat.prepare(`
    INSERT INTO approvals (approval_id, decision_point_id, workflow_instance_id, mode, decision, decided_by, delegated_from, authority, context, payload_hash, signature, rule, prev_hash, hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    approvalId, decisionPointId, workflowInstanceId || null, mode, decision, decidedBy,
    delegatedFrom || null, authority || null, JSON.stringify(context || {}), payloadHash, signature,
    rule ? JSON.stringify(rule) : null, prevHash, hash
  );
  return { approvalId, hash };
}

/** Record the feedback outcome of a decision (lighter append-only log than
 *  the signed approvals register — no hash chain, just a normal INSERT). */
function recordDecisionOutcome({ approvalId, workflowInstanceId, decisionPointId, result, reason, amount, recordedBy }) {
  const VALID = ["proceeded", "postponed", "rejected", "modified"];
  if (!VALID.includes(result)) throw new Error(`Invalid outcome result: ${result}`);
  const outcomeId = crypto.randomUUID();
  pat.prepare(`
    INSERT INTO decision_outcomes (outcome_id, approval_id, workflow_instance_id, decision_point_id, result, reason, amount, recorded_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    outcomeId, approvalId || null, workflowInstanceId || null, decisionPointId || null,
    result, reason || null, amount != null ? Number(amount) : null, recordedBy || null
  );
  return { outcomeId, result };
}

/** Compute the completeness diff for an object (specs + fields) — enforced at gates. */
function objectCompleteness(objectId) {
  const obj = pat.prepare("SELECT * FROM objects WHERE object_id = ?").get(objectId);
  if (!obj) return null;
  const specs = pat.prepare("SELECT * FROM object_specs WHERE object_id = ?").all(objectId);
  return computeCompleteness("object", {
    name: obj.name,
    object_type: obj.object_type,
    uom: obj.uom,
    sku: obj.sku,
    specs,
  });
}

/** Compute the completeness diff for a pending party — enforced at gates. */
function partyCompleteness(pendingId) {
  const p = pat.prepare("SELECT * FROM pending_parties WHERE pending_id = ?").get(pendingId);
  if (!p) return null;
  return computeCompleteness("party", {
    name: p.name,
    party_type: p.party_type,
    tax_id: p.tax_id,
    payment_terms_days: p.payment_terms_days,
  });
}

/** Apply an amendment to a steps array (pure), renumbering step numbers. */
function applyAmendment(steps, type, position, newStep) {
  const arr = steps.map((s) => ({ ...s }));
  const idx = Number(position);
  switch (type) {
    case "insert_step":
      if (!newStep || !newStep.role || !newStep.action) throw new Error("insert_step requires new_step { role, action }");
      arr.splice(idx, 0, { role: newStep.role, action: newStep.action });
      break;
    case "remove_step":
      if (!arr[idx]) throw new Error(`No step at position ${idx}`);
      arr.splice(idx, 1);
      break;
    case "change_role":
      if (!arr[idx]) throw new Error(`No step at position ${idx}`);
      arr[idx] = { ...arr[idx], role: newStep.role };
      break;
    case "change_action":
      if (!arr[idx]) throw new Error(`No step at position ${idx}`);
      arr[idx] = { ...arr[idx], action: newStep.action };
      break;
    case "reorder": {
      if (!newStep || newStep.to_position == null) throw new Error("reorder requires new_step { to_position }");
      if (!arr[idx]) throw new Error(`No step at position ${idx}`);
      const [moved] = arr.splice(idx, 1);
      arr.splice(Number(newStep.to_position), 0, moved);
      break;
    }
    default:
      throw new Error("Unknown amendment type: " + type);
  }
  return arr.map((s, i) => ({ ...s, step: i + 1 }));
}

/** Diff two step arrays by role:action signature — for the "since last time" view. */
function diffSteps(oldSteps, newSteps) {
  const oldSig = new Set((oldSteps || []).map((s) => `${s.role}:${s.action}`));
  const newSig = new Set((newSteps || []).map((s) => `${s.role}:${s.action}`));
  const added = (newSteps || []).filter((s) => !oldSig.has(`${s.role}:${s.action}`)).map((s) => `${s.role}: ${s.action}`);
  const removed = (oldSteps || []).filter((s) => !newSig.has(`${s.role}:${s.action}`)).map((s) => `${s.role}: ${s.action}`);
  return { from: (oldSteps || []).length, to: (newSteps || []).length, added, removed, changed: [] };
}

/** Append an immutable skill_versions row (hash-chained) with the diff. */
function recordSkillVersion(skillId, version, newSteps, oldSteps, approvedBy, decisionPoints) {
  const diff = diffSteps(oldSteps, newSteps);
  const versionId = crypto.randomUUID();
  const payloadHash = crypto.createHash("sha256")
    .update(JSON.stringify({ skillId, version, steps: newSteps, diff, decisionPoints }))
    .digest("hex");
  const prev = pat.prepare("SELECT hash FROM skill_versions ORDER BY created_at DESC, rowid DESC LIMIT 1").get();
  const prevHash = prev?.hash || "GENESIS";
  const hash = crypto.createHash("sha256").update(prevHash + payloadHash + versionId).digest("hex");
  pat.prepare(`
    INSERT INTO skill_versions (version_id, skill_id, version, steps, decision_points, diff, status, approved_by, prev_hash, hash)
    VALUES (?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?)
  `).run(versionId, skillId, version, JSON.stringify(newSteps || []), decisionPoints ? JSON.stringify(decisionPoints) : null, JSON.stringify(diff), approvedBy || null, prevHash, hash);
  return { version, diff, hash };
}

/** Idempotent baseline: write a version row for a skill's current state if none exists. */
function ensureSkillBaseline(skillId) {
  const existing = pat.prepare("SELECT 1 FROM skill_versions WHERE skill_id = ? LIMIT 1").get(skillId);
  if (existing) return;
  const skill = pat.prepare("SELECT * FROM skills WHERE skill_id = ?").get(skillId);
  if (!skill) return;
  const steps = JSON.parse(skill.steps || "[]");
  recordSkillVersion(skillId, skill.version || 1, steps, [], skill.approved_by || skill.created_by, null);
}

/** Resolve an abstract workflow role ("requester", "ceo", "procurement", …)
 *  to a concrete persona name. "requester" resolves to the workflow creator. */
function resolveRoleToName(role, createdBy) {
  if (!role) return null;
  if (role === "requester") return createdBy || "requester";
  // Exact persona-name match first (steps sometimes carry names like "Ink").
  const byName = pat.prepare("SELECT name FROM persons WHERE name = ?").get(role);
  if (byName) return byName.name;
  // Then role match (case-insensitive: "ceo", "procurement", …).
  const byRole = pat.prepare("SELECT name FROM persons WHERE role = ?").get(String(role).toLowerCase());
  if (byRole) return byRole.name;
  return role; // fallback: use the role string as-is
}

/** Send a message to the persona a workflow step has been assigned to. The
 *  message carries the request context and asks for their next move (the
 *  learning loop), rather than a bare "run workflows". */
function notifyStepAssigned(instanceId, step, assignedRole, createdBy, context, customBody) {
  const name = resolveRoleToName(assignedRole, createdBy);
  if (!name) return name;
  const ctx = (context && typeof context === "object") ? context : {};
  const item = ctx.item || ctx.object_name || ctx.party_name || ctx.purpose || (ctx.items && ctx.items.length ? ctx.items.map((i) => i.name + " ×" + i.qty).join(", ") : null) || (typeof context === "string" && context.trim() ? context.trim().slice(0, 120) : "the requested item");
  const qty = ctx.quantity ? ` × ${ctx.quantity} pcs` : "";
  const vendor = ctx.vendor || "";
  const subject = customBody ? `Action needed: ${item}` : `Step ${step.step}: ${step.action}`;
  const body = customBody || [
    `${createdBy || "A colleague"} started a workflow for "${item}"${qty}${vendor ? ` — vendor: ${vendor}` : ""}.`,
    ``,
    `You're on step ${step.step}: ${step.action}.`,
    ``,
    `What's your next move? Reply here and I'll act on it — e.g. "draft a PI request to ${vendor || "the vendor"}" or "confirm and advance".`,
  ].join("\n");
  pat.prepare("INSERT INTO messages (message_id, from_role, to_role, subject, body, linked_workflow_id) VALUES (?,?,?,?,?,?)")
    .run(crypto.randomUUID(), "Pat", name, subject, body, instanceId);
  return name;
}

/** When a workflow starts, the first step is often the requester's own action
 *  ("request item") — which is satisfied the moment the workflow is created. So
 *  if step 1 is the requester, skip straight to step 2 and hand off to the next
 *  actor. Returns { current_step, assigned_to, skipped }. */
function initialAdvance(steps, creator) {
  if (steps.length > 1 && steps[0]?.role === "requester") {
    return {
      current_step: 2,
      assigned_to: resolveRoleToName(steps[1]?.role, creator),
      skipped: true,
      next_step: steps[1],
    };
  }
  return {
    current_step: 1,
    assigned_to: resolveRoleToName(steps[0]?.role, creator),
    skipped: false,
    next_step: steps[0] || null,
  };
}

// --- Decision endpoints (evaluate + immutable record) ---

app.get("/api/pat/decision-points", (_req, res) => {
  res.json(pat.prepare("SELECT * FROM decision_points ORDER BY step_index, name").all());
});

app.get("/api/pat/approvals", (_req, res) => {
  res.json(pat.prepare("SELECT * FROM approvals ORDER BY created_at DESC, rowid DESC").all());
});

// Episodic memory: the immutable tool-call trace log.
app.get("/api/pat/traces", (_req, res) => {
  res.json(pat.prepare("SELECT * FROM pat_traces ORDER BY created_at DESC, rowid DESC LIMIT 200").all());
});

app.post("/api/pat/decisions/evaluate", (req, res) => {
  const { decision_point_id, context = {} } = req.body;
  const dp = pat.prepare("SELECT * FROM decision_points WHERE decision_point_id = ?").get(decision_point_id);
  if (!dp) return res.status(404).json({ error: "Decision point not found" });
  const temp = activeTemporaryDelegations(decision_point_id);
  const resolution = resolveDecision(dp, context, temp);
  res.json({
    decision_point: { id: dp.decision_point_id, name: dp.name, authority: dp.authority },
    context,
    resolution,
    weekly_total: weeklyApprovedTotal(resolution.decider, decision_point_id),
  });
});

app.post("/api/pat/decisions/record", (req, res) => {
  // Debug_1 H2: `decided_by` used to come from the request body, so the register could
  // name anyone. The decider is the session, full stop.
  const { decision_point_id, workflow_instance_id, context = {}, decision } = req.body;
  const decided_by = req.actor ? req.actor.name : null;
  const dp = pat.prepare("SELECT * FROM decision_points WHERE decision_point_id = ?").get(decision_point_id);
  if (!dp) return res.status(404).json({ error: "Decision point not found" });
  const temp = activeTemporaryDelegations(decision_point_id);
  const r = resolveDecision(dp, context, temp);

  let finalDecision, finalDecidedBy;
  if (r.mode === "must") {
    if (!decision || !["approved", "rejected"].includes(decision)) {
      return res.status(400).json({ error: "MUST approval — provide decision: 'approved' or 'rejected'", resolution: r });
    }
    finalDecision = decision;
    // The person who actually decided. A delegate records themselves, with the authority
    // they acted under, rather than the person they stood in for.
    finalDecidedBy = decided_by;
    if (r.decider && String(r.decider).toLowerCase() !== String(decided_by).toLowerCase()) {
      return res.status(403).json({
        error: `${decided_by} is not the resolved decider for this gate (${r.decider})`,
        code: "NOT_THE_DECIDER",
        resolution: r,
      });
    }
  } else {
    finalDecision = "auto_passed";
    finalDecidedBy = r.decider;
  }

  const rec = recordApproval({
    decisionPointId: decision_point_id,
    workflowInstanceId: workflow_instance_id || null,
    mode: r.mode,
    decision: finalDecision,
    decidedBy: finalDecidedBy,
    delegatedFrom: r.delegatedFrom,
    authority: dp.authority,
    context,
    rule: r.rule,
  });
  res.status(201).json({ ...rec, resolution: r, decision: finalDecision, decided_by: finalDecidedBy });
});

// --- Decision outcomes (feedback memory: what happened AFTER a decision) ---
app.get("/api/pat/decision-outcomes", (_req, res) => {
  res.json(pat.prepare("SELECT * FROM decision_outcomes ORDER BY created_at DESC, rowid DESC").all());
});

app.post("/api/pat/decision-outcomes", (req, res) => {
  const { approval_id, workflow_id, decision_point_id, result, reason, amount, recorded_by } = req.body;
  try {
    const rec = recordDecisionOutcome({
      approvalId: approval_id,
      workflowInstanceId: workflow_id,
      decisionPointId: decision_point_id,
      result,
      reason,
      amount,
      recordedBy: recorded_by || "api",
    });
    res.status(201).json(rec);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- Delegations (temporary transfers, e.g. day-off) ---
app.get("/api/pat/delegations", (_req, res) => {
  res.json(pat.prepare("SELECT * FROM delegations ORDER BY created_at DESC").all());
});

app.post("/api/pat/delegations", (req, res) => {
  const { from_person, to_person, decision_points = ["*"], valid_from, valid_to, reason, scope } = req.body;
  if (!from_person || !to_person) return res.status(400).json({ error: "from_person and to_person required" });
  const id = crypto.randomUUID();
  pat.prepare(`
    INSERT INTO delegations (delegation_id, from_person, to_person, decision_points, valid_from, valid_to, reason, scope)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, from_person, to_person, JSON.stringify(decision_points), valid_from || null, valid_to || null, reason || null, scope ? JSON.stringify(scope) : null);
  res.status(201).json(pat.prepare("SELECT * FROM delegations WHERE delegation_id = ?").get(id));
});

// ----------------------------------------------------------------------------
// CORE POSTING ENGINE
// Every schema from operations-schema.md funnels through here. This is the
// one place that understands "operation_type -> what happens in the DB."
// ----------------------------------------------------------------------------

/**
 * Posts a balanced journal entry: entries = [{ account_code, debit, credit, tags }]
 * Inserts into ledger.events + ledger.entries inside one transaction.
 * The DB triggers (hash chain, balance check, immutability) do the real enforcement —
 * this function just shapes the insert correctly.
 */
app.post("/api/operations", async (req, res) => {
  try {
    // One call: validation of the operation type, the transaction and the handlers all
    // live in ledger/posting.js, so HTTP and the tool layer share one posting path.
    const result = await ledgerCore.apply(req.body);
    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- Ledger --------------------------------------------------------------
app.get("/api/ledger/accounts", async (_req, res) => {
  const r = await pool.query(`
    SELECT account_id, code, name, level, parent_id, account_type, normal_balance, is_active
    FROM ledger.accounts
    ORDER BY code
  `);
  res.json(r.rows);
});

// --- posting proposals (Debug_1 H1) ------------------------------------------
// A tool proposes; a person approves. The approval executes exactly the operation that
// was proposed, once, attributed to the approver.
app.get("/api/pat/proposals", (req, res) => {
  res.json({
    proposals: proposals.list({
      status: req.query.status || null,
      proposedBy: req.query.proposed_by || null,
      limit: Number(req.query.limit) || 50,
    }),
  });
});

app.get("/api/pat/proposals/:id", (req, res) => {
  const proposal = proposals.get(req.params.id);
  if (!proposal) return res.status(404).json({ error: "proposal not found", code: "NOT_FOUND" });
  res.json(proposal);
});

// ============================================================================
// People, roles and permissions.
//
// Reads and writes here are the declaration layer the product was missing: a role could only be
// set by a seed script and a permission only by editing .env. Both are now rows, and every write
// needs the "admin" scope — so the only path to a permission is a person who already holds the
// power to grant it.
// ============================================================================
app.get("/api/security/vocabulary", (req, res) => {
  res.json({ success: true, scopes: people.scopes({ pat }), roles: people.roles({ pat }) });
});

app.get("/api/people", requireScope("admin"), (req, res) => {
  res.json({
    success: true,
    people: people.people({ pat, includeInactive: req.query?.include_inactive !== "0" }),
    scopes: people.scopes({ pat }),
    roles: people.roles({ pat }),
  });
});

app.get("/api/people/audit", requireScope("admin"), (req, res) => {
  res.json({ success: true, entries: people.auditLog({ pat, limit: req.query?.limit }) });
});

app.post("/api/people", requireScope("admin"), (req, res) => {
  try {
    const { name, role, email, pin, scopes, reason } = req.body || {};
    const result = people.declare({ pat, name, role, email, pin, scopes, actor: req.actor?.name, reason });
    res.status(201).json(result);
  } catch (err) {
    res.status(err.name === "PeopleError" ? 400 : 500).json({ error: err.message, code: err.code || "PEOPLE_ERROR" });
  }
});

app.patch("/api/people/:id", requireScope("admin"), (req, res) => {
  try {
    const { role, active, reason } = req.body || {};
    if (role !== undefined) {
      const result = people.setRole({ pat, personId: req.params.id, role, actor: req.actor?.name, reason });
      return res.json(result);
    }
    if (active === false) {
      return res.json(people.deactivate({ pat, personId: req.params.id, actor: req.actor?.name, reason }));
    }
    if (active === true) {
      return res.json(people.reactivate({ pat, personId: req.params.id, actor: req.actor?.name }));
    }
    res.status(400).json({ error: "send { role } or { active }", code: "NOTHING_TO_CHANGE" });
  } catch (err) {
    res.status(err.name === "PeopleError" ? 400 : 500).json({ error: err.message, code: err.code || "PEOPLE_ERROR" });
  }
});

app.put("/api/people/:id/scopes", requireScope("admin"), (req, res) => {
  try {
    const { scopes, reason } = req.body || {};
    res.json(people.setScopes({ pat, personId: req.params.id, scopes, actor: req.actor?.name, reason }));
  } catch (err) {
    res.status(err.name === "PeopleError" ? 400 : 500).json({ error: err.message, code: err.code || "PEOPLE_ERROR" });
  }
});

app.post("/api/people/:id/pin", requireScope("admin"), (req, res) => {
  try {
    const { pin } = req.body || {};
    res.json(people.setPin({ pat, personId: req.params.id, pin, actor: req.actor?.name }));
  } catch (err) {
    res.status(err.name === "PeopleError" || err.code === "WEAK_CREDENTIAL" ? 400 : 500).json({ error: err.message, code: err.code || "PEOPLE_ERROR" });
  }
});

app.post("/api/security/roles", requireScope("admin"), (req, res) => {
  try {
    const { role, label, description, scopes } = req.body || {};
    res.status(201).json(people.declareRole({ pat, role, label, description, scopes, actor: req.actor?.name }));
  } catch (err) {
    res.status(err.name === "PeopleError" ? 400 : 500).json({ error: err.message, code: err.code || "PEOPLE_ERROR" });
  }
});

app.put("/api/security/roles/:role/scopes", requireScope("admin"), (req, res) => {
  try {
    const { scope, granted, reason } = req.body || {};
    const result = granted
      ? people.grantToRole({ pat, role: req.params.role, scope, actor: req.actor?.name, reason })
      : people.revokeFromRole({ pat, role: req.params.role, scope, actor: req.actor?.name, reason });
    res.json(result);
  } catch (err) {
    res.status(err.name === "PeopleError" ? 400 : 500).json({ error: err.message, code: err.code || "PEOPLE_ERROR" });
  }
});

// --- jurisdiction basis (settings) -----------------------------------------
// The basis decides which obligations the platform reports, so reading it is open to any
// signed-in person and changing it needs the governance scope.
app.get("/api/settings/jurisdictions", (req, res) => {
  res.json({ success: true, options: jurisdictionSettings.options() });
});

app.get("/api/settings/jurisdiction", (req, res) => {
  res.json({ success: true, ...jurisdictionSettings.get({ pat }) });
});

app.get("/api/settings/jurisdiction/obligations", (req, res) => {
  const { kind, layer, outcome } = req.query || {};
  const result = jurisdictionSettings.obligations({ pat, kind, layer, outcome });
  res.json({ success: result.configured !== false, ...result });
});

app.get("/api/settings/jurisdiction/history", (req, res) => {
  res.json({ success: true, history: jurisdictionSettings.history({ pat, limit: req.query?.limit }) });
});

app.put("/api/settings/jurisdiction", requireScope("ceo"), (req, res) => {
  try {
    const { basis, reason } = req.body || {};
    const result = jurisdictionSettings.set({ pat, basis, actor: req.actor?.name, reason });
    res.json({ success: true, ...result });
  } catch (err) {
    const status = err.name === "JurisdictionError" ? 400 : 500;
    res.status(status).json({ error: err.message, code: err.code || "JURISDICTION_ERROR", details: err.details || null });
  }
});

app.post("/api/pat/proposals/:id/approve", requireScope("accounting", "finance"), async (req, res) => {
  try {
    const result = await proposals.approve(req.params.id, { actor: req.actor, note: req.body?.note || null });
    res.status(result.already ? 200 : 201).json(result);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, code: err.code || "APPROVAL_FAILED", proposal: err.proposal || null });
  }
});

app.post("/api/pat/proposals/:id/reject", requireScope("accounting", "finance"), (req, res) => {
  try {
    res.json(proposals.reject(req.params.id, { actor: req.actor, note: req.body?.note || null }));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, code: err.code || "REJECT_FAILED" });
  }
});

// Verify the ledger hash chain (Debug_1 H8). Before this there was no verifier at all:
// the chain could be broken and nothing would say so.
app.get("/api/ledger/verify-chain", async (_req, res) => {
  try {
    const rows = (await pool.query("SELECT seq, event_id, ok, reason FROM ledger.verify_chain()")).rows;
    const bad = rows.filter((r) => !r.ok);
    return res.status(bad.length ? 409 : 200).json({
      ok: bad.length === 0,
      checked: rows.length,
      failures: bad,
      note: "content hashes are recomputed from the current entries, so a changed amount breaks the chain",
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// --- FX rates: read-only (WP6) --------------------------------------------
// Reports show the rate and its date next to a functional amount, and a 2026 statement must
// reproduce the 2026 rate — so the store is readable and has no write endpoint: rates arrive
// through an operator script or an import job this build does not provide.
app.get("/api/fx/rates", async (req, res) => {
  if (!pool) return res.status(503).json({ error: "the rate store is in PostgreSQL, which is not configured", code: "FX_STORE_UNAVAILABLE" });
  const { base, quote, rate_type: rateType, on, limit } = req.query || {};
  const conditions = [];
  const params = [];
  const bind = (value) => {
    params.push(value);
    return `$${params.length}`;
  };
  if (base) conditions.push(`base = ${bind(String(base).toUpperCase())}`);
  if (quote) conditions.push(`quote = ${bind(String(quote).toUpperCase())}`);
  if (rateType) conditions.push(`rate_type = ${bind(String(rateType))}`);
  if (on) conditions.push(`rate_date <= ${bind(String(on))}::date`);
  const cap = Math.max(1, Math.min(500, Number(limit) || 100));
  try {
    const { rows } = await pool.query(
      // rate_date is a calendar date, not an instant: read as text. A JS Date here is serialised
      // through the local timezone and can report the previous day as the date a rate applies —
      // in a table used as audit evidence, that is a wrong fact, not a formatting detail.
      `SELECT rate_id, base, quote, rate::text AS rate, rate_date::text AS rate_date,
              rate_type, source, rate_basis, published_at, fetched_at::text AS fetched_at, created_by
         FROM ledger.fx_rates
        ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
        ORDER BY rate_date DESC, fetched_at DESC
        LIMIT ${cap}`,
      params
    );
    res.json({ success: true, count: rows.length, rates: rows });
  } catch (err) {
    // node-postgres reports a refused connection as an AggregateError whose `message` is EMPTY —
    // the Debug_1 lesson. An endpoint that answers "the rate store could not be read: " tells an
    // operator nothing, so the cause is assembled explicitly.
    const cause =
      err.message ||
      (Array.isArray(err.errors) && err.errors[0]?.message) ||
      err.code ||
      err.errors?.[0]?.code ||
      "connection refused";
    res.status(503).json({
      error: `the rate store could not be read (${err.code || "unreachable"}): ${cause}`,
      code: "FX_STORE_UNAVAILABLE",
      hint: "ledger.fx_rates lives in PostgreSQL; nothing about the rate store is cached in SQLite",
    });
  }
});

app.get("/api/ledger/trial-balance", async (_req, res) => {
  const r = await pool.query(`SELECT * FROM ledger.trial_balance`);
  res.json(r.rows);
});

app.get("/api/ledger/events", async (_req, res) => {
  const r = await pool.query(`
    SELECT e.event_id, e.event_type, e.status, e.event_timestamp, e.source_ref,
           COALESCE(SUM(en.debit_amount), 0) AS amount,
           COALESCE(MAX(en.currency), 'USD') AS currency
    FROM ledger.events e
    LEFT JOIN ledger.entries en ON en.event_id = e.event_id
    GROUP BY e.event_id
    ORDER BY e.event_timestamp DESC
    LIMIT 20
  `);
  res.json(r.rows);
});

// Drill-down: the individual debit/credit lines for one event, used by the
// frontend's expandable ledger row.
app.get("/api/ledger/events/:id/entries", async (req, res) => {
  const r = await pool.query(`
    SELECT en.debit_amount, en.credit_amount, en.currency, en.tags, a.code, a.name
    FROM ledger.entries en
    JOIN ledger.accounts a ON a.account_id = en.account_id
    WHERE en.event_id = $1
    ORDER BY en.created_at
  `, [req.params.id]);
  res.json(r.rows);
});

// --- Warehouse -------------------------------------------------------------
app.get("/api/warehouses", async (_req, res) => res.json((await pool.query(`SELECT * FROM core.warehouses ORDER BY name`)).rows));
app.get("/api/warehouse/items", async (_req, res) => res.json((await pool.query(`
  SELECT i.*, a1.code AS inventory_account_code, a1.name AS inventory_account_name,
         a2.code AS cogs_account_code, a2.name AS cogs_account_name
  FROM core.items i
  LEFT JOIN ledger.accounts a1 ON a1.account_id = i.inventory_account_id
  LEFT JOIN ledger.accounts a2 ON a2.account_id = i.cogs_account_id
`)).rows));
app.get("/api/warehouse/batches", async (_req, res) => res.json((await pool.query(`SELECT * FROM core.batches WHERE quantity_remaining > 0 ORDER BY received_date`)).rows));
app.get("/api/warehouse/movements", async (_req, res) => res.json((await pool.query(
  `SELECT sm.*, i.sku, i.description AS item_name
   FROM core.stock_movements sm
   JOIN core.items i ON i.item_id = sm.item_id
   ORDER BY sm.created_at DESC LIMIT 100`
)).rows));

// Flat index of all production BOMs (finished items with an active BOM).
app.get("/api/warehouse/boms", async (_req, res) => {
  const r = await pool.query(`
    SELECT i.item_id, i.sku, i.description, b.bom_id, p.name as supplier_name
    FROM core.boms b
    JOIN core.items i ON i.item_id = b.output_item_id
    LEFT JOIN core.parties p ON p.party_id = i.default_supplier_id
    WHERE i.item_type = 'finished' AND b.status = 'active'
    ORDER BY i.sku
  `);
  res.json(r.rows);
});

// Production BOM tree (Postgres core.boms / core.bom_lines).
app.get("/api/warehouse/bom/:item_id", async (req, res) => {
  try {
    const itemRes = await pool.query(
      `SELECT item_id, sku, description, item_type FROM core.items WHERE item_id = $1`,
      [req.params.item_id]
    );
    const item = itemRes.rows[0];
    if (!item) return res.status(404).json({ error: "Item not found" });

    const edges = await pool.query(`
      WITH RECURSIVE bom(output_item_id, component_item_id, quantity_per, uom, depth) AS (
        SELECT b.output_item_id, bl.component_item_id, bl.quantity_per, bl.uom, 1
        FROM core.boms b
        JOIN core.bom_lines bl ON bl.bom_id = b.bom_id
        WHERE b.output_item_id = $1 AND b.status = 'active'
        UNION ALL
        SELECT b.output_item_id, bl.component_item_id, bl.quantity_per, bl.uom, bom.depth + 1
        FROM core.boms b
        JOIN core.bom_lines bl ON bl.bom_id = b.bom_id
        JOIN bom ON b.output_item_id = bom.component_item_id
        WHERE b.status = 'active' AND bom.depth < 32
      )
      SELECT bom.output_item_id, bom.component_item_id, bom.quantity_per, bom.uom, bom.depth,
             i.sku, i.description, i.item_type
      FROM bom
      JOIN core.items i ON i.item_id = bom.component_item_id
      ORDER BY bom.depth, i.sku
    `, [req.params.item_id]);

    if (edges.rows.length === 0) {
      return res.json({ item, tree: null });
    }

    const info = new Map([[item.item_id, { sku: item.sku, description: item.description, item_type: item.item_type }]]);
    const childrenByParent = new Map();
    for (const e of edges.rows) {
      info.set(e.component_item_id, { sku: e.sku, description: e.description, item_type: e.item_type });
      if (!childrenByParent.has(e.output_item_id)) childrenByParent.set(e.output_item_id, []);
      childrenByParent.get(e.output_item_id).push(e);
    }

    // Fetch supplier names for all items in the tree
    const allIds = [...info.keys()];
    if (allIds.length > 0) {
      const ph = allIds.map((_, i) => `$${i + 1}`).join(",");
      const suppRes = await pool.query(
        `SELECT i.item_id, p.name as supplier_name FROM core.items i LEFT JOIN core.parties p ON p.party_id = i.default_supplier_id WHERE i.item_id IN (${ph})`,
        allIds
      );
      for (const row of suppRes.rows) {
        if (info.has(row.item_id)) info.get(row.item_id).supplier_name = row.supplier_name;
      }
    }

    function buildNode(itemId, edgeAttrs) {
      const i = info.get(itemId);
      if (!i) return null;
      const node = {
        item_id: itemId,
        sku: i.sku,
        description: i.description,
        item_type: i.item_type,
        supplier_name: i.supplier_name || null,
        ...(edgeAttrs || {}),
        children: [],
      };
      for (const e of childrenByParent.get(itemId) || []) {
        const child = buildNode(e.component_item_id, {
          quantity_per: Number(e.quantity_per),
          uom: e.uom,
          depth: e.depth,
        });
        if (child) node.children.push(child);
      }
      return node;
    }

    const tree = buildNode(item.item_id, null);

    // Cost roll-up: walk the tree, add unit_cost and total_cost from batches
    async function addCosts(node) {
      if (!node) return 0;
      for (const child of node.children || []) {
        await addCosts(child);
      }
      // Look up weighted-average unit cost from batches
      const costRes = await pool.query(
        `SELECT COALESCE(SUM(quantity_remaining * unit_cost) / NULLIF(SUM(quantity_remaining), 0), 0) AS avg_cost
         FROM core.batches WHERE item_id = $1 AND quantity_remaining > 0`,
        [node.item_id]
      );
      const unitCost = Number(costRes.rows[0]?.avg_cost || 0);
      // Sum children's total_cost for subassembly roll-up
      const childrenCost = (node.children || []).reduce((sum, c) => sum + (c.total_cost || 0), 0);
      const qty = Number(node.quantity_per || 1);
      node.unit_cost = unitCost;
      node.total_cost = qty * unitCost + childrenCost;
      node.labor_rate = null;
      node.overhead_rate = null;
      node.machine_hours = null;
    }
    await addCosts(tree);

    // Top-level cost summary
    const cost_summary = {
      material_cost: tree.total_cost || 0,
      total_cost: tree.total_cost || 0,
      note: "unit_cost from weighted-average batch value. labor_rate/overhead_rate are placeholders for absorption costing (IAS 2.14-15).",
    };

    res.json({ item, tree, cost_summary });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Documents (Order / Invoice / Payment / Production Order chain) --------
app.get("/api/documents", async (req, res) => {
  const { type, party_id } = req.query;
  const clauses = [];
  const params = [];
  if (type) { params.push(type); clauses.push(`d.operation_type = $${params.length}`); }
  if (party_id) { params.push(party_id); clauses.push(`d.party_id = $${params.length}`); }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const r = await pool.query(
    `SELECT d.*, p.name AS party_name
     FROM core.documents d
     LEFT JOIN core.parties p ON p.party_id = d.party_id
     ${where} ORDER BY d.created_at DESC LIMIT 200`,
    params
  );
  res.json(r.rows);
});

// --- Followups ---------------------------------------------------------
app.get("/api/followups", async (req, res) => {
  const { status = "open", role, tag } = req.query;
  const clauses = [`status = $1`];
  const params = [status];
  if (role) { params.push(role); clauses.push(`LOWER(assigned_role) = LOWER($${params.length})`); }
  if (tag) { params.push(`%${tag}%`); clauses.push(`tags::text ILIKE $${params.length}`); }
  const r = await pool.query(`SELECT * FROM core.followups WHERE ${clauses.join(" AND ")} ORDER BY due_date NULLS LAST`, params);
  res.json(r.rows);
});

// Cleanup: remove a followup outright (test data / mistaken entries).
app.delete("/api/followups/:id", async (req, res) => {
  const r = await pool.query(`DELETE FROM core.followups WHERE followup_id = $1 RETURNING followup_id`, [req.params.id]);
  if (!r.rows.length) return res.status(404).json({ error: "Followup not found" });
  res.json({ deleted: r.rows[0].followup_id });
});

// --- Parties -------------------------------------------------------------
app.get("/api/parties", async (req, res) => {
  const { type } = req.query;
  const r = type
    ? await pool.query(`SELECT * FROM core.parties WHERE party_type = $1 ORDER BY name`, [type])
    : await pool.query(`SELECT * FROM core.parties ORDER BY name`);
  res.json(r.rows);
});
app.post("/api/parties", async (req, res) => {
  const { party_type, name, tax_id, default_currency = "USD", payment_terms_days = 30 } = req.body;
  const r = await pool.query(
    `INSERT INTO core.parties (party_type, name, tax_id, default_currency, payment_terms_days) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [party_type, name, tax_id, default_currency, payment_terms_days]
  );
  res.status(201).json(r.rows[0]);
});

// --- Org chart -------------------------------------------------------------
app.get("/api/org-nodes", async (_req, res) => res.json((await pool.query(`SELECT * FROM core.org_nodes ORDER BY created_at`)).rows));
app.post("/api/org-nodes", async (req, res) => {
  const { name, title, department, parent_id } = req.body;
  const r = await pool.query(
    `INSERT INTO core.org_nodes (name, title, department, parent_id) VALUES ($1,$2,$3,$4) RETURNING *`,
    [name, title, department, parent_id || null]
  );
  res.status(201).json(r.rows[0]);
});
app.delete("/api/org-nodes/:id", async (req, res) => {
  const children = await pool.query(`SELECT 1 FROM core.org_nodes WHERE parent_id = $1`, [req.params.id]);
  if (children.rows.length) return res.status(400).json({ error: "Node has reports — reassign or remove them first" });
  await pool.query(`DELETE FROM core.org_nodes WHERE node_id = $1`, [req.params.id]);
  res.status(204).end();
});

// ============================================================================
// PAT LAYER API — SQLite routes for chat, messages, skills, workflows
// All under /api/pat/* to keep them separate from the Postgres engine.
// ============================================================================

// --- Skills / procedures ------------------------------------------------
app.get("/api/pat/skills", (req, res) => {
  const { status } = req.query;
  let rows;
  if (status) {
    rows = pat.prepare("SELECT * FROM skills WHERE status = ? ORDER BY name").all(status);
  } else {
    rows = pat.prepare("SELECT * FROM skills ORDER BY name").all();
  }
  res.json(rows);
});

// Immutable skill version history (the "how did we learn this" audit trail).
app.get("/api/pat/skills/:id/versions", (req, res) => {
  const rows = pat.prepare("SELECT * FROM skill_versions WHERE skill_id = ? ORDER BY version DESC").all(req.params.id);
  if (!rows.length) return res.status(404).json({ error: "No versions found for this skill" });
  res.json(rows);
});

app.post("/api/pat/skills", (req, res) => {
  const { skill_id, name, description, steps, created_by } = req.body;
  if (!name) return res.status(400).json({ error: "name is required" });
  const id = skill_id || crypto.randomUUID();
  const stmt = pat.prepare(`
    INSERT INTO skills (skill_id, name, description, steps, created_by)
    VALUES (?, ?, ?, ?, ?)
  `);
  stmt.run(id, name, description || null, JSON.stringify(steps || []), created_by || null);
  res.status(201).json(pat.prepare("SELECT * FROM skills WHERE skill_id = ?").get(id));
});

app.patch("/api/pat/skills/:id", (req, res) => {
  const { status, approved_by, version, steps, description } = req.body;
  const existing = pat.prepare("SELECT * FROM skills WHERE skill_id = ?").get(req.params.id);
  if (!existing) return res.status(404).json({ error: "Skill not found" });
  const newVersion = version !== undefined ? version : existing.version + 1;
  pat.prepare(`
    UPDATE skills SET status = ?, approved_by = ?, version = ?,
    steps = ?, description = ?, updated_at = datetime('now')
    WHERE skill_id = ?
  `).run(
    status || existing.status,
    approved_by || existing.approved_by,
    newVersion,
    steps ? JSON.stringify(steps) : existing.steps,
    description || existing.description,
    req.params.id
  );
  res.json(pat.prepare("SELECT * FROM skills WHERE skill_id = ?").get(req.params.id));
});

// --- Workflow instances --------------------------------------------------
app.get("/api/pat/workflows", (req, res) => {
  const { status, assigned_to } = req.query;
  let sql = "SELECT * FROM workflow_instances WHERE 1=1";
  const params = [];
  if (status) { sql += " AND status = ?"; params.push(status); }
  if (assigned_to) { sql += " AND assigned_to = ?"; params.push(assigned_to); }
  sql += " ORDER BY created_at DESC";
  res.json(pat.prepare(sql).all(...params));
});

app.post("/api/pat/workflows", (req, res) => {
  const { skill_id, context, created_by } = req.body;
  if (!skill_id) return res.status(400).json({ error: "skill_id is required" });
  const skill = pat.prepare("SELECT * FROM skills WHERE skill_id = ?").get(skill_id);
  if (!skill) return res.status(404).json({ error: "Skill not found" });
  const steps = JSON.parse(skill.steps || "[]");
  const id = crypto.randomUUID();
  const adv = initialAdvance(steps, created_by);
  pat.prepare(`
    INSERT INTO workflow_instances (instance_id, skill_id, total_steps, steps, context, created_by, assigned_to, current_step)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, skill_id, steps.length, JSON.stringify(steps), JSON.stringify(context || {}), created_by || null, adv.assigned_to, adv.current_step);
  notifyStepAssigned(id, adv.next_step, adv.next_step?.role, created_by, context || {});
  res.status(201).json(pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(id));
});

app.patch("/api/pat/workflows/:id", (req, res) => {
  const { status, current_step, assigned_to } = req.body;
  const existing = pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(req.params.id);
  if (!existing) return res.status(404).json({ error: "Workflow not found" });
  pat.prepare(`
    UPDATE workflow_instances SET status = ?, current_step = ?,
    assigned_to = ?, updated_at = datetime('now')
    WHERE instance_id = ?
  `).run(
    status || existing.status,
    current_step !== undefined ? current_step : existing.current_step,
    assigned_to || existing.assigned_to,
    req.params.id
  );
  res.json(pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(req.params.id));
});

// Cleanup: remove a workflow instance (test data / abandoned instances).
app.delete("/api/pat/workflows/:id", (req, res) => {
  const existing = pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(req.params.id);
  if (!existing) return res.status(404).json({ error: "Workflow not found" });
  pat.prepare("DELETE FROM workflow_instances WHERE instance_id = ?").run(req.params.id);
  res.json({ deleted: req.params.id, was: existing.status });
});

// --- Workflow amendments (propose / review) ---
app.get("/api/pat/workflow-amendments", (req, res) => {
  const { status } = req.query;
  const rows = status
    ? pat.prepare("SELECT * FROM workflow_amendments WHERE status = ? ORDER BY created_at DESC").all(status)
    : pat.prepare("SELECT * FROM workflow_amendments ORDER BY created_at DESC").all();
  res.json(rows);
});

app.post("/api/pat/workflow-amendments", async (req, res) => {
  const { workflow_id, type, position, new_step, reason, proposed_by } = req.body;
  const wf = pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(workflow_id);
  if (!wf) return res.status(404).json({ error: "Workflow not found" });
  const skill = pat.prepare("SELECT * FROM skills WHERE skill_id = ?").get(wf.skill_id);
  if (!skill) return res.status(404).json({ error: "Parent skill not found" });
  const currentSteps = (wf.steps && JSON.parse(wf.steps).length) ? JSON.parse(wf.steps) : JSON.parse(skill.steps || "[]");
  try {
    const newSteps = applyAmendment(currentSteps, type, position, new_step);
    pat.prepare("UPDATE workflow_instances SET steps = ?, total_steps = ?, updated_at = datetime('now') WHERE instance_id = ?")
      .run(JSON.stringify(newSteps), newSteps.length, wf.instance_id);
    const amendmentId = crypto.randomUUID();
    pat.prepare(`INSERT INTO workflow_amendments (amendment_id, instance_id, skill_id, type, position, new_step, reason, status, proposed_by, diff)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      amendmentId, wf.instance_id, wf.skill_id, type, position, JSON.stringify(new_step || null),
      reason || null, "proposed", proposed_by || "pat", JSON.stringify({ before: currentSteps, after: newSteps })
    );
    const due = `(now() + interval '2 days')::date`;
    await pool.query(
      `INSERT INTO core.followups (source_operation_id, source_operation_type, task_type, description, assigned_role, due_date)
       VALUES ($1,$2,$3,$4,$5,${due})`,
      [amendmentId, "workflow_amendment", "review_amendment", `Review workflow amendment: ${type} at step ${position} — ${reason || "no reason"}`, "Ink"]
    );
    res.status(201).json(pat.prepare("SELECT * FROM workflow_amendments WHERE amendment_id = ?").get(amendmentId));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch("/api/pat/workflow-amendments/:id", async (req, res) => {
  const { decision, approved_by } = req.body;
  const am = pat.prepare("SELECT * FROM workflow_amendments WHERE amendment_id = ?").get(req.params.id);
  if (!am) return res.status(404).json({ error: "Amendment not found" });
  if (decision === "approved") {
    const skill = pat.prepare("SELECT * FROM skills WHERE skill_id = ?").get(am.skill_id);
    const wf = pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(am.instance_id);
    const newSteps = (wf && wf.steps && JSON.parse(wf.steps).length) ? JSON.parse(wf.steps) : JSON.parse(skill.steps || "[]");
    const newVersion = (skill.version || 1) + 1;
    recordSkillVersion(am.skill_id, newVersion, newSteps, JSON.parse(skill.steps || "[]"), approved_by || "Ink");
    pat.prepare("UPDATE skills SET steps = ?, version = ?, status = 'approved', approved_by = ?, updated_at = datetime('now') WHERE skill_id = ?")
      .run(JSON.stringify(newSteps), newVersion, approved_by || "Ink", am.skill_id);
    pat.prepare("UPDATE workflow_amendments SET status = 'approved', approved_by = ?, approved_at = datetime('now') WHERE amendment_id = ?")
      .run(approved_by || "Ink", am.amendment_id);
    await pool.query("UPDATE core.followups SET status='done', resolved_at=now(), resolved_by=$1 WHERE source_operation_id=$2 AND status='open'", [approved_by || "Ink", am.amendment_id]);
    return res.json({ ...pat.prepare("SELECT * FROM workflow_amendments WHERE amendment_id = ?").get(am.amendment_id), promoted: true, skill_version: newVersion });
  }
  if (decision === "rejected") {
    pat.prepare("UPDATE workflow_amendments SET status = 'rejected', approved_by = ?, approved_at = datetime('now') WHERE amendment_id = ?")
      .run(approved_by || "Ink", am.amendment_id);
    await pool.query("UPDATE core.followups SET status='done', resolved_at=now(), resolved_by=$1 WHERE source_operation_id=$2 AND status='open'", [approved_by || "Ink", am.amendment_id]);
    return res.json({ ...pat.prepare("SELECT * FROM workflow_amendments WHERE amendment_id = ?").get(am.amendment_id), promoted: false });
  }
  res.status(400).json({ error: "decision must be 'approved' or 'rejected'" });
});

// --- Messages ------------------------------------------------------------
app.get("/api/pat/messages", (req, res) => {
  const { to_role, from_role, status } = req.query;
  let sql = "SELECT * FROM messages WHERE 1=1";
  const params = [];
  if (to_role) { sql += " AND LOWER(to_role) = LOWER(?)"; params.push(to_role); }
  if (from_role) { sql += " AND LOWER(from_role) = LOWER(?)"; params.push(from_role); }
  if (status) { sql += " AND status = ?"; params.push(status); }
  sql += " ORDER BY created_at DESC";
  res.json(pat.prepare(sql).all(...params));
});

app.post("/api/pat/messages", (req, res) => {
  const { from_role, to_role, subject, body, linked_operation_id, linked_workflow_id, thread_id } = req.body;
  if (!from_role || !to_role) return res.status(400).json({ error: "from_role and to_role required" });
  const id = crypto.randomUUID();
  pat.prepare(`
    INSERT INTO messages (message_id, from_role, to_role, subject, body, linked_operation_id, linked_workflow_id, thread_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, from_role, to_role, subject || null, body || null, linked_operation_id || null, linked_workflow_id || null, thread_id || null);
  res.status(201).json(pat.prepare("SELECT * FROM messages WHERE message_id = ?").get(id));
});

app.patch("/api/pat/messages/:id/read", (req, res) => {
  pat.prepare("UPDATE messages SET status = 'read' WHERE message_id = ?").run(req.params.id);
  res.json(pat.prepare("SELECT * FROM messages WHERE message_id = ?").get(req.params.id));
});

// --- Conversations (chat history per persona) ----------------------------
app.get("/api/pat/conversations", (req, res) => {
  const { persona_role } = req.query;
  let sql = "SELECT * FROM conversations";
  const params = [];
  if (persona_role) { sql += " WHERE persona_role = ?"; params.push(persona_role); }
  sql += " ORDER BY updated_at DESC";
  res.json(pat.prepare(sql).all(...params));
});

app.post("/api/pat/conversations", (req, res) => {
  const { persona_role, persona_name, thread_label, linked_operation_id } = req.body;
  if (!persona_role || !persona_name) return res.status(400).json({ error: "persona_role and persona_name required" });
  const id = crypto.randomUUID();
  pat.prepare(`
    INSERT INTO conversations (conversation_id, persona_role, persona_name, thread_label, linked_operation_id)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, persona_role, persona_name, thread_label || null, linked_operation_id || null);
  res.status(201).json(pat.prepare("SELECT * FROM conversations WHERE conversation_id = ?").get(id));
});

// --- agent reply -------------------------------------------------------------------------------------
// Pat answers a colleague with RAG, and creates a missing object/workflow through the kernel gate so the request
// is never blocked by absent master data. The reply is appended to the thread. Creation failures are recorded
// and routed to HIL by documents/agent-reply.js; they do not prevent the answer.
app.post("/api/pat/conversations/:id/reply", async (req, res) => {
  const conversation = pat.prepare("SELECT * FROM conversations WHERE conversation_id = ?").get(req.params.id);
  if (!conversation) return res.status(404).json({ error: "conversation not found" });
  const text = String(req.body?.content || "").trim();
  if (!text) return res.status(400).json({ error: "content required" });
  try {
    const agentReply = require("./documents/agent-reply.js");
    const ai = require("./pat-ai.js");
    const caller = { name: req.actor.name, title: req.actor.role || "Staff", dept: req.actor.role || "Unassigned" };
    const callTool = async (name, args) =>
      execute({ name, args }, caller, executeTool, (t) => traceStep({ ...t, conversationId: null, persona: caller, iteration: null, phase: t.blocked ? "blocked" : "act" }));
    const result = await agentReply.replyTo({
      pat, text, documentId: conversation.thread_label || null, actor: caller.name,
      chat: async ({ system, user }) => (await ai.chat([{ role: "system", content: system }, { role: "user", content: user }])),
      callTool,
    });
    const msgs = JSON.parse(conversation.messages || "[]");
    msgs.push({ role: "Pat", content: result.reply, timestamp: new Date().toISOString() });
    pat.prepare("UPDATE conversations SET messages = ?, updated_at = datetime('now') WHERE conversation_id = ?").run(JSON.stringify(msgs), conversation.conversation_id);
    return res.json({ conversation_id: conversation.conversation_id, reply: result.reply, created: result.created,
      duplicateChecks: result.duplicateChecks, errors: result.errors, hil: result.hil,
      prompt_version: result.prompt_version });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/pat/conversations/:id/messages", (req, res) => {
  const { role, content } = req.body;
  if (!role || !content) return res.status(400).json({ error: "role and content required" });
  const existing = pat.prepare("SELECT * FROM conversations WHERE conversation_id = ?").get(req.params.id);
  if (!existing) return res.status(404).json({ error: "Conversation not found" });
  const msgs = JSON.parse(existing.messages || "[]");
  msgs.push({ role, content, timestamp: new Date().toISOString() });
  pat.prepare("UPDATE conversations SET messages = ?, updated_at = datetime('now') WHERE conversation_id = ?")
    .run(JSON.stringify(msgs), req.params.id);
  res.json(pat.prepare("SELECT * FROM conversations WHERE conversation_id = ?").get(req.params.id));
});

// ============================================================================
// AI CHAT with tool execution — Pat actually does things
// ============================================================================

// Tool definitions — JSON schemas sent to the LLM
const PAT_TOOLS = getToolSchemas(); // single source of truth: kernel/registry.js

/**
 * Execute a tool call and return the result.
 */
/**
 * Resolve a party name to its id, tolerating an unreachable ledger.
 * A proposal must be recordable even when PostgreSQL is down — the human still needs to
 * see the request, and the approver is the one who finds out the master is missing.
 */
async function resolvePartyId(name) {
  if (!name) return { partyId: null, warning: null };
  try {
    const r = await pool.query("SELECT party_id FROM core.parties WHERE LOWER(name) LIKE LOWER($1) LIMIT 1", [`%${name}%`]);
    return { partyId: r.rows[0]?.party_id || null, warning: r.rows[0] ? null : `no party master entry for "${name}"` };
  } catch (err) {
    return { partyId: null, warning: `party master unreachable (${err.code || err.message}) — resolve before approving` };
  }
}

async function executeTool(tool, persona) {
  const { name, args } = tool;
  try {
    // Document-harness tools live in documents/tools.js — same kernel gate,
    // separate module so the ingestion rules stay reviewable in one place.
    if (documents.tools.owns(name)) return documents.tools.run(name, args, persona);
    switch (name) {
      case "create_object": {
        // Dedupe: fuzzy-search existing objects by name before inserting.
        const newName = String(args.name || "");
        const normalizedNewNameLower = newName.toLowerCase();
        const existingObjs = pat.prepare("SELECT object_id, name, object_type, sku, promotion_status FROM objects").all();
        for (const ex of existingObjs) {
          if (nameMatches(ex.name, normalizedNewNameLower) || nameMatches(newName, ex.name.toLowerCase())) {
            return { success: true, object: ex, deduped: true, note: "Existing object found: " + ex.name };
          }
        }

        const id = crypto.randomUUID();
        pat.prepare("INSERT INTO objects (object_id, name, object_type, sku, uom, created_by, promotion_status) VALUES (?,?,?,?,?,?,'pending')")
          .run(id, args.name, args.object_type, args.sku || null, args.uom || 'EA', args.created_by || persona.name);
        const obj = pat.prepare("SELECT * FROM objects WHERE object_id = ?").get(id);

        // Start the New Object Approval workflow
        const skill = pat.prepare("SELECT * FROM skills WHERE name = 'New Object Approval'").get();
        let wf = null;
        if (skill) {
          const steps = JSON.parse(skill.steps || '[]');
          const wfId = crypto.randomUUID();
          const creator = args.created_by || persona.name;
          const c = objectCompleteness(id);

          if (c && c.missing_for_hil.length) {
            // Not HIL-ready: hold at step 1 (requester), notify the creator to fill
            // the gaps, and do NOT create an Ink review followup.
            pat.prepare("INSERT INTO workflow_instances (instance_id, skill_id, total_steps, steps, context, created_by, assigned_to, current_step) VALUES (?,?,?,?,?,?,?,?)")
              .run(wfId, skill.skill_id, steps.length, JSON.stringify(steps), JSON.stringify({object_id: id, object_name: args.name, object_type: args.object_type}), creator, resolveRoleToName("requester", creator), 1);
            wf = pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(wfId);
            notifyStepAssigned(wfId, steps[0], "requester", creator,
              { object_name: args.name, object_type: args.object_type, missing_for_hil: c.missing_for_hil },
              `Object "${args.name}" created but missing for HIL: ${c.missing_for_hil.join(", ")}. Please provide specs/fields.`);
          } else {
            const adv = initialAdvance(steps, creator);
            pat.prepare("INSERT INTO workflow_instances (instance_id, skill_id, total_steps, steps, context, created_by, assigned_to, current_step) VALUES (?,?,?,?,?,?,?,?)")
              .run(wfId, skill.skill_id, steps.length, JSON.stringify(steps), JSON.stringify({object_id: id, object_name: args.name, object_type: args.object_type}), creator, adv.assigned_to, adv.current_step);
            wf = pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(wfId);
            notifyStepAssigned(wfId, adv.next_step, adv.next_step?.role, creator, { object_name: args.name, object_type: args.object_type });

            // Create followup for Ink (step 2)
            const due = `(now() + interval '3 days')::date`;
            await pool.query(
              `INSERT INTO core.followups (source_operation_id, source_operation_type, task_type, description, assigned_role, due_date)
               VALUES ($1,$2,$3,$4,$5,${due}) RETURNING followup_id`,
              [wfId, 'workflow', 'confirm_object', 'HIL review needed: confirm "' + args.name + '" as ' + args.object_type + ' — verify name, type, and specs', 'Ink']
            );
          }
        }

        return { success: true, object: obj, workflow: wf };
      }

      case "add_spec": {
        const obj = pat.prepare("SELECT * FROM objects WHERE object_id = ?").get(args.object_id);
        if (!obj) return { success: false, error: "Object not found", hint: "Call create_object first, then use its returned object_id for add_spec" };
        const id = crypto.randomUUID();
        pat.prepare("INSERT INTO object_specs (spec_id, object_id, attribute, value, unit) VALUES (?,?,?,?,?)")
          .run(id, args.object_id, args.attribute, args.value, args.unit || null);

        // If this spec completes the object for HIL, and its New Object Approval
        // workflow is still held at step 1 (requester), advance it to Ink.
        const c = objectCompleteness(args.object_id);
        if (c && c.missing_for_hil.length === 0) {
          const wf = pat.prepare("SELECT * FROM workflow_instances WHERE context LIKE ? AND status = 'active' ORDER BY created_at DESC LIMIT 1").get(`%${args.object_id}%`);
          if (wf && (wf.current_step || 1) === 1) {
            const skill = pat.prepare("SELECT * FROM skills WHERE skill_id = ?").get(wf.skill_id);
            const steps = (wf.steps && JSON.parse(wf.steps).length) ? JSON.parse(wf.steps) : (skill ? JSON.parse(skill.steps || "[]") : []);
            const inkStep = steps[1] || { step: 2, role: "Ink", action: "review and confirm object as HIL (verify specs, name, type)" };
            pat.prepare("UPDATE workflow_instances SET current_step = 2, assigned_to = 'Ink', updated_at = datetime('now') WHERE instance_id = ?").run(wf.instance_id);
            notifyStepAssigned(wf.instance_id, inkStep, "Ink", wf.created_by, { object_name: obj.name, object_type: obj.object_type });
            const due = `(now() + interval '3 days')::date`;
            await pool.query(
              `INSERT INTO core.followups (source_operation_id, source_operation_type, task_type, description, assigned_role, due_date)
               VALUES ($1,$2,$3,$4,$5,${due}) RETURNING followup_id`,
              [wf.instance_id, 'workflow', 'confirm_object', 'HIL review needed: confirm "' + obj.name + '" as ' + obj.object_type + ' — verify name, type, and specs', 'Ink']
            );
          }
        }

        return { success: true, spec_id: id };
      }

      case "create_relation": {
        const parent = pat.prepare("SELECT * FROM objects WHERE object_id = ?").get(args.parent_object_id);
        const child = pat.prepare("SELECT * FROM objects WHERE object_id = ?").get(args.child_object_id);
        if (!parent) return { success: false, error: "Parent object not found", hint: "Create the object first with create_object, then use its real object_id" };
        if (!child) return { success: false, error: "Child object not found", hint: "Create the object first with create_object, then use its real object_id" };
        const id = crypto.randomUUID();
        pat.prepare("INSERT INTO object_relations (relation_id, parent_object_id, child_object_id, relation_type, quantity_per_unit, notes, discovered_by) VALUES (?,?,?,?,?,?,?)")
          .run(id, args.parent_object_id, args.child_object_id, args.relation_type, args.quantity_per_unit || null, args.notes || null, persona.name);
        return { success: true, relation_id: id };
      }

      case "create_item": {
        const sku = String(args.sku || "").trim();
        if (!sku) return { success: false, error: "sku is required" };
        const existing = await pool.query("SELECT * FROM core.items WHERE sku = $1", [sku]);
        if (existing.rows[0]) return { success: true, item: existing.rows[0], deduped: true };

        // Default account mapping by item_type; explicit codes override.
        const invDefaults = { raw: "1200", wip: "1210", finished: "1220", service: null };
        const invCode = args.inventory_account_code || invDefaults[args.item_type] || null;
        const cogsCode = args.cogs_account_code || (args.item_type === "service" ? null : "5000");

        let inventoryAccountId = null;
        if (invCode) {
          const r = await pool.query("SELECT account_id FROM ledger.accounts WHERE code = $1", [invCode]);
          inventoryAccountId = r.rows[0]?.account_id || null;
        }
        let cogsAccountId = null;
        if (cogsCode) {
          const r = await pool.query("SELECT account_id FROM ledger.accounts WHERE code = $1", [cogsCode]);
          cogsAccountId = r.rows[0]?.account_id || null;
        }

        // Look up default supplier if provided
        let supplierId = null;
        if (args.default_supplier) {
          const sr = await pool.query("SELECT party_id FROM core.parties WHERE name ILIKE $1 AND party_type = 'vendor'", ["%" + String(args.default_supplier).trim() + "%"]);
          supplierId = sr.rows[0]?.party_id || null;
        }

        const r = await pool.query(
          `INSERT INTO core.items (sku, description, item_type, uom, costing_method, inventory_account_id, cogs_account_id, default_supplier_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [sku, args.description, args.item_type, args.uom || "EA", args.costing_method || "weighted_average", inventoryAccountId, cogsAccountId, supplierId]
        );
        return { success: true, item: r.rows[0] };
      }

      case "set_item_supplier": {
        const itemRes = await pool.query("SELECT item_id FROM core.items WHERE sku = $1", [String(args.sku).trim()]);
        if (!itemRes.rows[0]) return { success: false, error: "Item not found", hint: "Create the item first with create_item" };
        const partyRes = await pool.query("SELECT party_id FROM core.parties WHERE name ILIKE $1 AND party_type = 'vendor'", ["%" + String(args.supplier_name).trim() + "%"]);
        if (!partyRes.rows[0]) return { success: false, error: "Vendor not found", hint: "Create the vendor first with create_party or via HIL" };
        await pool.query("UPDATE core.items SET default_supplier_id = $1 WHERE item_id = $2", [partyRes.rows[0].party_id, itemRes.rows[0].item_id]);
        return { success: true, sku: args.sku, supplier_name: args.supplier_name };
      }

      case "record_stock_movement": {
        // Money-adjacent, so it fails closed: the Rust implementation owns stock. The JS core has no stock
        // path, and silently pretending otherwise would post nothing and report success.
        const core = require("./ledger/core");
        if (core.mode() !== "rust") {
          return { success: false, code: "CORE_CANNOT_POST_STOCK",
            error: `stock movements require the Rust ledger core (PAT_LEDGER_CORE=rust); configured core is "${core.mode()}" — nothing was posted` };
        }
        // A currency is mandatory: core batches store a unit cost without a currency, so the ledger event cannot
        // inherit one. Defaulting to USD silently posted a EUR cost as USD.
        const ccy = String(args.currency || "").toUpperCase();
        if (!/^[A-Z]{3}$/.test(ccy)) {
          return { success: false, code: "CURRENCY_REQUIRED",
            error: "currency is required (ISO 4217): the batch store has no currency, so the ledger event cannot infer it and would default to USD" };
        }
        const qty = String(args.quantity ?? "").trim();
        if (!/^\d+(\.\d{1,4})?$/.test(qty)) return { success: false, code: "QUANTITY_INVALID", error: "quantity must be a decimal string" };
        // The ledger keeps its own item master (core.items); an object from the workflow layer is not an item the
        // stock FK can reference. Resolve in core.items first, then fall back to the workflow-layer object.
        const sku = String(args.item_sku || "").toUpperCase();
        let item = null;
        {
          const { rows } = await pool.query("SELECT item_id, sku FROM core.items WHERE is_active AND upper(sku) = $1 LIMIT 1", [sku]);
          if (rows[0]) item = { object_id: rows[0].item_id, sku: rows[0].sku, source: "core.items" };
        }
        if (!item) {
          const obj = pat.prepare("SELECT object_id, sku FROM objects WHERE upper(coalesce(sku,'')) = ? LIMIT 1").get(sku);
          if (obj) item = { object_id: obj.object_id, sku: obj.sku, source: "objects" };
        }
        if (!item) return { success: false, code: "ITEM_UNKNOWN", error: `no item or object with SKU ${args.item_sku}` };
        // The Rust core validates the warehouse against core.warehouses by id. Sending the code was rejected
        // with "Unknown or inactive warehouse" even though the warehouse exists.
        let wh = pat.prepare("SELECT warehouse_id, code FROM warehouses WHERE upper(code) = ? AND active = 1 LIMIT 1").get(String(args.warehouse_code || "").toUpperCase());
        if (!wh) {
          // The workflow layer and the ledger layer keep separate warehouse masters; a code that exists only in
          // SQLite is not a warehouse the Rust core can post against. Resolve in core.warehouses by name or id.
          const { rows } = await pool.query(
            "SELECT warehouse_id, name FROM core.warehouses WHERE is_active AND (lower(name) = lower($1) OR warehouse_id::text = $1) LIMIT 1",
            [String(args.warehouse_code || "")]);
          if (rows[0]) wh = { warehouse_id: rows[0].warehouse_id, code: rows[0].name };
        }
        if (!wh) return { success: false, code: "WAREHOUSE_UNKNOWN", error: `no warehouse ${args.warehouse_code}` };
        let from = null;
        if (args.movement_type === "transfer") {
          const src = pat.prepare("SELECT warehouse_id, code FROM warehouses WHERE upper(code) = ? AND active = 1 LIMIT 1").get(String(args.from_warehouse_code || "").toUpperCase());
          if (!src) return { success: false, code: "WAREHOUSE_UNKNOWN", error: "a transfer needs from_warehouse_code" };
          if (src.warehouse_id === wh.warehouse_id) return { success: false, code: "SAME_WAREHOUSE", error: "a transfer must name two different warehouses" };
          from = src.warehouse_id;
        }
        const op = {
          operation_type: "stock_movement",
          movement_type: args.movement_type,
          item_id: item.object_id,
          warehouse_id: wh.warehouse_id,
          from_warehouse_id: from,
          quantity: qty,
          source_ref: args.source_ref || null,
          currency: ccy,
          context: args.context || args.movement_type,
          batch: args.unit_cost ? { unit_cost: String(args.unit_cost), reference: args.source_ref || null } : null,
        };
        try {
          // Replay guard: with a source_ref, the same movement is posted at most once. Without it the core
          // will happily create a second movement and a second batch (measured: replay produced 2 movements).
          if (op.source_ref) {
            const { rows: prior } = await pool.query(
              `SELECT movement_id::text AS movement_id, ledger_event_id::text AS event_id, quantity::text AS quantity
                 FROM core.stock_movements
                WHERE item_id = $1 AND coalesce(to_warehouse, from_warehouse) = $2
                  AND movement_type::text = $3 AND source_ref = $4
                ORDER BY created_at LIMIT 1`,
              [op.item_id, op.warehouse_id, op.movement_type, op.source_ref]);
            if (prior[0]) {
              return { success: true, duplicate: true, movement: { movementId: prior[0].movement_id, ledgerEventId: prior[0].event_id },
                item: item.sku, warehouse: args.warehouse_code, note: "already posted for this source_ref — nothing was posted again" };
            }
          }
          const result = await core.apply(op);
          return { success: true, movement: result, item: item.sku, warehouse: wh.code };
        } catch (err) {
          const msg = String(err && err.message || "");
          if (/uq_stock_movements_document|uq_events_source_ref_type|duplicate key/.test(msg)) {
            return { success: true, duplicate: true, note: "the database refused a second movement for this source_ref — nothing was posted", detail: msg.slice(0, 200) };
          }
          return { success: false, code: "STOCK_POST_FAILED", error: err.message };
        }
      }
      case "check_stock": {
        let skus = [];
        if (args.sku) {
          skus = String(args.sku).split(",").map((s) => s.trim()).filter(Boolean);
        }
        let query, params;
        if (skus.length > 0) {
          const placeholders = skus.map((_, i) => `$${i + 1}`).join(",");
          query = `SELECT i.sku, i.description, COALESCE(SUM(b.quantity_remaining), 0) AS on_hand
                   FROM core.items i
                   LEFT JOIN core.batches b ON b.item_id = i.item_id
                   WHERE i.sku IN (${placeholders})
                   GROUP BY i.sku, i.description ORDER BY i.sku`;
          params = skus;
        } else {
          query = `SELECT i.sku, i.description, COALESCE(SUM(b.quantity_remaining), 0) AS on_hand
                   FROM core.items i
                   LEFT JOIN core.batches b ON b.item_id = i.item_id
                   GROUP BY i.sku, i.description HAVING SUM(b.quantity_remaining) > 0
                   ORDER BY i.sku`;
          params = [];
        }
        const r = await pool.query(query, params);
        return { success: true, stock: r.rows.map((row) => ({ sku: row.sku, description: row.description, on_hand: Number(row.on_hand) })) };
      }

      case "create_bom": {
        const itemRes = await pool.query("SELECT item_id FROM core.items WHERE sku = $1", [args.output_sku]);
        const outputItemId = itemRes.rows[0]?.item_id;
        if (!outputItemId) return { success: false, error: "Output item not found by SKU: " + args.output_sku };

        const existing = await pool.query(
          "SELECT * FROM core.boms WHERE output_item_id = $1 AND status = 'active' ORDER BY version DESC LIMIT 1",
          [outputItemId]
        );
        if (existing.rows[0]) return { success: true, bom: existing.rows[0], deduped: true };

        const r = await pool.query(
          "INSERT INTO core.boms (output_item_id) VALUES ($1) RETURNING *",
          [outputItemId]
        );
        return { success: true, bom: r.rows[0] };
      }

      case "add_bom_line": {
        const componentRes = await pool.query("SELECT item_id FROM core.items WHERE sku = $1", [args.component_sku]);
        const componentItemId = componentRes.rows[0]?.item_id;
        if (!componentItemId) return { success: false, error: "Component item not found by SKU: " + args.component_sku };

        const r = await pool.query(
          `INSERT INTO core.bom_lines (bom_id, component_item_id, quantity_per, uom)
           VALUES ($1,$2,$3,$4)
           ON CONFLICT (bom_id, component_item_id) DO UPDATE SET quantity_per = excluded.quantity_per, uom = excluded.uom
           RETURNING *`,
          [args.bom_id, componentItemId, Number(args.quantity_per), args.uom || "EA"]
        );
        return { success: true, line: r.rows[0] };
      }

      case "send_message": {
        const id = crypto.randomUUID();
        pat.prepare("INSERT INTO messages (message_id, from_role, to_role, subject, body, linked_workflow_id) VALUES (?,?,?,?,?,?)")
          .run(id, args.from_role || persona.name, args.to_role, args.subject || "From Pat", args.body, args.linked_workflow_id || null);
        return { success: true, message_id: id, to: args.to_role, linked_workflow_id: args.linked_workflow_id || null };
      }

      case "execute_sourcing_plan": {
        // ONE-PANE GATE: send RFQs to every pre-matched vendor from the workflow context.
        const wf = pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(args.workflow_id);
        if (!wf) return { success: false, error: "Workflow not found: " + args.workflow_id };
        let ctx = {};
        try { ctx = typeof wf.context === "string" ? JSON.parse(wf.context) : (wf.context || {}); } catch (_) { ctx = {}; }
        const components = Array.isArray(ctx.components) ? ctx.components : [];
        if (!components.length) {
          return { success: false, error: "Workflow context has no pre-matched components", hint: "The plan must include components:[{sku,qty,supplier}]" };
        }
        // Group components by supplier
        const bySupplier = {};
        for (const c of components) {
          const sup = c.supplier || "UNASSIGNED";
          if (!bySupplier[sup]) bySupplier[sup] = [];
          bySupplier[sup].push(c);
        }
        const itemLabel = ctx.item || ctx.description || "requested item";
        const sent = [];
        const skipped = [];
        for (const [supplier, comps] of Object.entries(bySupplier)) {
          if (supplier === "UNASSIGNED") continue;
          // Dedup guard: skip if an RFQ was already sent to this vendor for this workflow
          const already = pat.prepare("SELECT message_id FROM messages WHERE to_role = ? AND linked_workflow_id = ? AND subject LIKE 'RFQ:%'").get(supplier, wf.instance_id);
          if (already) { skipped.push({ supplier, reason: "RFQ already sent", message_id: already.message_id }); continue; }
          const body = [
            `Dear ${supplier},`,
            ``,
            `We would like to request a quotation for the following for our ${itemLabel} production:`,
            ...comps.map((c, i) => `  ${i + 1}. ${c.sku}${c.name ? " — " + c.name : ""} — ${c.qty} units`),
            ``,
            `Please provide unit price, lead time, and delivery terms (incoterm).`,
            args.notes ? `\nNotes: ${args.notes}` : "",
            ``,
            `Workflow: ${wf.instance_id.slice(0, 8)}`,
          ].filter((l) => l !== null).join("\n");
          const id = crypto.randomUUID();
          pat.prepare("INSERT INTO messages (message_id, from_role, to_role, subject, body, linked_workflow_id) VALUES (?,?,?,?,?,?)")
            .run(id, persona.name, supplier, `RFQ: ${itemLabel} — ${comps.length} item(s)`, body, wf.instance_id);
          sent.push({ supplier, items: comps.map((c) => c.sku), message_id: id });
        }
        const unassigned = bySupplier["UNASSIGNED"] || [];
        return { success: true, workflow_id: wf.instance_id, rfqs_sent: sent.length, sent, skipped, unassigned: unassigned.map((c) => c.sku) };
      }

      case "create_followup": {
        // Debug_1 K4: this value was interpolated into the SQL text
        // (`interval '${args.due_in_days} days'`) and the gate only checked that the
        // argument was present. It is now a bound parameter, and validateArgs()
        // enforces the declared types, so a string can no longer reach the query.
        const dueDays = args.due_in_days == null ? null : Number(args.due_in_days);
        if (dueDays != null && (!Number.isInteger(dueDays) || dueDays < 0 || dueDays > 3650)) {
          return { success: false, error: "due_in_days must be an integer between 0 and 3650" };
        }
        const due = dueDays == null ? "NULL" : `(now() + ($7::int * interval '1 day'))::date`;
        const tags = args.linked_workflow_id ? { linked_workflow_id: args.linked_workflow_id } : {};
        // Normalize the assigned role to a canonical persona name ('pip'→'Pip', 'accounting'→'Priya Nair').
        let assignedRole = args.assigned_role;
        if (assignedRole) {
          const byName = pat.prepare("SELECT name FROM persons WHERE lower(name) = lower(?)").get(assignedRole);
          if (byName) {
            assignedRole = byName.name;
          } else {
            const byRole = pat.prepare("SELECT name FROM persons WHERE lower(role) = lower(?)").get(assignedRole);
            if (byRole) assignedRole = byRole.name;
          }
        }
        const r = await pool.query(
          `INSERT INTO core.followups (source_operation_id, source_operation_type, task_type, description, assigned_role, due_date, tags)
           VALUES ($1,$2,$3,$4,$5,${due || "NULL"}, $6) RETURNING followup_id`,
          [crypto.randomUUID(), "ai_chat", args.task_type, args.description || null, assignedRole, tags, dueDays ?? 0]
        );
        return { success: true, followup_id: r.rows[0].followup_id, assigned_to: assignedRole, linked_workflow_id: args.linked_workflow_id || null };
      }

      case "start_workflow": {
        // Accept either the skill_id (UUID) or the skill name — the LLM often
        // only sees the name from the SKILLS context block.
        let skill = pat.prepare("SELECT * FROM skills WHERE skill_id = ?").get(args.skill_id);
        if (!skill) {
          skill = pat.prepare("SELECT * FROM skills WHERE name = ?").get(args.skill_id);
        }
        if (!skill) return { success: false, error: "Skill not found", hint: "Use a real skill_id from the SKILLS context block" };
        // Avoid duplicates: return the existing active workflow for this skill + item.
        // Context may be an object ({item, ...}) OR a plain string (LLM-built) — handle both.
        let itemKey = "";
        if (args.context && typeof args.context === "object") {
          itemKey = String(args.context.item || "").toLowerCase();
        } else if (typeof args.context === "string") {
          // Extract a SKU-like token (e.g. "SCOOT-100") or fall back to the first 30 chars
          const skuMatch = args.context.match(/[A-Z][A-Z0-9]+-[A-Z0-9]+/);
          itemKey = (skuMatch ? skuMatch[0] : args.context.slice(0, 30)).toLowerCase();
        }
        const existing = itemKey
          ? pat.prepare("SELECT * FROM workflow_instances WHERE skill_id = ? AND status = 'active' AND LOWER(context) LIKE ? ORDER BY created_at DESC LIMIT 1").get(skill.skill_id, `%${itemKey}%`)
          : null;
        if (existing) {
          return { success: true, workflow: { ...existing, name: skill.name }, deduped: true };
        }
        const steps = JSON.parse(skill.steps || "[]");
        const creator = args.created_by || persona.name;
        const wfId = crypto.randomUUID();
        const adv = initialAdvance(steps, creator);
        pat.prepare("INSERT INTO workflow_instances (instance_id, skill_id, total_steps, steps, context, created_by, assigned_to, current_step) VALUES (?,?,?,?,?,?,?,?)")
          .run(wfId, skill.skill_id, steps.length, JSON.stringify(steps), JSON.stringify(args.context || {}), creator, adv.assigned_to, adv.current_step);
        const wf = pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(wfId);
        notifyStepAssigned(wfId, adv.next_step, adv.next_step?.role, creator, args.context || {});
        return { success: true, workflow: { ...wf, name: skill.name }, assigned_to: adv.assigned_to, current_step: adv.current_step, skipped_request: adv.skipped };
      }

      case "advance_workflow": {
        const wf = pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(args.workflow_id);
        if (!wf) return { success: false, error: "Workflow not found" };
        const skill = pat.prepare("SELECT * FROM skills WHERE skill_id = ?").get(wf.skill_id);
        if (!skill) return { success: false, error: "Parent skill not found" };
        const steps = (wf.steps && JSON.parse(wf.steps).length) ? JSON.parse(wf.steps) : JSON.parse(skill.steps || "[]");
        const nextStep = (wf.current_step || 1) + 1;
        if (nextStep > steps.length) {
          pat.prepare("UPDATE workflow_instances SET status = 'completed', current_step = ?, updated_at = datetime('now') WHERE instance_id = ?")
            .run(steps.length, args.workflow_id);
          return { success: true, workflow: pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(args.workflow_id), message: "Workflow completed" };
        }
        const next = steps[nextStep - 1];
        const assignedTo = resolveRoleToName(next.role, wf.created_by);
        pat.prepare("UPDATE workflow_instances SET current_step = ?, assigned_to = ?, updated_at = datetime('now') WHERE instance_id = ?")
          .run(nextStep, assignedTo, args.workflow_id);
        notifyStepAssigned(args.workflow_id, next, next.role, wf.created_by, JSON.parse(wf.context || "{}"));
        return { success: true, workflow: pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(args.workflow_id), assigned_to: assignedTo };
      }

      case "amend_workflow": {
        const wf = pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(args.workflow_id);
        if (!wf) return { success: false, error: "Workflow not found" };
        const skill = pat.prepare("SELECT * FROM skills WHERE skill_id = ?").get(wf.skill_id);
        if (!skill) return { success: false, error: "Parent skill not found" };
        const currentSteps = (wf.steps && JSON.parse(wf.steps).length) ? JSON.parse(wf.steps) : JSON.parse(skill.steps || "[]");
        const newSteps = applyAmendment(currentSteps, args.type, args.position, args.new_step);

        // Apply immediately to the instance — keep the chain moving.
        pat.prepare("UPDATE workflow_instances SET steps = ?, total_steps = ?, updated_at = datetime('now') WHERE instance_id = ?")
          .run(JSON.stringify(newSteps), newSteps.length, wf.instance_id);

        // Record the amendment, proposed pending HIL (retroactive sign-off).
        const amendmentId = crypto.randomUUID();
        pat.prepare(`INSERT INTO workflow_amendments (amendment_id, instance_id, skill_id, type, position, new_step, reason, status, proposed_by, diff)
          VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
          amendmentId, wf.instance_id, wf.skill_id, args.type, args.position, JSON.stringify(args.new_step || null),
          args.reason || null, "proposed", persona.name, JSON.stringify({ before: currentSteps, after: newSteps })
        );

        const due = `(now() + interval '2 days')::date`;
        await pool.query(
          `INSERT INTO core.followups (source_operation_id, source_operation_type, task_type, description, assigned_role, due_date)
           VALUES ($1,$2,$3,$4,$5,${due})`,
          [amendmentId, "workflow_amendment", "review_amendment", `Review workflow amendment: ${args.type} at step ${args.position} — ${args.reason || "no reason given"}`, "Ink"]
        );

        return { success: true, amendment_id: amendmentId, status: "proposed", workflow: { ...wf, steps: newSteps, total_steps: newSteps.length } };
      }

      case "list_amendments": {
        const status = args.status || "proposed";
        const rows = pat.prepare("SELECT * FROM workflow_amendments WHERE status = ? ORDER BY created_at DESC").all(status);
        return { success: true, amendments: rows };
      }

      case "approve_amendment": {
        const am = pat.prepare("SELECT * FROM workflow_amendments WHERE amendment_id = ?").get(args.amendment_id);
        if (!am) return { success: false, error: "Amendment not found" };
        if (args.decision === "approved") {
          const skill = pat.prepare("SELECT * FROM skills WHERE skill_id = ?").get(am.skill_id);
          const wf = pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(am.instance_id);
          const newSteps = (wf && wf.steps && JSON.parse(wf.steps).length) ? JSON.parse(wf.steps) : JSON.parse(skill.steps || "[]");
          const newVersion = (skill.version || 1) + 1;
          recordSkillVersion(am.skill_id, newVersion, newSteps, JSON.parse(skill.steps || "[]"), persona.name);
          pat.prepare("UPDATE skills SET steps = ?, version = ?, status = 'approved', approved_by = ?, updated_at = datetime('now') WHERE skill_id = ?")
            .run(JSON.stringify(newSteps), newVersion, persona.name, am.skill_id);
          pat.prepare("UPDATE workflow_amendments SET status = 'approved', approved_by = ?, approved_at = datetime('now') WHERE amendment_id = ?")
            .run(persona.name, am.amendment_id);
          await pool.query("UPDATE core.followups SET status='done', resolved_at=now(), resolved_by=$1 WHERE source_operation_id=$2 AND status='open'", [persona.name, am.amendment_id]);
          return { success: true, amendment: am.amendment_id, promoted: true, skill_version: newVersion };
        }
        if (args.decision === "rejected") {
          pat.prepare("UPDATE workflow_amendments SET status = 'rejected', approved_by = ?, approved_at = datetime('now') WHERE amendment_id = ?")
            .run(persona.name, am.amendment_id);
          await pool.query("UPDATE core.followups SET status='done', resolved_at=now(), resolved_by=$1 WHERE source_operation_id=$2 AND status='open'", [persona.name, am.amendment_id]);
          return { success: true, amendment: am.amendment_id, promoted: false };
        }
        return { success: false, error: "decision must be 'approved' or 'rejected'" };
      }

      case "hil_approve_all": {
        // Bulk HIL approval: approve every proposed amendment (promote to skill)
        // and hil_approve every pending object + party, in one pass.
        const out = { amendments: 0, objects: 0, parties: 0, skill_versions: [], skipped_incomplete: [] };

        const amendments = pat.prepare("SELECT * FROM workflow_amendments WHERE status = 'proposed'").all();
        for (const am of amendments) {
          const skill = pat.prepare("SELECT * FROM skills WHERE skill_id = ?").get(am.skill_id);
          const wf = pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(am.instance_id);
          const newSteps = (wf && wf.steps && JSON.parse(wf.steps).length) ? JSON.parse(wf.steps) : (skill ? JSON.parse(skill.steps || "[]") : []);
          if (skill) {
            const newVersion = (skill.version || 1) + 1;
            recordSkillVersion(am.skill_id, newVersion, newSteps, JSON.parse(skill.steps || "[]"), persona.name);
            pat.prepare("UPDATE skills SET steps = ?, version = ?, status = 'approved', approved_by = ?, updated_at = datetime('now') WHERE skill_id = ?")
              .run(JSON.stringify(newSteps), newVersion, persona.name, am.skill_id);
            out.skill_versions.push(newVersion);
          }
          pat.prepare("UPDATE workflow_amendments SET status = 'approved', approved_by = ?, approved_at = datetime('now') WHERE amendment_id = ?")
            .run(persona.name, am.amendment_id);
          await pool.query("UPDATE core.followups SET status='done', resolved_at=now(), resolved_by=$1 WHERE source_operation_id=$2 AND status='open'", [persona.name, am.amendment_id]);
          // Record hash-chained approval for this amendment
          recordApproval({
            decisionPointId: "HIL_BULK_APPROVAL_AMENDMENT",
            workflowInstanceId: am.instance_id,
            mode: "auto",
            decision: "approved",
            decidedBy: persona.name,
            authority: "HIL",
            context: { type: "amendment", amendment_id: am.amendment_id, skill_id: am.skill_id },
            rule: { source: "hil_approve_all", action: "approve_amendment" },
          });
          out.amendments++;
        }

        const objects = pat.prepare("SELECT * FROM objects WHERE promotion_status = 'pending'").all();
        for (const obj of objects) {
          const c = objectCompleteness(obj.object_id);
          if (c && c.missing_for_hil.length) {
            out.skipped_incomplete.push({ name: obj.name, missing: c.missing_for_hil });
            continue;
          }
          pat.prepare("UPDATE objects SET promotion_status = 'hil_approved', updated_at = datetime('now') WHERE object_id = ?").run(obj.object_id);
          const wf = pat.prepare("SELECT * FROM workflow_instances WHERE context LIKE ? ORDER BY created_at DESC LIMIT 1").get(`%${obj.object_id}%`);
          if (wf) {
            pat.prepare("UPDATE workflow_instances SET current_step = 3, assigned_to = 'Priya Nair', updated_at = datetime('now') WHERE instance_id = ?").run(wf.instance_id);
            await pool.query("UPDATE core.followups SET status='done', resolved_at=now(), resolved_by=$1 WHERE source_operation_id=$2 AND status='open'", [persona.name, wf.instance_id]);
          }
          await pool.query(
            `INSERT INTO core.followups (source_operation_id, source_operation_type, task_type, description, assigned_role, due_date, tags)
             VALUES ($1,'workflow','assign_accounts',$2,'Priya Nair',NULL,$3)`,
            [wf ? wf.instance_id : crypto.randomUUID(), `Assign accounts + costing for ${obj.name}`, { object_id: obj.object_id }]
          );
          out.objects++;
          // Record hash-chained approval for this object
          recordApproval({
            decisionPointId: "HIL_BULK_APPROVAL_OBJECT",
            workflowInstanceId: wf ? wf.instance_id : null,
            mode: "auto",
            decision: "approved",
            decidedBy: persona.name,
            authority: "HIL",
            context: { type: "object", object_id: obj.object_id, name: obj.name },
            rule: { source: "hil_approve_all", action: "approve_object" },
          });
        }

        const parties = pat.prepare("SELECT * FROM pending_parties WHERE promotion_status = 'pending'").all();
        for (const p of parties) {
          const c = partyCompleteness(p.pending_id);
          if (c && c.missing_for_hil.length) {
            out.skipped_incomplete.push({ name: p.name, missing: c.missing_for_hil });
            continue;
          }
          pat.prepare("UPDATE pending_parties SET promotion_status = 'hil_approved', updated_at = datetime('now') WHERE pending_id = ?").run(p.pending_id);
          const wf = pat.prepare("SELECT * FROM workflow_instances WHERE context LIKE ? ORDER BY created_at DESC LIMIT 1").get(`%${p.pending_id}%`);
          if (wf) {
            pat.prepare("UPDATE workflow_instances SET current_step = 3, assigned_to = 'Priya Nair', updated_at = datetime('now') WHERE instance_id = ?").run(wf.instance_id);
          }
          await pool.query(
            `INSERT INTO core.followups (source_operation_id, source_operation_type, task_type, description, assigned_role, due_date, tags)
             VALUES ($1,'workflow','assign_accounts',$2,'Priya Nair',NULL,$3)`,
            [wf ? wf.instance_id : crypto.randomUUID(), `Assign accounts + terms for ${p.name}`, { pending_id: p.pending_id }]
          );
          out.parties++;
          // Record hash-chained approval for this party
          recordApproval({
            decisionPointId: "HIL_BULK_APPROVAL_PARTY",
            workflowInstanceId: wf ? wf.instance_id : null,
            mode: "auto",
            decision: "approved",
            decidedBy: persona.name,
            authority: "HIL",
            context: { type: "party", pending_id: p.pending_id, name: p.name },
            rule: { source: "hil_approve_all", action: "approve_party" },
          });
        }

        return { success: true, ...out };
      }

      case "decide": {
        const dp = pat.prepare("SELECT * FROM decision_points WHERE decision_point_id = ?").get(args.decision_point_id);
        if (!dp) return { success: false, error: "Decision point not found" };
        const temp = activeTemporaryDelegations(args.decision_point_id);
        const r = resolveDecision(dp, args.context || {}, temp);
        let finalDecision, finalDecidedBy;
        if (r.mode === "must") {
          if (!args.decision || !["approved", "rejected"].includes(args.decision)) {
            return { success: false, error: "MUST approval — provide decision: 'approved' or 'rejected'", resolution: r };
          }
          finalDecision = args.decision;
          finalDecidedBy = r.decider;
        } else {
          finalDecision = "auto_passed";
          finalDecidedBy = r.decider;
        }
        const rec = recordApproval({
          decisionPointId: args.decision_point_id,
          workflowInstanceId: args.workflow_id || null,
          mode: r.mode,
          decision: finalDecision,
          decidedBy: finalDecidedBy,
          delegatedFrom: r.delegatedFrom,
          authority: dp.authority,
          context: args.context || {},
          rule: r.rule,
        });
        return { success: true, ...rec, resolution: r, decided_by: finalDecidedBy };
      }

      case "record_outcome": {
        const rec = recordDecisionOutcome({
          approvalId: args.approval_id,
          workflowInstanceId: args.workflow_id,
          decisionPointId: args.decision_point_id,
          result: args.result,
          reason: args.reason,
          amount: args.amount,
          recordedBy: persona.name,
        });
        return { success: true, ...rec };
      }

      case "delegate": {
        const id = crypto.randomUUID();
        pat.prepare(`INSERT INTO delegations (delegation_id, from_person, to_person, decision_points, valid_from, valid_to, reason, scope)
          VALUES (?,?,?,?,?,?,?,?)`).run(
          id, args.from_person, args.to_person, JSON.stringify(args.decision_points || ["*"]),
          args.valid_from || null, args.valid_to || null, args.reason || null, args.scope ? JSON.stringify(args.scope) : null
        );
        return { success: true, delegation: pat.prepare("SELECT * FROM delegations WHERE delegation_id = ?").get(id) };
      }

      case "list_people": {
        return {
          success: true,
          people: people.people({ pat, includeInactive: args.include_inactive !== false }),
          roles: people.roles({ pat }),
          scopes: people.scopes({ pat }),
        };
      }

      case "declare_person": {
        const result = people.declare({
          pat,
          name: args.name,
          role: args.role,
          email: args.email || null,
          pin: args.pin || null,
          scopes: args.scopes || [],
          actor: persona.name,
          reason: args.reason || null,
        });
        // The PIN is never echoed: the answer says whether one was set, not what it is.
        return { success: true, ...result, recordedBy: persona.name };
      }

      case "set_person_role": {
        const target = people.findPerson(pat, { name: args.person });
        if (!target) return { success: false, error: { code: "PERSON_UNKNOWN", message: `no person named ${args.person}` } };
        return people.setRole({ pat, personId: target.person_id, role: args.role, actor: persona.name, reason: args.reason || null });
      }

      case "grant_person_permission": {
        const target = people.findPerson(pat, { name: args.person });
        if (!target) return { success: false, error: { code: "PERSON_UNKNOWN", message: `no person named ${args.person}` } };
        const current = people.effectiveScopes(pat, target).fromPerson;
        const next = args.granted
          ? [...new Set([...current, String(args.scope).toLowerCase()])]
          : current.filter((scope) => scope !== String(args.scope).toLowerCase());
        const result = people.setScopes({ pat, personId: target.person_id, scopes: next, actor: persona.name, reason: args.reason });
        return { success: true, ...result, granted: Boolean(args.granted), scope: String(args.scope).toLowerCase() };
      }

      case "describe_jurisdiction": {
        const current = jurisdictionSettings.get({ pat });
        if (!current.configured) return { success: true, configured: false, message: current.message, options: current.options };
        const obligations = jurisdictionSettings.obligations({ pat, outcome: args.outcome || undefined });
        return {
          success: true,
          configured: true,
          basis: current.basis,
          label: current.label,
          tags: current.tags,
          nationalInstrumentModelled: current.nationalInstrumentModelled,
          coverage: current.coverage,
          unresolved: current.unresolved.slice(0, 20),
          obligations: obligations.rows.slice(0, 40),
          note:
            current.basis === "EU"
              ? "This basis does not model the member state's national instruments: the rows under `unresolved` are owed and cannot be resolved to a text."
              : undefined,
        };
      }

      case "set_jurisdiction_basis": {
        const result = jurisdictionSettings.set({
          pat,
          basis: args.basis,
          actor: persona.name,
          reason: args.reason,
        });
        return { success: true, ...result };
      }

      case "set_vendor_terms": {
        // Debug_1 N4: the prompt instructs Pat to record delivery terms in `vendor_terms`,
        // and no tool could write that table — the instruction was unfulfillable.
        const existing = pat
          .prepare("SELECT term_id FROM vendor_terms WHERE lower(vendor_name) = lower(?) AND coalesce(item_sku,'') = coalesce(?,'')")
          .get(args.vendor_name, args.item_sku || null);
        const values = [
          args.vendor_name,
          args.item_sku || null,
          String(args.incoterm).toUpperCase(),
          args.freight_cost == null ? null : String(args.freight_cost),
          args.currency || "USD",
          args.source || "learned",
          args.notes || null,
        ];
        if (existing) {
          pat
            .prepare(
              `UPDATE vendor_terms SET incoterm = ?, freight_cost = ?, currency = ?, source = ?, notes = ?, updated_at = datetime('now')
                WHERE term_id = ?`
            )
            .run(values[2], values[3], values[4], values[5], values[6], existing.term_id);
        } else {
          pat
            .prepare(
              `INSERT INTO vendor_terms (vendor_name, item_sku, incoterm, freight_cost, currency, source, notes)
               VALUES (?,?,?,?,?,?,?)`
            )
            .run(...values);
        }
        return {
          success: true,
          vendor_name: args.vendor_name,
          incoterm: String(args.incoterm).toUpperCase(),
          freight_cost: args.freight_cost ?? null,
          note: existing ? "terms updated" : "terms recorded",
          hint: String(args.incoterm).toUpperCase() === "EXW" ? "EXW excludes freight — ask for the freight cost before quoting landed cost" : undefined,
        };
      }

      case "create_party": {
        const id = crypto.randomUUID();
        pat.prepare("INSERT INTO pending_parties (pending_id, name, party_type, tax_id, payment_terms_days, promotion_status, created_by) VALUES (?,?,?,?,?,'pending',?)")
          .run(id, args.name, args.party_type, args.tax_id || null, args.payment_terms_days || 30, args.created_by || persona.name);
        const party = pat.prepare("SELECT * FROM pending_parties WHERE pending_id = ?").get(id);

        // Start workflow + followup for Ink
        const skill = pat.prepare("SELECT * FROM skills WHERE name = 'New Object Approval'").get();
        let wf = null;
        if (skill) {
          const steps = JSON.parse(skill.steps || '[]');
          const wfId = crypto.randomUUID();
          const creator = args.created_by || persona.name;
          const c = partyCompleteness(id);

          if (c && c.missing_for_hil.length) {
            // Not HIL-ready: hold at step 1 (requester), notify creator, no Ink followup.
            pat.prepare("INSERT INTO workflow_instances (instance_id, skill_id, total_steps, steps, context, created_by, assigned_to, current_step) VALUES (?,?,?,?,?,?,?,?)")
              .run(wfId, skill.skill_id, steps.length, JSON.stringify(steps), JSON.stringify({pending_id: id, party_name: args.name, party_type: args.party_type}), creator, resolveRoleToName("requester", creator), 1);
            wf = pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(wfId);
            notifyStepAssigned(wfId, steps[0], "requester", creator,
              { party_name: args.name, party_type: args.party_type, missing_for_hil: c.missing_for_hil },
              `Party "${args.name}" created but missing for HIL: ${c.missing_for_hil.join(", ")}. Please provide the required fields.`);
          } else {
            const adv = initialAdvance(steps, creator);
            pat.prepare("INSERT INTO workflow_instances (instance_id, skill_id, total_steps, steps, context, created_by, assigned_to, current_step) VALUES (?,?,?,?,?,?,?,?)")
              .run(wfId, skill.skill_id, steps.length, JSON.stringify(steps), JSON.stringify({pending_id: id, party_name: args.name, party_type: args.party_type}), creator, adv.assigned_to, adv.current_step);
            wf = pat.prepare("SELECT * FROM workflow_instances WHERE instance_id = ?").get(wfId);
            notifyStepAssigned(wfId, adv.next_step, adv.next_step?.role, creator, { party_name: args.name, party_type: args.party_type });

            const due = `(now() + interval '3 days')::date`;
            await pool.query(
              `INSERT INTO core.followups (source_operation_id, source_operation_type, task_type, description, assigned_role, due_date)
               VALUES ($1,$2,$3,$4,$5,${due}) RETURNING followup_id`,
              [wfId, 'workflow', 'confirm_party', 'HIL review needed: confirm new ' + args.party_type + ' "' + args.name + '"', 'Ink']
            );
          }
        }

        return { success: true, party: party, workflow: wf };
      }

      case "create_order": {
        // Look up vendor by name
        const partyRes = await pool.query(
          "SELECT party_id, name FROM core.parties WHERE LOWER(name) LIKE LOWER($1)",
          ["%" + args.vendor_name + "%"]
        );
        const vendor = partyRes.rows[0] || { party_id: null, name: args.vendor_name };
        const opId = crypto.randomUUID();
        await pool.query(
          `INSERT INTO core.documents (operation_id, operation_type, direction, status, payload)
           VALUES ($1,$2,$3,$4,$5)`,
          [opId, "order", args.direction, "posted", JSON.stringify({
            item: args.item_name,
            quantity: args.quantity,
            unit_price: args.unit_price || 0,
            vendor: vendor.name,
            vendor_id: vendor.party_id,
            created_by: args.created_by || persona.name,
          })]
        );
        // Also send a message to the vendor
        const msgId = crypto.randomUUID();
        pat.prepare("INSERT INTO messages (message_id, from_role, to_role, subject, body) VALUES (?,?,?,?,?)")
          .run(msgId, persona.name, vendor.name, "Purchase Order: " + args.item_name,
            "Dear " + vendor.name + ",\n\nWe are pleased to place a purchase order for:\n\n" +
            "Item: " + args.item_name + "\n" +
            "Quantity: " + args.quantity + "\n" +
            (args.unit_price ? "Unit Price: $" + args.unit_price + "\n" : "") +
            "Total: $" + (args.unit_price ? (args.unit_price * args.quantity).toFixed(2) : "TBD") + "\n\n" +
            "Please confirm receipt of this order.\n\nBest regards,\n" + persona.name
          );
        return { success: true, order_id: opId, message_to: vendor.name };
      }

      case "record_invoice": {
        const { partyId, warning: partyWarning } = await resolvePartyId(args.party_name);
        const op = {
          operation_type: "invoice",
          direction: args.direction,
          party_id: partyId,
          party_name: args.party_name,
          total_amount: args.total_amount,
          source_ref: args.source_ref || null,
          linked_order_id: args.linked_order_id || null,
          linked_movement_ids: args.linked_movement_ids || [],
          tags: { party: args.party_name },
          created_by: persona.name,
          status: "posted",
          next_move: args.direction === "payable"
            ? { expected_operation_type: "payment", trigger: "awaiting_external", note: "Awaiting vendor payment" }
            : { expected_operation_type: "payment", trigger: "awaiting_external", note: "Awaiting customer payment" },
        };
        // Debug_1 H1: a tool proposes; it does not post. The approval is a person, in
        // their own session, releasing exactly this operation (POST /api/pat/proposals/:id/approve).
        const proposal = proposals.propose(op, { actor: persona });
        return {
          success: true,
          status: "proposed",
          proposal_id: proposal.proposal_id,
          summary: proposal.summary,
          invoice: null,
          party_name: args.party_name,
          total: args.total_amount,
          note: "Recorded as a proposal. Nothing was posted: an accountant must approve it.",
          warnings: partyWarning ? [partyWarning] : [],
        };
      }

      case "record_payment": {
        const { partyId, warning: partyWarning } = await resolvePartyId(args.party_name);
        const op = {
          operation_type: "payment",
          direction: args.direction,
          party_id: partyId,
          party_name: args.party_name,
          amount: args.amount,
          method: args.method || null,
          cash_account_code: args.cash_account_code || null,
          linked_invoice_ids: args.linked_invoice_ids || [],
          tags: { party: args.party_name, method: args.method || null },
          created_by: persona.name,
          status: "posted",
          next_move: { trigger: "none", note: "Payment recorded" },
        };
        const proposal = proposals.propose(op, { actor: persona });
        return {
          success: true,
          status: "proposed",
          proposal_id: proposal.proposal_id,
          summary: proposal.summary,
          payment: null,
          party_name: args.party_name,
          amount: args.amount,
          note: "Recorded as a proposal. Nothing was posted: an accountant must approve it.",
          warnings: partyWarning ? [partyWarning] : [],
        };
      }

      case "record_pi": {
        const { partyId, warning: partyWarning } = await resolvePartyId(args.party_name);
        const total = (Number(args.quantity) || 0) * (Number(args.unit_price) || 0);
        const op = {
          operation_type: "proforma_invoice",
          direction: "payable",
          party_id: partyId,
          party_name: args.party_name,
          item: args.item_name,
          quantity: args.quantity,
          unit_price: args.unit_price,
          total_amount: total,
          currency: "USD",
          payment_terms: args.payment_terms || null,
          delivery_terms: args.delivery_terms || null,
          valid_until: args.valid_until || null,
          source_ref: args.source_ref || null,
          tags: { vendor: args.party_name, proforma: true },
          created_by: persona.name,
          status: "posted",
          next_move: { expected_operation_type: "order", trigger: "awaiting_external", note: "Awaiting buyer confirmation to issue PO" },
        };
        const result = await ledgerCore.apply(op);
        return { success: true, pi: result, party_name: args.party_name, item: args.item_name, total };
      }

      case "get_followups": {
        const status = args.status || "open";
        const role = args.assigned_role || persona.name;

        // Postgres followups (core.followups)
        let sql = "SELECT * FROM core.followups WHERE status = $1 AND assigned_role = $2";
        const params = [status, role];
        sql += " ORDER BY due_date ASC NULLS LAST";
        const pg = await pool.query(sql, params);

        // SQLite followups (followups table — persistent task memory)
        const sq = pat.prepare("SELECT * FROM followups WHERE assigned_to = ? AND status = ? ORDER BY due_date ASC, created_at ASC").all(role, status);

        // Merge: SQLite tasks first (they have description), then Postgres
        const merged = [
          ...sq.map((f) => ({ task: f.description || f.task_type, assignee: f.assigned_to, due_date: f.due_date, source_type: f.source_type, task_type: f.task_type })),
          ...pg.rows.map((f) => ({ task: f.description || f.task_type, assignee: f.assigned_role, due_date: f.due_date, source_type: f.source_operation_type, task_type: f.task_type })),
        ];
        return { success: true, followups: merged };
      }

      case "get_messages": {
        const status = args.status || "unread";
        let sql = "SELECT * FROM messages WHERE status = ?";
        const params = [status];
        if (args.to_role) { sql += " AND to_role = ?"; params.push(args.to_role); }
        if (args.from_role) { sql += " AND from_role = ?"; params.push(args.from_role); }
        sql += " ORDER BY created_at DESC";
        const rows = pat.prepare(sql).all(...params);
        return { success: true, messages: rows };
      }

      case "get_ledger": {
        // LEFT JOIN from accounts to entries so zero-balance accounts show up
        let sql = `
          SELECT a.code, a.name, a.account_type, en.currency,
                 COALESCE(SUM(en.debit_amount), 0) AS total_debit,
                 COALESCE(SUM(en.credit_amount), 0) AS total_credit,
                 COALESCE(SUM(en.debit_amount), 0) - COALESCE(SUM(en.credit_amount), 0) AS net_debit_balance
          FROM ledger.accounts a
          LEFT JOIN ledger.entries en ON en.account_id = a.account_id
          LEFT JOIN ledger.events ev ON ev.event_id = en.event_id AND ev.status = 'posted'
        `;
        const params = [];
        if (args.account_codes) {
          const codes = args.account_codes.split(",").map(c => c.trim());
          sql += " WHERE a.code IN (" + codes.map((_, i) => "$" + (i + 1)).join(",") + ")";
          params.push(...codes);
        }
        sql += " GROUP BY a.code, a.name, a.account_type, en.currency ORDER BY a.code, en.currency";
        const r = await pool.query(sql, params);
        return { success: true, ledger: r.rows };
      }

      case "list_pending": {
        const objs = pat.prepare("SELECT object_id, name, object_type, sku, promotion_status FROM objects WHERE promotion_status != 'promoted'").all();
        const parties = pat.prepare("SELECT pending_id, name, party_type, promotion_status FROM pending_parties WHERE promotion_status != 'promoted'").all();
        const pending = [
          ...objs.map((o) => ({ item_id: o.object_id, kind: "object", name: o.name, object_type: o.object_type, sku: o.sku, promotion_status: o.promotion_status })),
          ...parties.map((p) => ({ item_id: p.pending_id, kind: "party", name: p.name, party_type: p.party_type, promotion_status: p.promotion_status })),
        ];
        return { success: true, pending };
      }

      case "search_objects": {
        // Normalize: lowercase, strip punctuation to spaces, collapse whitespace.
        const norm = String(args.query || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
        if (!norm) return { success: true, objects: [], items: [] };
        const tokens = norm.split(" ").filter((w) => w.length >= 3);
        const matches = (name) => {
          if (!name) return false;
          const n = String(name).toLowerCase().trim();
          if (!n) return false;
          if (n.includes(norm)) return true; // full normalized query is a substring of the name
          return tokens.some((t) => n.includes(t) || t.includes(n)); // token ↔ name substring (either direction)
        };

        const objRows = pat.prepare("SELECT object_id, name, object_type, sku, promotion_status FROM objects").all();
        const objects = objRows.filter((o) => matches(o.name));

        let items = [];
        try {
          const itemRows = (await pool.query("SELECT item_id, sku, description, costing_method FROM core.items")).rows;
          items = itemRows.filter((i) => matches(i.description));
        } catch (_) {}

        return { success: true, objects, items };
      }

      case "search_parties": {
        const q = String(args.query || "").trim().toLowerCase();
        let r;
        if (!q) {
          r = await pool.query("SELECT party_id, name, party_type, tax_id, default_currency FROM core.parties ORDER BY name LIMIT 50");
        } else {
          r = await pool.query(
            "SELECT party_id, name, party_type, tax_id, default_currency FROM core.parties WHERE LOWER(name) LIKE $1 ORDER BY name LIMIT 20",
            ["%" + q + "%"]
          );
        }
        return { success: true, parties: r.rows };
      }

      case "lookup_bom": {
        const q = String(args.item || "").trim();
        if (!q) return { success: false, error: "item (SKU or item_id) is required" };
        const itemRes = await pool.query(
          "SELECT item_id, sku, description, item_type FROM core.items WHERE sku = $1 OR item_id::text = $1 LIMIT 1",
          [q]
        );
        const item = itemRes.rows[0];
        if (!item) return { success: false, error: "Item not found by SKU or item_id" };

        const comps = await pool.query(`
          WITH RECURSIVE bom(output_item_id, component_item_id, quantity_per, uom, depth, cumulative_qty) AS (
            SELECT b.output_item_id, bl.component_item_id, bl.quantity_per, bl.uom, 1, bl.quantity_per::numeric
            FROM core.boms b
            JOIN core.bom_lines bl ON bl.bom_id = b.bom_id
            WHERE b.output_item_id = $1 AND b.status = 'active'
            UNION ALL
            SELECT b.output_item_id, bl.component_item_id, bl.quantity_per, bl.uom, bom.depth + 1, bom.cumulative_qty * bl.quantity_per
            FROM core.boms b
            JOIN core.bom_lines bl ON bl.bom_id = b.bom_id
            JOIN bom ON b.output_item_id = bom.component_item_id
            WHERE b.status = 'active' AND bom.depth < 32
          )
          SELECT i.sku, i.description, i.item_type, SUM(bom.cumulative_qty) AS total_qty, p.name AS supplier_name
          FROM bom
          JOIN core.items i ON i.item_id = bom.component_item_id
          LEFT JOIN core.parties p ON p.party_id = i.default_supplier_id
          WHERE i.item_type = 'raw'
          GROUP BY i.sku, i.description, i.item_type, p.name
          ORDER BY i.sku
        `, [item.item_id]);

        return {
          success: true,
          item: { sku: item.sku, description: item.description },
          components: comps.rows.map((r) => ({ sku: r.sku, description: r.description, item_type: r.item_type, total_qty: Number(r.total_qty), supplier_name: r.supplier_name || null })),
        };
      }

      case "lookup_skill": {
        const name = String(args.name || "").trim();
        const skill = pat.prepare("SELECT * FROM skills WHERE lower(name) = lower(?)").get(name);
        if (!skill) return { success: false, error: "Skill not found: " + name };
        const dpts = pat.prepare("SELECT * FROM decision_points WHERE skill_id = ? AND status = 'approved'").all(skill.skill_id);
        return {
          success: true,
          skill: {
            name: skill.name,
            version: skill.version,
            status: skill.status,
            description: skill.description,
            steps: JSON.parse(skill.steps || "[]"),
            decision_points: dpts,
          },
        };
      }

      case "confirm_object": {
        // Debug_1 H3: the HIL role could pass `accounting_approved` and promote in one
        // step, and nothing checked that a HIL approval came first. Each transition now
        // requires the role that owns it AND the state it is allowed to start from.
        {
          const target = String(args.status || "");
          const role = String(persona.role || "").toLowerCase();
          const pendingObj = pat.prepare("SELECT promotion_status status FROM objects WHERE object_id = ?").get(args.item_id);
          const pendingParty = pat.prepare("SELECT promotion_status status FROM pending_parties WHERE pending_id = ?").get(args.item_id);
          const current = (pendingObj || pendingParty)?.status || "missing";
          const required =
            target === "accounting_approved" ? { role: "accounting", from: ["hil_approved"] } :
            target === "hil_approved" ? { role: "hil", from: ["pending", "hil_pending"] } :
            target === "rejected" ? { role, from: null } : null;
          if (!required) return { success: false, code: "BAD_STATUS", error: `unknown status ${target}` };
          if (role !== required.role) {
            return { success: false, code: "WRONG_ROLE", error: `${target} requires the "${required.role}" role; ${persona.name} is "${role || "none"}"` };
          }
          if (required.from && !required.from.includes(current)) {
            return {
              success: false,
              code: "WRONG_STAGE",
              error: `${target} is only possible from ${required.from.join(" or ")}; ${args.item_id} is ${current}`,
            };
          }
        }
        const { item_id, status } = args;
        const obj = pat.prepare("SELECT * FROM objects WHERE object_id = ?").get(item_id);
        const party = !obj ? pat.prepare("SELECT * FROM pending_parties WHERE pending_id = ?").get(item_id) : null;
        if (!obj && !party) return { success: false, error: "Pending item not found" };

        // Find the approval workflow whose context references this item
        const wf = pat.prepare("SELECT * FROM workflow_instances WHERE context LIKE ? ORDER BY created_at DESC LIMIT 1").get(`%${item_id}%`);

        if (status === "rejected") {
          if (obj) {
            pat.prepare("UPDATE objects SET promotion_status = 'rejected', updated_at = datetime('now') WHERE object_id = ?").run(item_id);
            return { success: true, item_name: obj.name, new_status: "rejected", promoted: false };
          }
          pat.prepare("UPDATE pending_parties SET promotion_status = 'rejected', updated_at = datetime('now') WHERE pending_id = ?").run(item_id);
          return { success: true, item_name: party.name, new_status: "rejected", promoted: false };
        }

        if (status === "hil_approved") {
          if (obj) {
            const c = objectCompleteness(item_id);
            if (c && c.missing_for_hil.length) {
              return { success: false, error: "Blocked for HIL — missing: " + c.missing_for_hil.join(", ") };
            }
            pat.prepare("UPDATE objects SET promotion_status = 'hil_approved', updated_at = datetime('now') WHERE object_id = ?").run(item_id);
            if (wf) {
              pat.prepare("UPDATE workflow_instances SET current_step = 3, assigned_to = 'Priya Nair', updated_at = datetime('now') WHERE instance_id = ?").run(wf.instance_id);
            }
            await pool.query(
              `INSERT INTO core.followups (source_operation_id, source_operation_type, task_type, description, assigned_role, due_date, tags)
               VALUES ($1,$2,$3,$4,$5,$6,$7)`,
              [wf ? wf.instance_id : crypto.randomUUID(), "workflow", "assign_accounts", `Assign accounts + costing for ${obj.name}`, "Priya Nair", null, { object_id: item_id }]
            );
            return { success: true, item_name: obj.name, new_status: "hil_approved", promoted: false, workflow_id: wf?.instance_id || null };
          }
          const c = partyCompleteness(item_id);
          if (c && c.missing_for_hil.length) {
            return { success: false, error: "Blocked for HIL — missing: " + c.missing_for_hil.join(", ") };
          }
          pat.prepare("UPDATE pending_parties SET promotion_status = 'hil_approved', updated_at = datetime('now') WHERE pending_id = ?").run(item_id);
          if (wf) {
            pat.prepare("UPDATE workflow_instances SET current_step = 3, assigned_to = 'Priya Nair', updated_at = datetime('now') WHERE instance_id = ?").run(wf.instance_id);
          }
          await pool.query(
            `INSERT INTO core.followups (source_operation_id, source_operation_type, task_type, description, assigned_role, due_date, tags)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [wf ? wf.instance_id : crypto.randomUUID(), "workflow", "assign_accounts", `Assign accounts + terms for ${party.name}`, "Priya Nair", null, { pending_id: item_id }]
          );
          return { success: true, item_name: party.name, new_status: "hil_approved", promoted: false, workflow_id: wf?.instance_id || null };
        }

        if (status === "accounting_approved") {
          if (obj) {
            const c = objectCompleteness(item_id);
            if (c && c.missing_for_promote.length) {
              return { success: false, error: "Blocked for promotion — missing: " + c.missing_for_promote.join(", ") };
            }
            const itemRes = await pool.query(
              `INSERT INTO core.items (sku, description, uom, costing_method) VALUES ($1,$2,$3,$4) RETURNING item_id`,
              [obj.sku || ('OBJ-' + obj.name.slice(0,4).toUpperCase()), obj.name, obj.uom || 'EA', 'weighted_average']
            );
            pat.prepare("UPDATE objects SET promotion_status = 'promoted', postgres_id = ?, updated_at = datetime('now') WHERE object_id = ?").run(itemRes.rows[0].item_id, item_id);
            if (wf) {
              pat.prepare("UPDATE workflow_instances SET current_step = 4, status = 'completed', assigned_to = 'system', updated_at = datetime('now') WHERE instance_id = ?").run(wf.instance_id);
            }
            return { success: true, item_name: obj.name, new_status: "promoted", promoted: true, postgres_id: itemRes.rows[0].item_id, workflow_id: wf?.instance_id || null };
          }
          const c = partyCompleteness(item_id);
          if (c && c.missing_for_promote.length) {
            return { success: false, error: "Blocked for promotion — missing: " + c.missing_for_promote.join(", ") };
          }
          const r = await pool.query(
            `INSERT INTO core.parties (party_type, name, tax_id, payment_terms_days) VALUES ($1,$2,$3,$4) RETURNING party_id`,
            [party.party_type, party.name, party.tax_id, party.payment_terms_days || 30]
          );
          pat.prepare("UPDATE pending_parties SET promotion_status = 'promoted', postgres_id = ?, updated_at = datetime('now') WHERE pending_id = ?").run(r.rows[0].party_id, item_id);
          if (wf) {
            pat.prepare("UPDATE workflow_instances SET current_step = 4, status = 'completed', assigned_to = 'system', updated_at = datetime('now') WHERE instance_id = ?").run(wf.instance_id);
          }
          return { success: true, item_name: party.name, new_status: "promoted", promoted: true, postgres_id: r.rows[0].party_id, workflow_id: wf?.instance_id || null };
        }

        return { success: false, error: "Unknown status: " + status };
      }

      default:
        return { success: false, error: `Unknown tool: ${name}` };
    }
  } catch (err) {
    console.error("Tool error:", name, err.message);
    return { success: false, error: err.message, hint: "Check the target object exists, or create it first" };
  }
}

/** Append one loop step (plan / act / observe / final) to the immutable pat_traces log. */
function traceStep({ conversationId, persona, iteration, phase, content, toolName, toolArgs, toolResult, mode, scope, blocked }) {
  const traceId = crypto.randomUUID();
  const payloadHash = crypto.createHash("sha256")
    .update(JSON.stringify({ phase, content, toolName, toolArgs, toolResult, persona: persona?.name }))
    .digest("hex");
  const prev = pat.prepare("SELECT hash FROM pat_traces ORDER BY created_at DESC, rowid DESC LIMIT 1").get();
  const prevHash = prev?.hash || "GENESIS";
  const hash = crypto.createHash("sha256").update(prevHash + payloadHash + traceId).digest("hex");
  pat.prepare(`
    INSERT INTO pat_traces (trace_id, conversation_id, persona, iteration, phase, content, tool_name, tool_args, tool_result, mode, scope, prev_hash, hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(traceId, conversationId || null, persona?.name || null, iteration ?? null, phase, content || null, toolName || null, toolArgs ? JSON.stringify(toolArgs) : null, toolResult ? JSON.stringify(toolResult) : null, mode || null, scope || null, prevHash, hash);
  return hash;
}

// ============================================================================
// MCP (Model Context Protocol) endpoint — intent-filtered tools + skill resources
// ============================================================================

app.post("/api/mcp", async (req, res) => {
  const { method, params } = req.body;
  try {
    switch (method) {
      case "list_tools": {
        // Return only tools matching the detected intent
        const intent = params?.intent || "general";
        const tools = getMcpToolSchemas(intent);
        return res.json({ result: { tools } });
      }
      case "call_tool": {
        // Proxy to the kernel execute gate
        const toolName = params?.name;
        const args = params?.arguments || {};
        const tool = getTool(toolName);
        if (!tool) return res.json({ error: { code: "UNKNOWN_TOOL", message: `Unknown tool: ${toolName}` } });
        // Identity is the session. The previous `req.body.persona || {name:"system"}`
        // was Debug_1 K3: any anonymous caller could name a person (or a title) and
        // inherit that role.
        const caller = { name: req.actor.name, title: req.actor.role || "Staff", dept: req.actor.role || "Unassigned" };
        const result = await execute({ name: toolName, args }, caller, executeTool, (t) =>
          traceStep({ ...t, conversationId: null, persona: caller, iteration: null, phase: t.blocked ? "blocked" : "act" })
        );
        return res.json({ result });
      }
      case "list_resources": {
        const uri = params?.uri || "";

        // Task routing resource — maps task type to the responsible person
        if (uri.startsWith("task://")) {
          const taskType = uri.replace(/^task:\/\//i, "").trim().toLowerCase();
          const TASK_ROUTES = {
            "vendor.hil":     { assignee: "Ink", role: "HIL", note: "Verify vendor exists, legitimate" },
            "vendor.tax_id":  { assignee: "Priya Nair", role: "Accounting", note: "Validate tax ID, payment terms, bank details" },
            "object.hil":     { assignee: "Ink", role: "HIL", note: "Verify object specs, name, type" },
            "object.specs":   { assignee: "Priya Nair", role: "Accounting", note: "Assign accounts, costing method, SKU" },
            "purchase.source":    { assignee: "Pip", role: "Procurement", note: "Source vendors, get quotes" },
            "purchase.commit":    { assignee: "Alex Morgan", role: "CEO", note: "Review cash plan, approve PO" },
            "purchase.accounting": { assignee: "Priya Nair", role: "Accounting", note: "Confirm terms, match invoice, process payment" },
            "warehouse.receive":   { assignee: "Sam Okafor", role: "Warehouse", note: "Receive goods, record batch" },
            "production.review":   { assignee: "Lee Park", role: "Production", note: "Review technical specs" },
          };
          const route = TASK_ROUTES[taskType];
          if (!route) return res.json({ result: { resources: [{ uri, mimeType: "text/plain", description: `Unknown task type: ${taskType}`, text: "No route configured for this task type." }] } });
          return res.json({
            result: {
              resources: [{
                uri,
                mimeType: "application/json",
                description: `Route: ${taskType} → ${route.assignee} (${route.role})`,
                text: JSON.stringify(route, null, 2),
              }],
            },
          });
        }

        // Followups resource — returns open tasks for a person from the SQLite followups table
        if (uri.startsWith("followups://")) {
          const personName = uri.replace(/^followups:\/\//i, "").trim();
          const openTasks = pat.prepare("SELECT * FROM followups WHERE assigned_to = ? AND status = 'open' ORDER BY due_date ASC, created_at ASC").all(personName);
          return res.json({
            result: {
              resources: [{
                uri,
                mimeType: "application/json",
                description: `${openTasks.length} open tasks for ${personName}`,
                text: JSON.stringify({ person: personName, open_tasks: openTasks }, null, 2),
              }],
            },
          });
        }

        // Trace resource — query recent ReAct loop traces (replaces heavy file logging)
        if (uri.startsWith("trace://")) {
          const query = uri.replace(/^trace:\/\//i, "").trim();
          let traces;
          if (query && query.length > 10) {
            // Treat as conversation_id
            traces = pat.prepare("SELECT * FROM pat_traces WHERE conversation_id = ? ORDER BY created_at ASC LIMIT 50").all(query);
          } else {
            // Recent traces (last 20)
            const limit = Math.min(parseInt(query, 10) || 20, 100);
            traces = pat.prepare("SELECT * FROM pat_traces ORDER BY created_at DESC LIMIT ?").all(limit);
          }
          return res.json({
            result: {
              resources: [{
                uri,
                mimeType: "application/json",
                description: `${traces.length} trace entries`,
                text: JSON.stringify(traces, null, 2),
              }],
            },
          });
        }

        // DSL (Domain Specific Language) resource — discover all capabilities
        if (uri === "dsl://skills") {
          const skills = pat.prepare("SELECT skill_id, name, version, status, description FROM skills ORDER BY name").all();
          const steps = skills.map((s) => {
            let stepsJson = [];
            try { stepsJson = JSON.parse(pat.prepare("SELECT steps FROM skills WHERE skill_id = ?").get(s.skill_id)?.steps || "[]"); } catch (_) {}
            return { ...s, steps: stepsJson.map((st) => ({ step: st.step, role: st.role, action: st.action })) };
          });
          return res.json({ result: { resources: [{ uri, mimeType: "application/json", description: `${skills.length} skills available`, text: JSON.stringify(steps, null, 2) }] } });
        }
        if (uri === "dsl://decision_points") {
          const dps = pat.prepare("SELECT * FROM decision_points ORDER BY name").all();
          return res.json({ result: { resources: [{ uri, mimeType: "application/json", description: `${dps.length} decision points`, text: JSON.stringify(dps, null, 2) }] } });
        }
        if (uri === "dsl://active_workflows") {
          const wfs = pat.prepare("SELECT instance_id, status, current_step, total_steps, assigned_to, context, created_at FROM workflow_instances WHERE status = 'active' ORDER BY created_at DESC").all();
          return res.json({ result: { resources: [{ uri, mimeType: "application/json", description: `${wfs.length} active workflows`, text: JSON.stringify(wfs, null, 2) }] } });
        }

        // Skill data resource
        const skillName = uri.replace(/^skill:\/\//i, "").trim();
        if (!skillName) return res.json({ result: { resources: [] } });
        const skill = pat.prepare("SELECT * FROM skills WHERE lower(name) = lower(?)").get(skillName);
        if (!skill) return res.json({ error: { code: "NOT_FOUND", message: `Skill not found: ${skillName}` } });
        const steps = JSON.parse(skill.steps || "[]");
        const decisionPoints = JSON.parse(skill.decision_points || "[]");
        return res.json({
          result: {
            resources: [{
              uri,
              mimeType: "application/json",
              description: `${skill.name} v${skill.version} [${skill.status}]`,
              text: JSON.stringify({ name: skill.name, version: skill.version, status: skill.status, steps, decision_points: decisionPoints }, null, 2),
            }],
          },
        });
      }
      default:
        return res.status(400).json({ error: { code: "UNKNOWN_METHOD", message: `Unknown MCP method: ${method}` } });
    }
  } catch (err) {
    res.status(500).json({ error: { code: "INTERNAL_ERROR", message: err.message } });
  }
});

// ============================================================================
// RESET — clear all conversations, messages, workflows, and restart panes
// ============================================================================
/**
 * Role gate for a route that is not a tool call. Same rule as the kernel: the role
 * comes from the session, never from the request.
 */
/**
 * Route-level scope guard. Uses the kernel's authority (role from the session, plus
 * KERNEL_SCOPE_GRANTS) so a route and a tool cannot disagree about who may act.
 */
function requireScope(...scopes) {
  return (req, res, next) => {
    const actor = { name: req.actor?.name, role: req.actor?.role || null, identified: Boolean(req.actor?.name) };
    const decision = authority.check({ name: "route", mode: "write", scope: scopes }, actor);
    if (decision.allowed) return next();
    return res.status(403).json({ error: decision.message, code: decision.code, actor: actor.name || null, role: actor.role });
  };
}

function requireRole(...roles) {
  return (req, res, next) => {
    const role = req.actor && req.actor.role;
    if (role && roles.includes(role)) return next();
    return res.status(403).json({
      error: `this action requires role ${roles.join(" or ")}`,
      code: "FORBIDDEN_ROLE",
      actor: req.actor ? req.actor.name : null,
      role: role || null,
    });
  };
}

// Demo reset. Debug_1 K1: this was open to anyone who could reach the port, and it
// deletes workflow state. It now requires HIL or CEO, the deletion order is fixed
// (children before parents — the previous order raised a FK error), and every use is
// recorded as an auth event.
app.post("/api/reset", requireRole("hil", "ceo"), async (req, res) => {
  try {
    // 1. Clear all conversation/workflow/pending state, children first.
    const deleted = {};
    // Deferred foreign keys: the wipe removes parents and children together, so the
    // order does not matter and the constraints are checked once, at commit.
    pat.pragma("defer_foreign_keys = ON");
    const wipe = (sql, table) => {
      deleted[table] = pat.prepare(sql).run().changes;
    };
    wipe("DELETE FROM document_actions", "document_actions");
    wipe("DELETE FROM messages", "messages");
    wipe("DELETE FROM workflow_amendments", "workflow_amendments");
    wipe("DELETE FROM workflow_instances", "workflow_instances");
    wipe("DELETE FROM conversations", "conversations");
    wipe("DELETE FROM pending_parties", "pending_parties");
    wipe("DELETE FROM vendor_supplies", "vendor_supplies"); // child of objects
    wipe("DELETE FROM object_specs", "object_specs");
    wipe("DELETE FROM object_relations", "object_relations");
    wipe("DELETE FROM objects", "objects");
    sessionAuth.logAuthEvent({
      personName: req.actor.name,
      event: "demo_reset",
      reason: JSON.stringify(deleted),
      sourceIp: authGate.clientIp(req),
    });

    // 2. Restart panes via herdr (non-blocking — fire and forget)
    const { exec } = require("child_process");
    const fs = require("fs");
    const script = path.join(__dirname, "scripts", "restart-panes.sh");
    if (fs.existsSync(script)) {
      exec("bash " + script + " > /dev/null 2>&1 &");
    }

    res.json({ success: true, message: "Conversations, messages, workflows cleared. Panes restarting." });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Build/update a progressive conversation summary from tool results + router context.
 * Keeps last ~6 lines — captures key facts that would otherwise drop out of the 10-message window.
 */
function buildConversationSummary(envelope, userMessage, toolResults, persona, existingSummary) {
  const facts = [];

  // Add the user's main request
  const shortMsg = userMessage.replace(/\n/g, " ").slice(0, 100);
  if (!existingSummary || !existingSummary.includes(shortMsg.slice(0, 40))) {
    facts.push(persona.name + ": " + shortMsg);
  }

  // Extract from tool results
  for (const t of toolResults || []) {
    const r = t.result;
    if (!r || !r.success) continue;
    const sku = r.item?.sku || r.sku || "";
    switch (t.tool) {
      case "create_item":
        facts.push(`created ${r.item?.sku} (${r.item?.description}) as ${r.item?.item_type}`);
        break;
      case "create_bom":
        facts.push(`bom for ${t.args?.output_sku} ready`);
        break;
      case "add_bom_line":
        facts.push(`bom line: ${t.args?.component_sku} ×${t.args?.quantity_per} into ${t.args?.bom_id?.slice(0, 8)}`);
        break;
      case "start_workflow":
        facts.push(`workflow ${r.workflow?.instance_id?.slice(0, 8)} started: ${t.args?.skill_name} step ${r.workflow?.current_step || 1}/${r.workflow?.total_steps || "?"} → ${r.workflow?.assigned_to}`);
        break;
      case "advance_workflow":
        facts.push(`workflow advanced to step ${r.instance?.current_step}/${r.instance?.total_steps} → ${r.instance?.assigned_to}`);
        break;
      case "set_item_supplier":
        facts.push(`supplier set: ${t.args?.sku} → ${t.args?.supplier_name}`);
        break;
      case "check_stock":
        for (const s of r.stock || []) {
          if (s.on_hand > 0) facts.push(`stock: ${s.sku} = ${s.on_hand} on hand`);
          else facts.push(`stock: ${s.sku} = 0 (need to buy)`);
        }
        break;
      case "send_message":
        facts.push(`sent → ${t.args?.to || t.args?.vendor_name || "?"}: ${(t.args?.subject || "").slice(0, 60)}`);
        break;
      case "decide":
        facts.push(`decision: ${t.args?.decision_point} = ${t.args?.decision}`);
        break;
      case "create_party":
        facts.push(`new ${t.args?.party_type}: ${t.args?.name} (pending HIL)`);
        break;
      case "get_followups":
        for (const f of r.followups || r.tasks || []) {
          facts.push(`task: ${f.task || f.task_type || "?"} (${f.assigned_to || f.assignee || "?"}, due ${f.due_date || "?"})`);
        }
        break;
      case "list_pending":
        for (const p of r.pending || r.objects || r.parties || []) {
          facts.push(`pending: ${p.name || p.sku || "?"} type=${p.type || p.item_type || "?"} status=${p.promotion_status || "?"}`);
        }
        for (const a of r.amendments || []) {
          facts.push(`amendment: ${(a.description || a.action || "").slice(0, 60)} (${a.status || "pending"})`);
        }
        break;
      case "hil_approve_all":
        facts.push(`HIL approved all: ${r.approved_count || "?"} items`);
        break;
      case "confirm_object":
        facts.push(`confirmed object: ${t.args?.object_id?.slice(0, 8) || t.args?.party_id?.slice(0, 8) || t.args?.name || "?"} → ${t.args?.decision || t.args?.status || "approved"}`);
        break;
    }
  }

  // Keep most recent + merge with existing (last 6 lines max)
  const allLines = [...facts, existingSummary].join("\n").split("\n").filter(Boolean);
  return allLines.slice(-6).join("\n");
}

app.post("/api/pat/chat", async (req, res) => {
  const { message, conversation_id } = req.body;
  // The model is server configuration, not a caller choice: a client-supplied model
  // let anyone spend the operator's API budget on arbitrary models (Debug_1 K1).
  const model = process.env.PAT_MODEL || null;
  if (req.body.model && process.env.PAT_MODEL && req.body.model !== process.env.PAT_MODEL) {
    console.warn(`[chat] ignoring caller-supplied model ${req.body.model} (PAT_MODEL is set)`);
  }
  // Identity is the session (Debug_1 K3). The body's `persona` is ignored — the auth
  // gate has already rejected a body that claims a different person.
  const persona = { name: req.actor.name, title: req.actor.role || "Staff", dept: req.actor.role || "Unassigned" };
  if (!persona || !message) return res.status(400).json({ error: "persona and message required" });

  try {
    // Load conversation history
    let conversationHistory = [];
    let conv;
    if (conversation_id) {
      conv = pat.prepare("SELECT * FROM conversations WHERE conversation_id = ?").get(conversation_id);
      if (conv) conversationHistory = JSON.parse(conv.messages || "[]");
    } else {
      // Create a new conversation
      conv = { conversation_id: crypto.randomUUID(), persona_role: persona.name, persona_name: persona.name, messages: "[]" };
      pat.prepare("INSERT INTO conversations (conversation_id, persona_role, persona_name) VALUES (?,?,?)")
        .run(conv.conversation_id, persona.name, persona.name);
    }

    // --- Intake pipeline: Router → Retriever → context packet ---
    const contextBlocks = [];

    // Org chart stays — the LLM needs it to map roles → people.
    try {
      const orgRows = await pool.query("SELECT name, title, department FROM core.org_nodes ORDER BY name");
      if (orgRows.rows.length) {
        contextBlocks.push("ORG CHART:");
        orgRows.rows.forEach((r) => contextBlocks.push("  - " + r.name + ", " + r.title + " (" + r.department + ")"));
      }
    } catch (e) {}

    const envelope = await route(message, { pat, pool });
    const packet = await buildContext(envelope, persona, { pat, pool });

    // Deterministic BOM parsing: if the user pasted an indented/raw BOM, convert
    // it to explicit parent→child→qty rows so the LLM never mis-nests components.
    const bomRows = parseBom(message);
    if (bomRows) {
      contextBlocks.push("BOM (parsed, authoritative): " + formatBom(bomRows));
    }

    // Pat's identity + authority, on EVERY prompt.
    contextBlocks.push("ROLE: You are acting as " + packet.persona.name + ", " + packet.persona.title + " (dept " + packet.persona.dept + ")" + (packet.persona.role ? " — system role: " + packet.persona.role : "") + ".");

    // Skill INDEX only (names + one-liners) — full steps load on match or via lookup_skill.
    if (packet.skill_index.length) {
      contextBlocks.push("SKILLS (available): " + packet.skill_index.map((s) => s.name + " — " + (s.description || "")).join("; "));
    }

    // The ONE matched skill, with its full steps + decision points (if the router matched one).
    if (packet.skill) {
      const stepList = packet.skill.steps.map((s) => s.step + ". " + s.role + ": " + s.action).join(" | ");
      contextBlocks.push("MATCHED SKILL: " + packet.skill.name + " v" + packet.skill.version + " [" + packet.skill.status + "] steps: " + stepList);
      if (packet.skill.decision_points.length) {
        contextBlocks.push("DECISION POINTS: " + packet.skill.decision_points.map((d) => d.name + " (authority " + d.authority + ")").join("; "));
      }
    }

    contextBlocks.push("ROUTER: intent=" + envelope.intent + ", entities=" + JSON.stringify({
      objects: envelope.entities.objects.map((o) => o.name),
      parties: envelope.entities.parties.map((p) => p.name),
      persons: envelope.entities.persons.map((p) => p.name),
      skills: envelope.entities.skills.map((s) => s.name),
    }) + (envelope.quantities.length ? ", quantities=" + envelope.quantities.join(",") : "") + ", confidence=" + envelope.confidence);

    for (const e of packet.entities) {
      const c = e.completeness;
      if (!c) continue;
      const parts = [];
      if (c.missing_core.length) parts.push("missing_core=" + JSON.stringify(c.missing_core));
      if (c.missing_for_hil.length) parts.push("missing_for_hil=" + JSON.stringify(c.missing_for_hil));
      if (c.missing_for_promote.length) parts.push("missing_for_promote=" + JSON.stringify(c.missing_for_promote));
      contextBlocks.push("ENTITY " + e.type.toUpperCase() + ": " + e.name + " [" + e.promotion_status + "] — " + (parts.join(", ") || "complete") + (c.blocked ? " [BLOCKED — collect before next step]" : "") + (c.next_required ? " next_required=" + c.next_required : ""));
    }

    // Document evidence: the harness's corpus, cited by page. This goes in BEFORE
    // precedents because it is the strongest evidence a turn can carry — an actual
    // document page, not a recollection.
    if (packet.documents && packet.documents.length) {
      contextBlocks.push(
        "DOCUMENT EVIDENCE (page-cited, from ingested documents — quote the page when you use it):"
      );
      for (const d of packet.documents) {
        contextBlocks.push(
          `  [${d.document_id.slice(0, 8)}] ${d.document_type} p${d.page ?? "?"}` +
            `${d.kind === "table" ? " (table)" : ""}: ${String(d.snippet || "").replace(/\s+/g, " ").slice(0, 220)}`
        );
      }
    }

    if (packet.precedents.length) {
      contextBlocks.push("RECENT DECISIONS (precedents): " + packet.precedents.map((p) => (p.decision_point_id || "?") + "→" + p.decision + " by " + p.decided_by).join("; "));
    }

    if (packet.decision_outcomes.length) {
      contextBlocks.push("DECISION OUTCOMES (feedback): " + packet.decision_outcomes.map((o) => "result=" + o.result + (o.reason ? " reason=" + o.reason : "") + (o.amount != null ? " amount=" + o.amount : "") + (o.decision_point_id ? " dp=" + o.decision_point_id : "")).join("; "));
    }

    if (packet.open_tasks.length) {
      contextBlocks.push("OPEN TASKS: " + packet.open_tasks.map((t) => t.task_type + (t.due_date ? " (due " + t.due_date + ")" : "")).join(", "));
    }

    if (packet.messages.length) {
      contextBlocks.push("YOUR RECENT MESSAGES: " + packet.messages.map((m) => (m.from_role || "?") + ": " + (m.subject || (m.body || "").slice(0, 60))).join(" | "));
    }

    if (packet.active_workflow) {
      const wfCtx = packet.active_workflow.context ? JSON.parse(packet.active_workflow.context) : {};
      let wfDetail = "ACTIVE WORKFLOW: [" + packet.active_workflow.instance_id.slice(0, 8) + "] step " + packet.active_workflow.current_step + "/" + packet.active_workflow.total_steps + " assigned_to " + packet.active_workflow.assigned_to;
      if (wfCtx.item) wfDetail += " | item=" + wfCtx.item + (wfCtx.quantity ? " ×" + wfCtx.quantity : "");
      if (wfCtx.components && wfCtx.components.length) {
        wfDetail += " | components: " + wfCtx.components.map((c) => c.sku + " ×" + c.qty + (c.supplier ? " →" + c.supplier : "")).join(", ");
      }
      contextBlocks.push(wfDetail);
    }

    // Inject progressive conversation summary (never drops key facts)
    if (conv && conv.summary) {
      contextBlocks.push("--- PREVIOUS CONTEXT ---\n" + conv.summary);
    }

    // ReAct loop: plan -> act -> observe -> ... -> done (bounded).
    const systemPrompt = buildSystemPrompt(persona, contextBlocks);

    const messages = [
      { role: "system", content: systemPrompt },
      ...conversationHistory.slice(-10).map((m) => ({ role: m.role === persona.name ? "user" : "assistant", content: m.content })),
      { role: "user", content: message },
    ];

    const MAX_ITER = 25;
    let finalContent = null;
    const allToolResults = [];

    for (let iter = 0; iter < MAX_ITER; iter++) {
      const result = await chat(messages, { model, tools: getToolsByIntent(envelope?.intent || "general") });

      if (result.content) {
        traceStep({ conversationId: conv.conversation_id, persona, iteration: iter, phase: "plan", content: result.content });
      }

      if (!result.toolCalls || result.toolCalls.length === 0) {
        finalContent = result.content || "I'm not sure how to help with that.";
        traceStep({ conversationId: conv.conversation_id, persona, iteration: iter, phase: "final", content: finalContent });
        break;
      }

      // Assistant message carrying the tool calls (required for the next turn).
      messages.push({
        role: "assistant",
        content: result.content || "",
        tool_calls: result.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.args || {}) },
        })),
      });

      for (const tool of result.toolCalls) {
        const toolResult = await execute(tool, persona, executeTool, (t) =>
          traceStep({ ...t, conversationId: conv.conversation_id, persona, iteration: iter, phase: t.blocked ? "blocked" : "act" })
        );
        allToolResults.push({ tool: tool.name, args: tool.args, result: toolResult });
        messages.push({ role: "tool", tool_call_id: tool.id, content: JSON.stringify(toolResult) });
      }
    }

    if (finalContent == null) {
      finalContent = "I stopped after " + MAX_ITER + " rounds — " + allToolResults.length + " action(s) taken.";
    }

    // Persist the conversation
    const msgs = JSON.parse(conv.messages || "[]");
    msgs.push({ role: persona.name, content: message, timestamp: new Date().toISOString() });
    msgs.push({ role: "pat", content: finalContent, timestamp: new Date().toISOString(), tools: allToolResults.length ? allToolResults : undefined });

    // Build and save conversation summary (progressive memory — never drops key facts)
    const newSummary = buildConversationSummary(envelope, message, allToolResults, persona, conv.summary || "");
    pat.prepare("UPDATE conversations SET messages = ?, summary = ?, updated_at = datetime('now') WHERE conversation_id = ?")
      .run(JSON.stringify(msgs), newSummary, conv.conversation_id);

    // Inject summary into context blocks for next turn (done at top of next request via conv.summary)

    res.json({ reply: finalContent, conversation_id: conv.conversation_id, tools_executed: allToolResults.length ? allToolResults : undefined });
  } catch (err) {
    console.error("Chat error:", err);
    res.status(500).json({ error: err.message });
  }
});

// --- Objects / BOM (discoverable things: products, parts, materials) -----
app.get("/api/pat/objects", (req, res) => {
  const { type, status, promotion_status, search } = req.query;
  let sql = "SELECT * FROM objects WHERE 1=1";
  const params = [];
  if (type) { sql += " AND object_type = ?"; params.push(type); }
  if (promotion_status) { sql += " AND promotion_status = ?"; params.push(promotion_status); }
  if (status) {
    // `status` normally filters the lifecycle status. Accept the promotion-gate
    // values here too so `?status=pending` returns items awaiting HIL/accounting.
    const promotionValues = ["pending", "hil_approved", "accounting_approved", "promoted", "rejected"];
    if (promotionValues.includes(status)) {
      sql += " AND promotion_status = ?"; params.push(status);
    } else {
      sql += " AND status = ?"; params.push(status);
    }
  }
  // SQLite has no ILIKE; LIKE is already case-insensitive for ASCII.
  if (search) { sql += " AND name LIKE ?"; params.push(`%${search}%`); }
  sql += " ORDER BY name";
  res.json(pat.prepare(sql).all(...params));
});

app.post("/api/pat/objects", (req, res) => {
  const { name, object_type = "part", sku, uom = "EA", created_by } = req.body;
  if (!name) return res.status(400).json({ error: "name is required" });
  const id = crypto.randomUUID();
  pat.prepare(`
    INSERT INTO objects (object_id, name, object_type, sku, uom, created_by)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, name, object_type, sku || null, uom || null, created_by || null);
  res.status(201).json(pat.prepare("SELECT * FROM objects WHERE object_id = ?").get(id));
});

app.get("/api/pat/objects/:id/specs", (req, res) => {
  res.json(pat.prepare("SELECT * FROM object_specs WHERE object_id = ? ORDER BY attribute").all(req.params.id));
});

app.post("/api/pat/objects/:id/specs", (req, res) => {
  const { attribute, value, unit, source } = req.body;
  if (!attribute) return res.status(400).json({ error: "attribute is required" });
  const obj = pat.prepare("SELECT 1 FROM objects WHERE object_id = ?").get(req.params.id);
  if (!obj) return res.status(404).json({ error: "Object not found" });
  const id = crypto.randomUUID();
  pat.prepare(`
    INSERT INTO object_specs (spec_id, object_id, attribute, value, unit, source)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, req.params.id, attribute, value ?? null, unit || null, source || null);
  res.status(201).json(pat.prepare("SELECT * FROM object_specs WHERE spec_id = ?").get(id));
});

app.get("/api/pat/objects/:id/bom", (req, res) => {
  const id = req.params.id;

  // Descendants: every child (direct and indirect) reachable from this object.
  const children = pat.prepare(`
    WITH RECURSIVE children(path, relation_id, parent_object_id, child_object_id, relation_type, quantity_per_unit, depth) AS (
      SELECT child_object_id, relation_id, parent_object_id, child_object_id, relation_type, quantity_per_unit, 1
        FROM object_relations
       WHERE parent_object_id = ?
      UNION ALL
      SELECT c.path || '>' || r.child_object_id, r.relation_id, r.parent_object_id, r.child_object_id, r.relation_type, r.quantity_per_unit, c.depth + 1
        FROM object_relations r
        JOIN children c ON r.parent_object_id = c.child_object_id
       WHERE instr(c.path, r.child_object_id) = 0 AND c.depth < 32
    )
    SELECT c.*, o.name, o.object_type, o.sku
      FROM children c
      JOIN objects o ON o.object_id = c.child_object_id
     ORDER BY c.depth, o.name
  `).all(id);

  // Ancestors: every parent (direct and indirect) that uses this object.
  const used_in = pat.prepare(`
    WITH RECURSIVE parents(path, relation_id, parent_object_id, child_object_id, relation_type, quantity_per_unit, depth) AS (
      SELECT parent_object_id, relation_id, parent_object_id, child_object_id, relation_type, quantity_per_unit, 1
        FROM object_relations
       WHERE child_object_id = ?
      UNION ALL
      SELECT p.path || '>' || r.parent_object_id, r.relation_id, r.parent_object_id, r.child_object_id, r.relation_type, r.quantity_per_unit, p.depth + 1
        FROM object_relations r
        JOIN parents p ON r.child_object_id = p.parent_object_id
       WHERE instr(p.path, r.parent_object_id) = 0 AND p.depth < 32
    )
    SELECT p.*, o.name, o.object_type, o.sku
      FROM parents p
      JOIN objects o ON o.object_id = p.parent_object_id
     ORDER BY p.depth, o.name
  `).all(id);

  res.json({ object_id: id, children, used_in });
});

app.post("/api/pat/objects/:id/relations", (req, res) => {
  const { child_object_id, relation_type = "contains", quantity_per_unit, notes, discovered_by } = req.body;
  if (!child_object_id) return res.status(400).json({ error: "child_object_id is required" });
  const parent = pat.prepare("SELECT 1 FROM objects WHERE object_id = ?").get(req.params.id);
  if (!parent) return res.status(404).json({ error: "Parent object not found" });
  const child = pat.prepare("SELECT 1 FROM objects WHERE object_id = ?").get(child_object_id);
  if (!child) return res.status(404).json({ error: "Child object not found" });

  const id = crypto.randomUUID();
  pat.prepare(`
    INSERT INTO object_relations (relation_id, parent_object_id, child_object_id, relation_type, quantity_per_unit, notes, discovered_by)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(parent_object_id, child_object_id, relation_type) DO UPDATE SET
      quantity_per_unit = excluded.quantity_per_unit,
      notes = excluded.notes,
      discovered_by = excluded.discovered_by
  `).run(id, req.params.id, child_object_id, relation_type, quantity_per_unit ?? null, notes || null, discovered_by || null);

  res.status(201).json(pat.prepare(`
    SELECT * FROM object_relations WHERE parent_object_id = ? AND child_object_id = ? AND relation_type = ?
  `).get(req.params.id, child_object_id, relation_type));
});

app.get("/api/pat/bom/:product_id", (req, res) => {
  const product = pat.prepare("SELECT * FROM objects WHERE object_id = ?").get(req.params.product_id);
  if (!product) return res.status(404).json({ error: "Product not found" });

  const edges = pat.prepare(`
    WITH RECURSIVE bom(path, relation_id, parent_object_id, child_object_id, relation_type, quantity_per_unit, depth) AS (
      SELECT child_object_id, relation_id, parent_object_id, child_object_id, relation_type, quantity_per_unit, 1
        FROM object_relations
       WHERE parent_object_id = ?
      UNION ALL
      SELECT b.path || '>' || r.child_object_id, r.relation_id, r.parent_object_id, r.child_object_id, r.relation_type, r.quantity_per_unit, b.depth + 1
        FROM object_relations r
        JOIN bom b ON r.parent_object_id = b.child_object_id
       WHERE instr(b.path, r.child_object_id) = 0 AND b.depth < 32
    )
    SELECT * FROM bom ORDER BY depth, child_object_id
  `).all(req.params.product_id);

  const ids = [...new Set([req.params.product_id, ...edges.map((e) => e.child_object_id)])];
  const ph = ids.map(() => "?").join(",");
  const objs = pat.prepare(`SELECT * FROM objects WHERE object_id IN (${ph})`).all(...ids);
  const objMap = new Map(objs.map((o) => [o.object_id, o]));

  const specs = pat.prepare(`SELECT * FROM object_specs WHERE object_id IN (${ph}) ORDER BY object_id, attribute`).all(...ids);
  const specMap = new Map();
  for (const s of specs) {
    if (!specMap.has(s.object_id)) specMap.set(s.object_id, []);
    specMap.get(s.object_id).push(s);
  }

  function build(objectId) {
    const o = objMap.get(objectId);
    if (!o) return null;
    return {
      ...o,
      specs: specMap.get(objectId) || [],
      children: edges
        .filter((e) => e.parent_object_id === objectId)
        .map((e) => ({
          ...build(e.child_object_id),
          relation_type: e.relation_type,
          quantity_per_unit: e.quantity_per_unit,
        })),
    };
  }

  res.json(build(req.params.product_id));
});

// --- Vendor supplies (which objects each vendor can supply) --------------
app.get("/api/pat/vendors/:party_id/supplies", (req, res) => {
  const rows = pat.prepare(`
    SELECT vs.*, o.name AS object_name, o.sku, o.object_type, o.uom
    FROM vendor_supplies vs
    JOIN objects o ON o.object_id = vs.object_id
    WHERE vs.vendor_id = ?
    ORDER BY o.name
  `).all(req.params.party_id);
  res.json(rows);
});

app.post("/api/pat/vendors/:party_id/supplies", (req, res) => {
  const { object_id, unit_price, lead_time_days, min_order_qty, notes } = req.body;
  if (!object_id) return res.status(400).json({ error: "object_id is required" });
  const obj = pat.prepare("SELECT 1 FROM objects WHERE object_id = ?").get(object_id);
  if (!obj) return res.status(404).json({ error: "Object not found" });

  const id = crypto.randomUUID();
  pat.prepare(`
    INSERT INTO vendor_supplies (supply_id, vendor_id, object_id, unit_price, lead_time_days, min_order_qty, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(vendor_id, object_id) DO UPDATE SET
      unit_price = excluded.unit_price,
      lead_time_days = excluded.lead_time_days,
      min_order_qty = excluded.min_order_qty,
      notes = excluded.notes
  `).run(id, req.params.party_id, object_id, unit_price ?? null, lead_time_days ?? null, min_order_qty ?? null, notes || null);

  res.status(201).json(pat.prepare(`
    SELECT vs.*, o.name AS object_name, o.sku, o.object_type, o.uom
    FROM vendor_supplies vs
    JOIN objects o ON o.object_id = vs.object_id
    WHERE vs.vendor_id = ? AND vs.object_id = ?
  `).get(req.params.party_id, object_id));
});

app.get("/api/pat/vendors/:party_id/catalog", (req, res) => {
  const supplies = pat.prepare(`
    SELECT vs.*, o.name AS object_name, o.sku, o.object_type, o.uom
    FROM vendor_supplies vs
    JOIN objects o ON o.object_id = vs.object_id
    WHERE vs.vendor_id = ?
    ORDER BY o.name
  `).all(req.params.party_id);

  const objectIds = supplies.map((s) => s.object_id);
  const specs = objectIds.length
    ? pat.prepare(`SELECT * FROM object_specs WHERE object_id IN (${objectIds.map(() => "?").join(",")}) ORDER BY object_id, attribute`).all(...objectIds)
    : [];
  const specMap = new Map();
  for (const s of specs) {
    if (!specMap.has(s.object_id)) specMap.set(s.object_id, []);
    specMap.get(s.object_id).push(s);
  }

  res.json({ vendor_id: req.params.party_id, supplies: supplies.map((s) => ({ ...s, specs: specMap.get(s.object_id) || [] })) });
});

// Pending parties (HIL/accounting gate) — everything not yet promoted
app.get("/api/pat/pending-parties", (req, res) => {
  res.json(pat.prepare("SELECT * FROM pending_parties WHERE promotion_status != 'promoted' ORDER BY created_at DESC").all());
});

// ============================================================================
// Document ingestion harness — migrations, routes, intake watcher.
// Local only: Docling Serve on loopback, artifacts under var/ (never served).
//
// Mounted on its own prefix (/api/ingest) on purpose: GET /api/documents already
// means "ERP operation chain from core.documents" and is used by the dashboard.
// An ingestion gateway must not shadow, overload or hijack an existing API — a
// separate door keeps both surfaces unambiguous and independently evolvable.
// ============================================================================
documents.setup({ pat, pool, migrate: true, watch: true });



// Kernel authority: role comes from `persons`, never from the request body.
// KERNEL_SCOPE_MODE=log records would-block denials without breaking a flow.
const authorityState = authority.configure({
  pat,
  mode: process.env.KERNEL_SCOPE_MODE || "enforce",
  grants: process.env.KERNEL_SCOPE_GRANTS,
});
console.log("[kernel] authority mode=" + authorityState.mode + (authorityState.grants.length ? " grants=" + authorityState.grants.join(",") : ""));

app.use("/api/ingest", documents.routes());

// Artifact + intake roots must never be reachable over HTTP, even though
// express.static('.') below serves the project directory.
// ============================================================================
// Mail log (read-only). The mailbox is the loop's transcript: what arrived, what Pat answered, and what intake
// made of it. Shown in the dashboard so nobody needs a mail client to watch the pipeline.
// ============================================================================
// One message in full, for the click-through view. Body text is returned as stored (plain text), plus the
// attachment list — never the raw MIME, which would leak headers into the UI for no reason.
app.get("/api/mail/message/:id", async (req, res) => {
  try {
    const row = pat.prepare(
      `SELECT message_id, from_addr, from_name, to_addr, subject, received_at, size_bytes, attachment_count,
              seen, processed, classification, body_text
         FROM mail_messages WHERE message_id = ?`).get(req.params.id);
    if (!row) return res.status(404).json({ error: "message not found" });
    let attachments = [];
    try {
      attachments = pat.prepare("SELECT filename, mime_type, size_bytes FROM mail_attachments WHERE message_id = ?").all(req.params.id);
    } catch { /* attachments table optional */ }
    let intake = [];
    try {
      intake = pat.prepare("SELECT decision, detail, created_at FROM mail_intake_log WHERE message_id = ? ORDER BY log_id").all(req.params.id);
    } catch { /* intake log optional */ }
    res.json({ read_only: true, message: { ...row, body_text: row.body_text || "" }, attachments, intake });
  } catch (err) {
    res.status(503).json({ state: "unavailable", reason: err.code || err.message });
  }
});

app.get("/api/mail/log", async (req, res) => {
  // limit=0 means "everything": the operator asked to see the whole transcript.
  const raw = req.query.limit;
  const limit = raw === "0" ? null : Math.min(Number(raw) || 200, 500);
  try {
    const rows = pat.prepare(
      `SELECT message_id, from_addr, from_name, to_addr, subject, received_at, size_bytes,
              attachment_count, seen, processed, classification, substr(body_text, 1, 400) AS snippet
         FROM mail_messages ORDER BY rowid DESC ${limit === null ? "" : "LIMIT " + Number(limit)}`).all();
    const totals = {
      messages: pat.prepare("SELECT count(*) c FROM mail_messages").get().c,
      inbound: pat.prepare("SELECT count(*) c FROM mail_messages WHERE to_addr LIKE 'intake@%'").get().c,
      outbound: pat.prepare("SELECT count(*) c FROM mail_messages WHERE from_addr = 'pat@pat.local'").get().c,
      unprocessed: pat.prepare("SELECT count(*) c FROM mail_messages WHERE processed = 0").get().c,
    };
    const byClass = pat.prepare("SELECT coalesce(classification,'none') AS classification, count(*) AS n FROM mail_messages GROUP BY 1 ORDER BY n DESC").all();
    res.json({ read_only: true, totals, by_classification: byClass, messages: rows });
  } catch (err) {
    res.status(503).json({ state: "unavailable", reason: err.code || err.message });
  }
});

// ============================================================================
// Retrieval & Indexing observability (read-only).
//
// One endpoint, one payload, because the dashboard needs a consistent snapshot and four separate requests could
// disagree with each other. Every section reports its own state: a missing `rag` schema is `unavailable`, not
// zero, and an uninstrumented metric is `not_measured`, not success. Nothing here writes, triggers indexing,
// promotes a version or changes a configuration; loading the dashboard cannot mutate state.
// ============================================================================
const OBSERVABILITY_SCOPES = ["admin"];

async function obsQuery(sql, params = []) {
  try {
    const { rows } = await pool.query(sql, params);
    return { state: "available", rows };
  } catch (err) {
    if (err.code === "42P01" || err.code === "3F000") return { state: "unavailable", reason: "schema or relation not present" };
    if (err.code === "42501") return { state: "unavailable", reason: "not permitted" };
    return { state: "failed", reason: err.code || "error" };
  }
}

app.get("/api/observability/retrieval", requireScope(...OBSERVABILITY_SCOPES), async (req, res) => {
  const rag = await obsQuery("SELECT to_regclass('rag.node') IS NOT NULL AS present");
  const ragPresent = rag.state === "available" && rag.rows[0]?.present;

  const payload = {
    generated_at: new Date().toISOString(),
    read_only: true,
    rag_present: Boolean(ragPresent),
    // The dashboard must never present a fixture as production. This is derived, not configured.
    environment: ragPresent ? "database-with-rag-schema" : "no-rag-schema",
    index: { state: "unavailable" },
    population: { state: "unavailable" },
    jobs: { state: "unavailable" },
    worker: { state: "unavailable" },
    retrieval: { state: "not_measured", reason: "query latency is not instrumented yet" },
    reconciliation: lastReconcile ? { state: "available", last: lastReconcile } : { state: "not_measured" },
    evaluation: { state: "unavailable" },
    documents: { state: "unavailable" },
  };

  // Document-understanding state lives in SQLite (the workflow layer), so it is read separately and reported
  // separately: it is not part of the PostgreSQL index and must never be added to the same total.
  try {
    const diagnostics = require("./documents/diagnostics.js");
    const one = (sql, ...args) => pat.prepare(sql).get(...args);
    const has = (t) => Boolean(one("SELECT name FROM sqlite_master WHERE type='table' AND name=?", t));
    const byStatus = pat.prepare("SELECT coalesce(status,'unknown') AS status, count(*) AS n FROM documents GROUP BY 1").all();
    const artifacts = has("document_artifacts")
      ? pat.prepare("SELECT kind, count(*) AS n FROM document_artifacts GROUP BY 1").all() : [];
    const reviews = has("document_reviews")
      ? pat.prepare("SELECT coalesce(status,'pending') AS status, count(*) AS n FROM document_reviews GROUP BY 1").all() : [];
    let experiments = { state: "unavailable" };
    if (has("extraction_experiments")) {
      const rowsX = pat.prepare("SELECT experiment_id, at, corpus_version, extractor, docling_mode, metrics FROM extraction_experiments ORDER BY experiment_id DESC LIMIT 12").all();
      experiments = { state: "available", rows: rowsX };
    }
    let failures = { by_class: [], pending_review: 0, recurring: [] };
    if (has("document_failures")) failures = diagnostics.patterns(pat);
    payload.documents = {
      state: "available",
      source: "sqlite",
      documents_by_status: byStatus,
      artifacts_by_kind: artifacts,
      reviews_by_status: reviews,
      failures,
      experiments,
      note: "workflow-layer counts; not comparable with, and not added to, the PostgreSQL index counts",
    };
  } catch (err) {
    payload.documents = { state: "failed", reason: err.code || "error" };
  }

  if (ragPresent) {
    const versions = await obsQuery(
      `SELECT index_version, tenant_id::text, organisation_id::text, state, embedding_model_id, vector_count,
              created_at
         FROM rag.index_version ORDER BY index_version DESC LIMIT 20`);
    if (versions.state === "available") {
      payload.index = {
        state: "available",
        versions: versions.rows,
        active: versions.rows.filter((v) => v.state === "active"),
        candidate: versions.rows.filter((v) => v.state === "candidate"),
      };
    }

    const population = await obsQuery(
      `SELECT n.kind,
              count(*)::int AS nodes,
              count(e.node_id)::int AS embedded,
              count(*) FILTER (WHERE coalesce(n.meta->>'superseded','false') = 'true')::int AS superseded,
              count(DISTINCT n.organisation_id)::int AS organisations,
              count(*) FILTER (WHERE n.organisation_id IS NULL)::int AS shared
         FROM rag.node n
         LEFT JOIN rag.embedding e ON e.index_version = n.index_version AND e.node_id = n.node_id
        GROUP BY n.kind ORDER BY n.kind`);
    payload.population = population.state === "available"
      ? {
          state: "available",
          by_kind: population.rows,
          totals: {
            nodes: population.rows.reduce((a, r) => a + r.nodes, 0),
            embedded: population.rows.reduce((a, r) => a + r.embedded, 0),
            superseded: population.rows.reduce((a, r) => a + r.superseded, 0),
          },
        }
      : population;

    const jobs = await obsQuery(
      `SELECT state, coalesce(error_class,'none') AS error_class, count(*)::int AS n,
              min(created_at) AS oldest, max(updated_at) AS newest
         FROM platform.event_outbox WHERE topic = 'rag.index.document'
        GROUP BY 1,2 ORDER BY 1`);
    const inflight = await obsQuery(
      `SELECT id, topic, state, attempts, claimed_by, claimed_at, lease_until, last_error,
              payload->>'document_id' AS document_id, organisation_id::text, created_at, updated_at
         FROM platform.event_outbox
        WHERE topic = 'rag.index.document' AND state IN ('pending','processing')
        ORDER BY created_at ASC LIMIT 25`);
    const leases = await obsQuery(
      `SELECT count(*)::int AS expired FROM platform.event_outbox
        WHERE state = 'processing' AND lease_until IS NOT NULL AND lease_until < now()`);
    payload.jobs = {
      state: jobs.state === "available" ? "available" : jobs.state,
      by_state: jobs.rows || [],
      inflight: inflight.state === "available" ? inflight.rows : [],
      expired_leases: leases.state === "available" ? leases.rows[0].expired : null,
    };
    const processing = (jobs.rows || []).find((r) => r.state === "processing");
    payload.worker = {
      // A worker that holds no lease is *idle*, which is not the same as absent — and neither is "healthy".
      state: "available",
      status: processing ? "active" : "idle",
      active_jobs: processing ? processing.n : 0,
      queue_depth: (jobs.rows || []).filter((r) => r.state === "pending").reduce((a, r) => a + r.n, 0),
      oldest_pending: payload.jobs.inflight.find((j) => j.state === "pending")?.created_at || null,
      expired_leases: payload.jobs.expired_leases,
      note: "process liveness is not probed; status is derived from leases and queue state",
    };

    const evalRuns = await obsQuery(
      `SELECT eval_run_id, dataset, dataset_version, split, embedder, index_version, created_at,
              hit_rate_at_5, mrr, precision_at_5, recall_at_5, ndcg_at_5, passed
         FROM rag.eval_run ORDER BY eval_run_id DESC LIMIT 20`);
    payload.evaluation = evalRuns.state === "available"
      ? { state: "available", runs: evalRuns.rows }
      : { state: evalRuns.state, reason: evalRuns.reason, detail: "eval_run columns differ on this schema; see report" };
  }
  res.json(payload);
});

app.use((req, res, next) => {
  if (/^\/(var|storage)(\/|$)/.test(req.path)) return res.status(404).end();
  next();
});

// Serve ONLY the dashboard assets. Runtime data (pat.db, var/, .env) is outside this
// root, so it is not reachable even by a percent-encoded path: Debug_1 K2 showed the
// previous `express.static('.')` serving the SQLite database and bypassing the /var
// deny rule with /%76ar/….
app.use(express.static(path.join(__dirname, "public"), { dotfiles: "deny", index: "index.html", redirect: false }));

// Anything not under public/ is not a static file. Explicit, so a new route cannot
// accidentally resurrect directory serving.
app.get(/^\/(?!api\/).*/, (req, res, next) => {
  if (req.path === "/") return res.sendFile(path.join(__dirname, "public", "index.html"));
  return next();
});

const PORT = process.env.PORT || 4000;
const HOST = process.env.PAT_HOST || "127.0.0.1";

// A network bind without a credential is refused at startup rather than logged as a
// warning: Debug_1 K1 was exactly this, silently.
const hostIsLoopback = /^(127\.|::1$|localhost$)/.test(HOST);
if (!hostIsLoopback && process.env.PAT_AUTH === "0") {
  console.error(
    `[auth] refusing to bind ${HOST} with authentication disabled. ` +
      "Set PAT_AUTH=1 (default) or bind 127.0.0.1."
  );
  process.exit(1);
}
if (!hostIsLoopback && authGate.allowedOrigins().every((o) => /localhost|127\.0\.0\.1|\[::1\]/.test(o))) {
  console.warn(`[auth] binding ${HOST}: set PAT_ALLOWED_ORIGINS so the dashboard's origin is allowed.`);
}

startReconciler();

const server = app.listen(PORT, HOST, () =>
  console.log(`Pat backend listening on ${HOST}:${PORT}${hostIsLoopback ? " (loopback only)" : ""}`)
);

// Local mail server: catch-all SMTP + IMAP on loopback, started with the app so a
// workstation can email its report and Pat is already listening. PAT_MAIL=0
// disables it (tests, or a host that already runs another MTA on those ports).
const mailServer = { close: async () => {} };
if (process.env.PAT_MAIL !== "0") {
  const mail = require("./mail");
  mail
    .start({
      smtpPort: parseInt(process.env.PAT_SMTP_PORT || "2525", 10),
      imapPort: parseInt(process.env.PAT_IMAP_PORT || "1143", 10),
      onMessage: () => {
        // Intake runs on arrival; a parse failure must never break SMTP.
        require("./mail/intake").processInbox({ limit: 10 }).catch((err) => console.error("[mail] intake:", err.message));
      },
    })
    .then((m) => {
      Object.assign(mailServer, m);
      console.log(`[mail] SMTP ${m.smtp.host}:${m.smtp.port} · IMAP ${m.imap.host}:${m.imap.port} (catch-all)`);
    })
    .catch((err) => console.error("[mail] not started:", err.message));
}

// Graceful shutdown: stop accepting connections, drain the Postgres pool, close
// the SQLite handle, then exit. Triggered by scripts/stop.sh (SIGTERM).
let shuttingDown = false;
// --- indexing reconciliation -------------------------------------------------
// The artifact->job window is closed by a periodic pass rather than by a scheduler framework: one timer, bounded
// batch, unref'd so it cannot keep the process alive, and stopped by shutdown. A pass never overlaps itself.
let reconcileTimer = null;
let reconcileRunning = false;
let lastReconcile = null;

function startReconciler() {
  let recon;
  try {
    recon = require("./documents/index-reconcile");
    const { db, pg } = require("./documents/config");
    const settings = recon.settings();
    if (!settings.intervalMs) {
      console.log("[index] reconciliation disabled (PAT_INDEX_RECONCILE_SECS=0)");
      return;
    }
    if (!settings.tenant || !settings.organisation) {
      console.log("[index] reconciliation not started: PAT_TENANT_ID / PAT_ORGANISATION_ID are not configured");
      return;
    }
    const documentsRoot = process.env.PAT_DOCUMENTS_ROOT || require("node:path").join(__dirname, "var", "documents");
    reconcileTimer = setInterval(async () => {
      if (shuttingDown || reconcileRunning) return;
      reconcileRunning = true;
      const started = Date.now();
      try {
        const report = await recon.reconcileOnce({ db, client: pg(), documentsRoot, batch: settings.batch });
        lastReconcile = { ...report, at: new Date().toISOString(), ok: true };
        if (report.created || report.invalid || report.storageErrors || report.scopeFailures) {
          console.log(
            `[index] reconcile: examined ${report.examined}, eligible ${report.eligible}, created ${report.created}, ` +
              `existing ${report.existing}, invalid ${report.invalid}, errors ${report.storageErrors + report.databaseErrors}, ` +
              `${Date.now() - started} ms`
          );
        }
      } catch (err) {
        // A failed pass is reported and retried on the next tick; it never takes the service down.
        lastReconcile = { at: new Date().toISOString(), ok: false, error: err.code || "error" };
        console.error("[index] reconcile pass failed:", err.code || err.message);
      } finally {
        reconcileRunning = false;
      }
    }, settings.intervalMs);
    reconcileTimer.unref();
    console.log(`[index] reconciliation every ${settings.intervalMs / 1000}s, batch ${settings.batch}`);
  } catch (err) {
    console.error("[index] reconciler unavailable:", err.message);
  }
}

function stopReconciler() {
  if (reconcileTimer) clearInterval(reconcileTimer);
  reconcileTimer = null;
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\nReceived ${signal} — shutting down Pat backend...`);

  // Force-exit if something hangs (open SSE streams, long queries).
  const forceExit = setTimeout(() => {
    console.error("Shutdown timed out — forcing exit.");
    process.exit(1);
  }, 5000);
  forceExit.unref();

  stopReconciler();

  server.close(() => {
    Promise.resolve()
      .then(() => mailServer.close())
      .catch((err) => console.error("[mail] close failed:", err.message))
      .then(() => pool.end())
      .catch((err) => console.error("[pg] pool.end failed:", err.message))
      .then(() => {
        try {
          pat.close();
        } catch (err) {
          console.error("[sqlite] close failed:", err.message);
        }
      })
      .then(() => {
        console.log("Pat backend stopped.");
        process.exit(0);
      });
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
