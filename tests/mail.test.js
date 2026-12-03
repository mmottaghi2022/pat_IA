// ============================================================================
// The local mail server and the intake that gives it meaning.
//
// Real sockets, real IMAP/SMTP commands — no mocks. These tests are the only way
// to know a mail client could actually open this mailbox.
//
// The interesting assertions are not "mail arrives"; they are:
//   · an unknown sender is stored but ACTED ON BY NOBODY;
//   · a known sender who is not provisioned for that station is refused;
//   · a report is a CLAIM until an authorised validator accepts it;
//   · only acceptance creates a booking, and therefore a cost.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("net");

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");
const mail = require("../mail");
const intake = require("../mail/intake");

const pat = helpers.freshDb();
pat.pragma("foreign_keys = ON");
documents.setup({ pat, migrate: true, watch: false });

// org chart: people have addresses; stations have reporters and a validator
for (const [name, role, email] of [
  ["Lee Park", "production", "lee.park@pat.local"],
  ["Sam Okafor", "warehouse", "sam.okafor@pat.local"],
  ["Tom Reyes", "operations", "tom.reyes@pat.local"],
]) {
  pat.prepare("INSERT INTO persons (person_id, name, role, email) VALUES (?,?,?,?)").run(`${name}-id`, name, role, email);
}
pat.exec(`CREATE TABLE IF NOT EXISTS objects (object_id TEXT PRIMARY KEY, name TEXT, object_type TEXT, sku TEXT, promotion_status TEXT)`);
pat.prepare("INSERT INTO objects (object_id, name, object_type, sku, promotion_status) VALUES (?,?,?,?,?)").run("itm-scooter", "PAT Scooter S1", "product", "SC-S1-100", "hil_approved");

const wc = documents.workcost;
wc.addWorkCenter({ code: "LASER-01", name: "Laser cut", headcount: 2 });
wc.setRate({ workCenterCode: "LASER-01", validFrom: "2026-01-01", laborRate: "25.00", machineRate: "40.00", overheadRate: "18.00", rateSource: "payroll" });
wc.setRouting({ itemId: "itm-scooter", sequence: 10, workCenterCode: "LASER-01", setupMinutes: "30", machineMinutesPerUnit: "4.0", laborMinutesPerUnit: "2.0", lotSizeDefault: 100 });

intake.grantAuthority({ workCenterCode: "LASER-01", personName: "Lee Park", kind: "reporter" });
intake.grantAuthority({ workCenterCode: "LASER-01", personName: "Tom Reyes", kind: "validator" });

// --- transport helpers ------------------------------------------------------
/**
 * Speak SMTP for real, one command at a time. Driving it as a state machine in a
 * single handler was the bug: the "queued" reply arrived while the handler was
 * still swallowing everything until QUIT.
 */
async function sendMail({ port, from, to = "pat@pat.local", subject, body }) {
  const socket = net.createConnection({ host: "127.0.0.1", port });
  let buffer = "";
  let waiter = null;

  socket.on("data", (chunk) => {
    buffer += chunk.toString();
    if (waiter && waiter.test.test(buffer)) {
      const w = waiter;
      waiter = null;
      w.resolve(buffer);
      buffer = "";
    }
  });

  const expect = (pattern) =>
    new Promise((resolve, reject) => {
      const test = pattern instanceof RegExp ? pattern : new RegExp(pattern);
      if (test.test(buffer)) { const out = buffer; buffer = ""; return resolve(out); }
      waiter = { test, resolve };
      setTimeout(() => waiter && waiter.test === test && reject(new Error("SMTP timeout waiting " + test)), 2000);
    });

  const send = (line) => socket.write(line + "\r\n");
  const transact = async () => {
    await expect(/^220/);
    send("EHLO test");
    await expect(/250 HELP/);
    send(`MAIL FROM:<${from}>`);
    await expect(/^250/);
    send(`RCPT TO:<${to}>`);
    await expect(/^250/);
    send("DATA");
    await expect(/^354/);
    const raw = [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      `Message-ID: <${Date.now()}-${Math.random().toString(16).slice(2)}@pat.local>`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      body,
    ].join("\r\n");
    socket.write(raw + "\r\n.\r\n");
    const queued = await expect(/^250 2\.0\.0 Ok: queued/m);
    send("QUIT");
    await expect(/^221/);
    socket.end();
    return queued;
  };

  return transact().finally(() => socket.destroy());
}

