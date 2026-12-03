// ============================================================================
// Mail intake — "Pat realises what to do with an email".
//
// One catch-all mailbox. The workstation is NOT in the address; it is inside the
// message. So the intake resolves three things, deterministically, in this order:
//
//   1. WHO   sender address → persons.email  (an unknown sender is not a person)
//   2. WHAT  the body → production report, or an attachment → the document harness
//   3. MAY   org chart → work_center_authority: may this person report on that
//            station, and who must validate the submission
//
// A report is a CLAIM until an authorised validator accepts it. Only then does it
// become a measured booking — and therefore a cost. Mail is an input channel, not
// an authority.
// ============================================================================

const crypto = require("crypto");

const { db } = require("../documents/config");
const production = require("../documents/production");
const workcost = require("../documents/workcost");
const intake = require("../documents/intake");
const pipeline = require("../documents/pipeline");

const server = require("./server");

// --- resolution (step 1 and 3) ----------------------------------------------
/** A person by address. The org chart is the only source of identity. */
function resolveSender(fromAddr) {
  const addr = String(fromAddr || "").toLowerCase().trim();
  if (!addr) return null;
  const person = db().prepare("SELECT person_id, name, role, email FROM persons WHERE lower(email) = ?").get(addr);
  if (!person) return null;
  const center = db()
    .prepare(
      `SELECT a.work_center_code FROM work_center_authority a
        WHERE a.person_name = ? AND a.kind = 'reporter'
        ORDER BY a.work_center_code`
    )
    .all(person.name)
    .map((r) => r.work_center_code);
  return { name: person.name, role: person.role, email: person.email, reports_on: center };
}

/** Who may report on a station. Empty means nobody is provisioned yet. */
function reportersFor(workCenterCode) {
  return db()
    .prepare(`SELECT person_name FROM work_center_authority WHERE work_center_code = ? AND kind = 'reporter' ORDER BY person_name`)
    .all(workCenterCode)
    .map((r) => r.person_name);
}

/** Who validates a station's reports — one name, or the role that supervises it. */
function validatorsFor(workCenterCode) {
  return db()
    .prepare(`SELECT person_name FROM work_center_authority WHERE work_center_code = ? AND kind = 'validator' ORDER BY person_name`)
    .all(workCenterCode)
    .map((r) => r.person_name);
}

/** Record what was decided, including every refusal. */
function logDecision({ messageId, decision, detail = null, sender = null }) {
  db()
    .prepare("INSERT INTO mail_intake_log (log_id, message_id, decision, detail, sender_addr, sender_name) VALUES (?,?,?,?,?,?)")
    .run(crypto.randomUUID(), messageId, decision, detail, sender?.email || sender?.from_addr || null, sender?.name || null);
}

function grantAuthority({ workCenterCode, personName, kind }) {
  if (!["reporter", "validator"].includes(kind)) throw new Error("kind must be reporter or validator");
  db()
    .prepare("INSERT INTO work_center_authority (work_center_code, person_name, kind, created_by) VALUES (?,?,?,?) ON CONFLICT DO NOTHING")
    .run(workCenterCode, personName, kind, "api");
  return { work_center_code: workCenterCode, person_name: personName, kind };
}

// --- classification (step 2) -------------------------------------------------
/**
 * Decide what a message is. Deterministic: the report parser is the test — if the
 * body carries the report fields, it is a report.
 */
function classifyMessage(message) {
  const body = message.body_text || "";
  const parsed = production.parseProductionReport(body);
  const looksLikeReport = parsed.fields.work_center_code && ("machine_minutes" in parsed.fields || "labor_minutes" in parsed.fields);

  if (looksLikeReport) return { kind: "production_report", parsed };
  if (message.attachment_count > 0) return { kind: "document", parsed: null };
  return { kind: "other", parsed: null };
}

/** Mark a message processed. Called at the END of every path, including refusals. */
function finish(messageId) {
  db().prepare("UPDATE mail_messages SET processed = 1 WHERE message_id = ?").run(messageId);
}

// --- the intake -------------------------------------------------------------
/**
 * Process one stored message. Idempotent: a processed message is not re-processed.
 * @returns {{message_id, kind, status, reason?, report_id?, document_ids?}}
 */
