// ============================================================================
// Posting proposals — the two halves of a posting, separated.
//
// Debug_1 H1: the assistant could post. `record_invoice` wrote `status = 'posted'` to the
// ledger with nothing but a role check, while the documentation claimed "the assistant
// cannot post". A role check is not an approval: it says a category of person may act,
// not that a person looked at these numbers and accepted them.
//
//   propose(op, {actor})      the assistant (or a person) records what it wants posted
//   approve(id, {actor, note}) a named human, in their own session, releases it
//
// The approver sees the operation verbatim — the same object that will be executed, not a
// summary — and the execution is a single call into `ledger/posting.js`. Idempotency is
// structural, not a flag: the operation is posted with `source_ref = proposal_id`, and
// `(source_ref, event_type)` is unique in the ledger, so a second execution is refused by
// the database even if this module is called twice.
// ============================================================================

const crypto = require("crypto");
const { db } = require("../documents/config");
const posting = require("./posting");

// Operations a person may approve into the ledger, and the one-line summary shown to them.
const APPROVABLE = new Set(["invoice", "payment", "journal_entry"]);

const nowIso = () => new Date().toISOString().replace("T", " ").slice(0, 19);

function summarise(op) {
  const money = (v) => (v === undefined || v === null ? "—" : String(v));
  switch (op.operation_type) {
    case "invoice":
      return `${op.direction === "receivable" ? "Sales invoice" : "Vendor invoice"} ${money(op.total_amount)} — ${op.party_name || op.party_id || "unresolved party"}${op.source_ref ? ` (${op.source_ref})` : ""}`;
    case "payment":
      return `Payment ${money(op.amount)} ${op.direction === "incoming" ? "from" : "to"} ${op.party_name || op.party_id || "unresolved party"}`;
    case "journal_entry":
      return `Journal entry "${op.entry_type || "manual"}" — ${(op.lines || []).length} line(s)`;
    default:
      return `${op.operation_type} operation`;
  }
}

/**
 * Record a proposal. Nothing is posted here; no ledger connection is opened.
 * @returns {{proposal_id:string, status:string, summary:string, operation:object}}
 */
function propose(op, { actor } = {}) {
  if (!op || typeof op !== "object" || !op.operation_type) throw new Error("an operation with an operation_type is required");
  if (!APPROVABLE.has(op.operation_type)) {
    const err = new Error(`"${op.operation_type}" cannot be posted through a proposal — approvable: ${[...APPROVABLE].join(", ")}`);
    err.code = "NOT_POSTABLE";
    err.status = 400;
    throw err;
  }
  const proposalId = crypto.randomUUID();
  const summary = summarise(op);
  db()
    .prepare(
      `INSERT INTO ledger_proposals (proposal_id, operation, operation_type, summary, proposed_by, proposed_role)
       VALUES (?,?,?,?,?,?)`
    )
    .run(proposalId, JSON.stringify(op), op.operation_type, summary, actor?.name || "unknown", actor?.role || null);
  return { proposal_id: proposalId, status: "proposed", summary, operation: op };
}

const get = (id) => {
  const row = db().prepare("SELECT * FROM ledger_proposals WHERE proposal_id = ?").get(id);
  if (!row) return null;
  return { ...row, operation: safeParse(row.operation), ledger_event_ids: safeParse(row.ledger_event_ids, []) };
};

const list = ({ status = null, proposedBy = null, limit = 50 } = {}) => {
  const clauses = [];
  const params = [];
  if (status) {
    clauses.push("status = ?");
    params.push(status);
  }
  if (proposedBy) {
    clauses.push("lower(proposed_by) = lower(?)");
    params.push(proposedBy);
  }
  return db()
    .prepare(
      `SELECT * FROM ledger_proposals ${clauses.length ? "WHERE " + clauses.join(" AND ") : ""}
        ORDER BY created_at DESC, rowid DESC LIMIT ?`
    )
    .all(...params, Math.min(Number(limit) || 50, 200))
    .map((r) => ({ ...r, operation: safeParse(r.operation), ledger_event_ids: safeParse(r.ledger_event_ids, []) }));
};

function safeParse(value, fallback = null) {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch (_) {
    return fallback;
  }
}