/** Speak IMAP for real: capability, login, select, fetch, logout. */
function imapSession({ port, user = mail.IMAP_USER, password = mail.IMAP_PASSWORD }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {});
    let out = "";
    socket.on("data", (c) => {
      out += c.toString();
      if (/a5 OK LOGOUT/.test(out)) { socket.end(); resolve(out); }
    });
    socket.on("error", reject);

    setTimeout(() => socket.write("a1 CAPABILITY\r\n"), 30);
    setTimeout(() => socket.write(`a2 LOGIN "${user}" "${password}"\r\n`), 90);
    setTimeout(() => socket.write("a3 SELECT INBOX\r\n"), 150);
    setTimeout(() => socket.write("a4 FETCH 1 (FLAGS RFC822.SIZE ENVELOPE)\r\n"), 210);
    setTimeout(() => socket.write("a5 LOGOUT\r\n"), 290);
    setTimeout(() => { socket.end(); resolve(out); }, 900);
  });
}

const REPORT_BODY = (over = {}) =>
  [
    "Workstation: LASER-01",
    "Date: 2026-11-30",
    "Work order: WO-2026-0142",
    "Item: SC-S1-100",
    "Produced: 100",
    "Scrapped: 2",
    "Machine minutes: 1180",
    "Labour minutes: 2400",
    "Operator: Lee Park",
    ...Object.entries(over).map(([k, v]) => `${k}: ${v}`),
  ].join("\n");

let smtp;
let imap;

test.before(async () => {
  smtp = await mail.startSmtp({ port: 0, host: "127.0.0.1" });
  imap = await mail.startImap({ port: 0, host: "127.0.0.1" });
});

test.after(async () => {
  await smtp.close();
  await imap.close();
});

// --- transport --------------------------------------------------------------
test("SMTP accepts a message for any recipient (catch-all)", async () => {
  await sendMail({ port: smtp.port, from: "lee.park@pat.local", to: "anything@nowhere.local", subject: "Daily report", body: REPORT_BODY() });
  const messages = mail.listMessages();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].from_addr, "lee.park@pat.local");
  assert.equal(messages[0].subject, "Daily report");
  assert.match(messages[0].body_text, /Workstation: LASER-01/);
});

test("IMAP lets a mail client log in, select and read", async () => {
  const out = await imapSession({ port: imap.port });
  assert.match(out, /\* CAPABILITY IMAP4rev1/);
  assert.match(out, /a2 OK LOGIN completed/);
  assert.match(out, /\* 1 EXISTS/, "the message is in the mailbox");
  assert.match(out, /\* 1 FETCH \(.*RFC822.SIZE \d+/);
  assert.match(out, /ENVELOPE \(/);
  assert.match(out, /a5 OK LOGOUT completed/);
});

test("IMAP refuses the old fixed pat/pat credential", async () => {
  const out = await new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: imap.port }, () => socket.write('a1 LOGIN "pat" "wrong"\r\n'));
    let buf = "";
    socket.on("data", (c) => { buf += c.toString(); if (/a1 (OK|NO)/.test(buf)) { socket.end(); resolve(buf); } });
  });
  assert.match(out, /a1 NO \[AUTHENTICATIONFAILED\]/);
});