async function processMessage(messageId) {
  const message = server.getMessage(messageId);
  if (!message) throw new Error(`unknown message ${messageId}`);
  if (message.processed) return { message_id: messageId, kind: message.classification || "processed", status: "already_processed" };

  const sender = resolveSender(message.from_addr);
  const classified = classifyMessage(message);

  db().prepare("UPDATE mail_messages SET classification = ? WHERE message_id = ?").run(classified.kind, messageId);
  // Debug_1 M5: `processed` was set here, before any work — so a message whose attachment
  // failed stayed marked done and the rest of it was never retried. The flag is set at the
  // end of each return path (see finish()), so a failure leaves it at 0.

  // Unknown sender: the message is kept, but nothing is acted on. An address that
  // is not in the org chart cannot book hours or submit documents.
  if (!sender) {
    db().prepare("UPDATE mail_messages SET classification = 'unknown_sender' WHERE message_id = ?").run(messageId);
    const reason = `${message.from_addr} is not in the org chart`;
    logDecision({ messageId, decision: "unknown_sender", detail: reason });
    finish(messageId);
    return { message_id: messageId, kind: classified.kind, status: "unknown_sender", reason, report_id: null };
  }

  if (classified.kind === "production_report") {
    const f = classified.parsed.fields;
    const station = f.work_center_code;

    if (!db().prepare("SELECT 1 FROM work_centers WHERE code = ?").get(station)) {
      const reason = `no work center ${station}`;
      logDecision({ messageId, decision: "unknown_station", detail: reason, sender });
      finish(messageId);
      return { message_id: messageId, kind: "production_report", status: "unknown_station", reason };
    }

    // Debug_1 H6: `allowed.length &&` meant an EMPTY authority list allowed ANYONE to
    // report. An unprovisioned station is a configuration gap, and the safe reading of a
    // missing allowlist is "nobody", not "everybody".
    const allowed = reportersFor(station);
    if (!allowed.includes(sender.name)) {
      const reason = `${sender.name} is not provisioned to report on ${station} (reporters: ${allowed.join(", ")})`;
      logDecision({ messageId, decision: "not_authorised", detail: reason, sender });
      finish(messageId);
      return { message_id: messageId, kind: "production_report", status: "not_authorised", reason };
    }

    const reportId = crypto.randomUUID();
    db()
      .prepare(
        `INSERT INTO mail_reports (report_id, message_id, work_center_code, report_date, work_order_ref, item_ref,
          units_produced, units_scrapped, machine_minutes, labor_minutes, operator, sender_addr, sender_name, sender_role, warnings)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        reportId, messageId, station, f.report_date, f.work_order_ref || null, f.item_ref || null,
        f.units_produced || null, f.units_scrapped || null, f.machine_minutes || null, f.labor_minutes || null,
        f.operator || null, message.from_addr, sender.name, sender.role, JSON.stringify(classified.parsed.warnings)
      );

    logDecision({ messageId, decision: "pending_validation", detail: `${station} ${f.report_date}`, sender });
    finish(messageId);
    return {
      message_id: messageId,
      kind: "production_report",
      status: "pending_validation",
      report_id: reportId,
      station,
      report_date: f.report_date,
      validator: validatorsFor(station),
      warnings: classified.parsed.warnings,
    };
  }

  if (classified.kind === "document") {
    const documentIds = [];
    for (const a of server.attachmentsFor(messageId)) {
      const row = db().prepare("SELECT content FROM mail_attachments WHERE attachment_id = ?").get(a.attachment_id);
      try {
        const { document } = await pipeline.accept(
          Buffer.from(row.content),
          { filename: a.filename, mime: a.mime_type },
          { uploadedBy: `mail:${sender.name}`, channel: "api" }
        );
        db().prepare("UPDATE mail_attachments SET document_id = ? WHERE attachment_id = ?").run(document.document_id, a.attachment_id);
        documentIds.push(document.document_id);
      } catch (err) {
        // NOT finished: a failed attachment leaves the message pending, so a retry after
        // the cause is fixed picks it up again.
        return { message_id: messageId, kind: "document", status: "attachment_rejected", reason: `${a.filename}: ${err.message}`, document_ids: documentIds };
      }
    }
    finish(messageId);
    return { message_id: messageId, kind: "document", status: "queued_for_conversion", document_ids: documentIds };
  }

  const reason = "not a report and carries no attachment";
  logDecision({ messageId, decision: "ignored", detail: reason, sender });
  finish(messageId);
  return { message_id: messageId, kind: "other", status: "ignored", reason };
}

/** Process everything unread. Used by the CLI/route and by the tests. */
async function processInbox({ limit = 50 } = {}) {
  const pending = db().prepare("SELECT message_id FROM mail_messages WHERE processed = 0 ORDER BY received_at LIMIT ?").all(limit);
  const results = [];
  for (const { message_id } of pending) results.push(await processMessage(message_id));
  return results;
}

// --- validation (the human gate) -------------------------------------------
/**
 * Accept or reject a report. Only a provisioned validator may do it; the booking —
 * and therefore the cost — is created only on acceptance.
 */
function validateReport(reportId, { validator, decision = "validated", note = null } = {}) {
  const report = db().prepare("SELECT * FROM mail_reports WHERE report_id = ?").get(reportId);
  if (!report) throw new Error(`unknown report ${reportId}`);
  if (report.status !== "pending_validation") return { ...report, already: true };

  const allowed = validatorsFor(report.work_center_code);
  if (!validator) {
    const err = new Error("validation requires a named validator");
    err.code = "VALIDATOR_REQUIRED";
    err.status = 400;
    throw err;
  }
  // Nobody signs their own report (Debug_1 H6): the control the milestone describes is
  // that the person who claims the numbers is not the person who accepts them.
  if (String(validator).toLowerCase() === String(report.sender_name || "").toLowerCase()) {
    const err = new Error(`${validator} reported this shift and cannot also validate it`);
    err.code = "SELF_VALIDATION";
    err.status = 403;
    throw err;
  }
  if (!allowed.includes(validator)) {
    const err = new Error(`${validator} is not a validator for ${report.work_center_code} (validators: ${allowed.join(", ")})`);
    err.code = "NOT_A_VALIDATOR";
    err.status = 403;
    throw err;
  }

  if (decision === "rejected") {
    logDecision({ messageId: report.message_id, decision: "rejected", detail: note || null, sender: { name: validator } });
    db()
      .prepare("UPDATE mail_reports SET status = 'rejected', validator = ?, validation_note = ?, validated_at = datetime('now') WHERE report_id = ?")
      .run(validator, note, reportId);
    return db().prepare("SELECT * FROM mail_reports WHERE report_id = ?").get(reportId);
  }

  // Accepted: rebuild the report text from the stored fields and book it.
  const text = [
    `Workstation: ${report.work_center_code}`,
    `Date: ${report.report_date}`,
    report.work_order_ref ? `Work order: ${report.work_order_ref}` : null,
    report.item_ref ? `Item: ${report.item_ref}` : null,
    `Produced: ${report.units_produced}`,
    report.units_scrapped ? `Scrapped: ${report.units_scrapped}` : null,
    `Machine minutes: ${report.machine_minutes}`,
    `Labour minutes: ${report.labor_minutes}`,
    report.operator ? `Operator: ${report.operator}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  const booked = production.ingestProductionReport({ text, createdBy: `mail:${report.sender_name}` });
  logDecision({ messageId: report.message_id, decision: "validated", detail: note || null, sender: { name: validator } });

  db()
    .prepare(
      `UPDATE mail_reports SET status = 'validated', validator = ?, validation_note = ?, validated_at = datetime('now'),
        booking_id = ?, work_order_id = ? WHERE report_id = ?`
    )
    .run(validator, note, booked.booking.booking_id, booked.work_order.work_order_id, reportId);

  return {
    ...db().prepare("SELECT * FROM mail_reports WHERE report_id = ?").get(reportId),
    booking: booked.booking,
    actual_cost: workcost.actualCost(booked.work_order.work_order_id),
  };
}

// --- summary (how reports consolidate) --------------------------------------
/**
 * The daily picture per station: what was reported, what was validated, what is
 * still waiting, and what it cost. This is the summary a supervisor signs off.
 */
function summarise({ date = null } = {}) {
  const day = date || new Date().toISOString().slice(0, 10);
  const rows = db()
    .prepare(
      `SELECT work_center_code, status, count(*) n, sum(CAST(units_produced AS REAL)) produced,
              sum(CAST(machine_minutes AS REAL)) machine_minutes, sum(CAST(labor_minutes AS REAL)) labor_minutes
         FROM mail_reports WHERE report_date = ? GROUP BY work_center_code, status`
    )
    .all(day);

  const stations = {};
  for (const r of rows) {
    const s = (stations[r.work_center_code] = stations[r.work_center_code] || {
      work_center: r.work_center_code,
      reported: 0,
      validated: 0,
      pending: 0,
      rejected: 0,
      units_produced: 0,
      machine_minutes: 0,
      labor_minutes: 0,
      validators: validatorsFor(r.work_center_code),
    });
    s.reported += r.n;
    s[r.status === "pending_validation" ? "pending" : r.status === "validated" ? "validated" : "rejected"] += r.n;
    if (r.status === "validated") {
      s.units_produced += r.produced || 0;
      s.machine_minutes += r.machine_minutes || 0;
      s.labor_minutes += r.labor_minutes || 0;
    }
  }

  const list = Object.values(stations).sort((a, b) => a.work_center.localeCompare(b.work_center));

  // The plant roll-up is the number a plant manager signs: measured minutes per
  // station, priced at the rates in force on that day — the same costOfScaledMinutes
  // the work order uses, never a second formula. Money stays in BigInt minor units
  // until it is printed.
  let machine = 0n;
  let labor = 0n;
  let overhead = 0n;
  const lines = [];
  for (const s of list) {
    if (!s.validated) continue;
    const rate = workcost.ratesFor(s.work_center, day);
    const center = db().prepare("SELECT headcount FROM work_centers WHERE code = ?").get(s.work_center);
    const people = BigInt(Number(center?.headcount ?? 1));
    const lineMachine = workcost.costOfScaledMinutes(BigInt(Math.round(s.machine_minutes * 100)), rate.machine_rate_per_hour);
    const lineLabor = workcost.costOfScaledMinutes(BigInt(Math.round(s.labor_minutes * 100)), rate.labor_rate_per_hour) * people;
    const lineOverhead = workcost.costOfScaledMinutes(
      BigInt(Math.round((s.machine_minutes + s.labor_minutes) * 100)),
      rate.overhead_rate_per_hour
    );
    machine += lineMachine;
    labor += lineLabor;
    overhead += lineOverhead;
    lines.push({
      work_center: s.work_center,
      units_produced: s.units_produced,
      machine_minutes: s.machine_minutes,
      labor_minutes: s.labor_minutes,
      machine_cost: String(lineMachine),
      labor_cost: String(lineLabor),
      overhead_cost: String(lineOverhead),
      total_conversion_cost: String(lineMachine + lineLabor + lineOverhead),
    });
  }

  const total = machine + labor + overhead;
  return {
    date: day,
    stations: list,
    plant: {
      stations_reporting: lines.length,
      units_produced: list.reduce((n, s) => n + s.units_produced, 0),
      machine_minutes: list.reduce((n, s) => n + s.machine_minutes, 0),
      labor_minutes: list.reduce((n, s) => n + s.labor_minutes, 0),
      machine_cost: String(machine),
      labor_cost: String(labor),
      overhead_cost: String(overhead),
      total_conversion_cost: String(total),
      lines,
    },
    awaiting_validation: list.reduce((n, s) => n + s.pending, 0),
    validated: list.reduce((n, s) => n + s.validated, 0),
    complete: list.length > 0 && list.every((s) => s.pending === 0 && s.reported > 0),
  };
}

/** Every decision Pat made about mail, newest first — refusals included. */
function intakeLog({ limit = 50 } = {}) {
  return db()
    .prepare("SELECT * FROM mail_intake_log ORDER BY created_at DESC, rowid DESC LIMIT ?")
    .all(Math.min(Number(limit) || 50, 500));
}

module.exports = {
  resolveSender,
  logDecision,
  intakeLog,
  reportersFor,
  validatorsFor,
  grantAuthority,
  classifyMessage,
  processMessage,
  processInbox,
  validateReport,
  summarise,
};