function reject(id, { actor, note = null } = {}) {
  const proposal = get(id);
  if (!proposal) {
    const err = new Error(`no proposal ${id}`);
    err.code = "NOT_FOUND";
    err.status = 404;
    throw err;
  }
  if (proposal.status !== "proposed") {
    const err = new Error(`proposal is ${proposal.status}, not awaiting a decision`);
    err.code = "NOT_PENDING";
    err.status = 409;
    throw err;
  }
  db()
    .prepare("UPDATE ledger_proposals SET status = 'rejected', approved_by = ?, decision_note = ?, decided_at = ? WHERE proposal_id = ?")
    .run(actor?.name || "unknown", note, nowIso(), id);
  return get(id);
}

/**
 * Approve and execute, once.
 *
 * The operation is re-read from storage — not from the request — so the approver releases
 * exactly what was proposed. `source_ref` is the proposal id, which makes a double
 * execution a database refusal rather than a hope.
 */
async function approve(id, { actor, note = null } = {}) {
  const proposal = get(id);
  if (!proposal) {
    const err = new Error(`no proposal ${id}`);
    err.code = "NOT_FOUND";
    err.status = 404;
    throw err;
  }
  if (proposal.status === "posted") return { ...proposal, already: true };
  if (proposal.status !== "proposed") {
    const err = new Error(`proposal is ${proposal.status}, not awaiting a decision`);
    err.code = "NOT_PENDING";
    err.status = 409;
    throw err;
  }
  if (!actor || !actor.name) {
    const err = new Error("an approval requires an identified person");
    err.code = "ACTOR_REQUIRED";
    err.status = 400;
    throw err;
  }
  // Separation of duties: nobody releases their own request. Without this the two halves
  // exist but collapse into one person clicking twice, which is the control H1 is about.
  //
  // One deliberate exception: the operator account (role `admin`) holds every scope by
  // explicit grant and exists to run the system. The exception is not silent — the row is
  // flagged and the note says what happened.
  const isSelf = String(actor.name).toLowerCase() === String(proposal.proposed_by).toLowerCase();
  const isOperator = String(actor.role || "").toLowerCase() === "admin";
  if (isSelf && !isOperator) {
    const err = new Error(`${actor.name} proposed this posting and cannot also approve it — a second person must release it`);
    err.code = "SELF_APPROVAL";
    err.status = 403;
    throw err;
  }
  const selfApproved = isSelf && isOperator;

  const operation = {
    ...proposal.operation,
    // The posting is attributed to the approver, and keyed to the proposal so it can be
    // posted at most once. `created_by` stays the proposer for the audit trail.
    created_by: operation_created_by(proposal),
    approved_by: actor.name,
    source_ref: proposal.proposal_id,
    status: "posted",
  };

  // Record the decision first: if the posting fails, the approval is still evidence that
  // somebody authorised this, and the failure is visible rather than lost.
  const decisionNote = selfApproved
    ? `${note ? note + " · " : ""}self-approved by the operator account (admin)`
    : note;
  db()
    .prepare(
      "UPDATE ledger_proposals SET status = 'approved', approved_by = ?, decision_note = ?, decided_at = ?, self_approved = ? WHERE proposal_id = ?"
    )
    .run(actor.name, decisionNote, nowIso(), selfApproved ? 1 : 0, id);

  try {
    const result = await posting.apply(operation);
    const eventIds = collectEventIds(result);
    db()
      .prepare("UPDATE ledger_proposals SET status = 'posted', posted_at = ?, ledger_event_ids = ? WHERE proposal_id = ?")
      .run(nowIso(), JSON.stringify(eventIds), id);
    return { ...get(id), self_approved: selfApproved ? 1 : 0, result };
  } catch (err) {
    db()
      .prepare("UPDATE ledger_proposals SET status = 'failed', error = ? WHERE proposal_id = ?")
      .run(err.message, id);
    const wrapped = new Error(`posting failed: ${err.message}`);
    wrapped.code = err.code === "23505" || /duplicate key/i.test(err.message) ? "ALREADY_POSTED" : "POSTING_FAILED";
    wrapped.status = 409;
    wrapped.proposal = get(id);
    throw wrapped;
  }
}

const operation_created_by = (proposal) => proposal.operation?.created_by || proposal.proposed_by;

function collectEventIds(result) {
  if (!result || typeof result !== "object") return [];
  if (result.eventId) return [result.eventId];
  if (result.ledgerEventId) return [result.ledgerEventId];
  if (Array.isArray(result.ledgerEventIds)) return result.ledgerEventIds;
  return [];
}

module.exports = { propose, approve, reject, get, list, summarise, APPROVABLE, collectEventIds };