// --- intake: identity and authority ----------------------------------------
test("an unknown sender is stored but acted on by nobody", async () => {
  const { message_id } = mail.storeMessage(
    ["From: stranger@elsewhere.test", "To: pat@pat.local", "Subject: Invoice", "", "Workstation: LASER-01", "Produced: 1"].join("\r\n")
  );
  const result = await intake.processMessage(message_id);
  assert.equal(result.status, "unknown_sender");
  assert.match(result.reason, /not in the org chart/);
  assert.equal(pat.prepare("SELECT count(*) c FROM mail_reports").get().c, 0, "no report was created");
});

test("a known sender not provisioned for that station is refused", async () => {
  // Sam Okafor is in the org chart but is not a reporter for LASER-01.
  const { message_id } = mail.storeMessage(
    ["From: sam.okafor@pat.local", "To: pat@pat.local", "Subject: report", "", REPORT_BODY()].join("\r\n")
  );
  const result = await intake.processMessage(message_id);
  assert.equal(result.status, "not_authorised");
  assert.match(result.reason, /not provisioned to report on LASER-01/);
  assert.equal(pat.prepare("SELECT count(*) c FROM mail_reports").get().c, 0);
});

test("every decision is logged, refusals included", async () => {
  const decisions = intake.intakeLog({ limit: 10 }).map((d) => d.decision);
  assert.ok(decisions.includes("unknown_sender"), "a stranger is recorded as refused");
  assert.ok(decisions.includes("not_authorised"), "an unprovisioned colleague is recorded as refused");
});

test("a report from an authorised reporter waits for its validator", async () => {
  const { message_id } = mail.storeMessage(
    ["From: lee.park@pat.local", "To: pat@pat.local", "Subject: laser daily", "", REPORT_BODY()].join("\r\n")
  );
  const result = await intake.processMessage(message_id);
  assert.equal(result.status, "pending_validation");
  assert.equal(result.station, "LASER-01");
  assert.deepEqual(result.validator, ["Tom Reyes"], "the org chart names who signs it off");

  // Nothing is booked yet — a claim is not a measurement.
  assert.equal(wc.bookingsFor("WO-2026-0142").length, 0);
});

// --- validation: the gate ---------------------------------------------------
test("only a provisioned validator can accept a report", async () => {
  const report = pat.prepare("SELECT * FROM mail_reports WHERE status = 'pending_validation'").get();
  assert.ok(report);

  // Debug_1 H6: the reporter cannot sign their own report...
  assert.throws(() => intake.validateReport(report.report_id, { validator: "Lee Park" }), (e) => e.code === "SELF_VALIDATION");
  // ...and someone without a validator grant is refused.
  assert.throws(() => intake.validateReport(report.report_id, { validator: "Sam Okafor" }), (e) => e.code === "NOT_A_VALIDATOR");
  assert.throws(() => intake.validateReport(report.report_id, {}), (e) => e.code === "VALIDATOR_REQUIRED");
});

test("acceptance creates the booking and the cost", async () => {
  const report = pat.prepare("SELECT * FROM mail_reports WHERE status = 'pending_validation'").get();
  const accepted = intake.validateReport(report.report_id, { validator: "Tom Reyes", note: "checked against the shift sheet" });

  assert.equal(accepted.status, "validated");
  assert.equal(accepted.validator, "Tom Reyes");
  assert.ok(accepted.booking_id, "a booking now exists");
  assert.equal(accepted.work_order_id, "WO-2026-0142");
  assert.equal(accepted.actual_cost.total_conversion_cost, "3860.67", "the cost of the shift, from measured minutes");

  const bookings = wc.bookingsFor("WO-2026-0142");
  assert.equal(bookings.length, 1, "one booking, not one per email");
  assert.equal(bookings[0].source, "report");
});

test("a rejected report never becomes a booking", async () => {
  const { message_id } = mail.storeMessage(
    ["From: lee.park@pat.local", "To: pat@pat.local", "Subject: bad numbers", "", REPORT_BODY({ Produced: "9999" })].join("\r\n")
  );
  const processed = await intake.processMessage(message_id);
  const rejected = intake.validateReport(processed.report_id, { validator: "Tom Reyes", decision: "rejected", note: "typo" });
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.booking_id, null);
  assert.equal(wc.bookingsFor("WO-2026-0142").length, 1, "still only the accepted booking");
});

// --- summary ----------------------------------------------------------------
test("the daily summary separates validated from awaiting, per station", async () => {
  const { message_id } = mail.storeMessage(
    ["From: lee.park@pat.local", "To: pat@pat.local", "Subject: second shift", "", REPORT_BODY()].join("\r\n")
  );
  await intake.processMessage(message_id);

  const s = intake.summarise({ date: "2026-11-30" });
  const station = s.stations.find((x) => x.work_center === "LASER-01");
  assert.ok(station);
  assert.equal(station.validated, 1, "one accepted report for the day");
  assert.equal(station.pending, 1, "one still awaiting a signature");
  assert.equal(station.rejected, 1, "one was refused");
  assert.ok(station.validators.includes("Tom Reyes"));
  assert.equal(s.awaiting_validation, 1);
  assert.equal(s.complete, false, "the day is not signed off while anything is pending");

  // The plant roll-up prices measured minutes at the day's rates, in the same
  // way the work order does: 1180 machine + 2400 labour at 25/40/18.
  assert.equal(s.plant.machine_cost, "78667", "1180 min × 40/h, in minor units");
  assert.equal(s.plant.labor_cost, "200000", "2400 min × 25/h × 2 people");
  assert.equal(s.plant.overhead_cost, "107400", "(1180+2400) min × 18/h");
  assert.equal(s.plant.total_conversion_cost, "386067");
  assert.deepEqual(s.plant.lines.map((l) => l.work_center), ["LASER-01"]);
});

// --- attachments go through the same harness --------------------------------
test("an attachment becomes a document, credited to the sender", async () => {
  const boundary = "pat-boundary";
  const pdf = require("fs").readFileSync(require("path").join(__dirname, "fixtures", "invoice-clean.pdf"));
  const raw = Buffer.concat([
    Buffer.from(
      `From: tom.reyes@pat.local\r\nTo: pat@pat.local\r\nSubject: invoice\r\n` +
        `Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n` +
        `--${boundary}\r\nContent-Type: text/plain\r\n\r\nsee attached\r\n` +
        `--${boundary}\r\nContent-Disposition: attachment; filename="invoice.pdf"\r\n` +
        `Content-Type: application/pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n`
    ),
    Buffer.from(pdf.toString("base64").replace(/(.{76})/g, "$1\r\n")),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);

  const stored = mail.storeMessage(raw.toString("binary"));
  assert.equal(stored.attachments, 1, "the attachment was parsed");

  const result = await intake.processMessage(stored.message_id);
  assert.equal(result.kind, "document");
  assert.equal(result.status, "queued_for_conversion");
  assert.equal(result.document_ids.length, 1);

  const attachment = mail.attachmentsFor(stored.message_id)[0];
  assert.equal(attachment.document_id, result.document_ids[0], "the mail attachment points at the document");
  assert.equal(mail.getMessage(stored.message_id).classification, "document");

  const doc = pat.prepare("SELECT uploaded_by, source_channel FROM documents WHERE document_id = ?").get(result.document_ids[0]);
  assert.equal(doc.uploaded_by, "mail:Tom Reyes", "the custodian is the sender, not 'api'");
});

test("processing is idempotent: the same message is not booked twice", async () => {
  const { message_id } = mail.storeMessage(
    ["From: lee.park@pat.local", "To: pat@pat.local", "Subject: duplicate", "", REPORT_BODY()].join("\r\n")
  );
  const first = await intake.processMessage(message_id);
  const second = await intake.processMessage(message_id);
  assert.equal(first.status, "pending_validation");
  assert.equal(second.status, "already_processed");
  assert.equal(pat.prepare("SELECT count(*) c FROM mail_reports WHERE message_id = ?").get(message_id).c, 1);
});
