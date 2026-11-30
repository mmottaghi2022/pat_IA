#!/usr/bin/env node
// ============================================================================
// mail-send — put a message on the local SMTP server, as a person.
//
//   node scripts/mail-send.js --from lee.park@pat.local --subject "shift report" \
//        --body-file /tmp/report.txt
//
//   node scripts/mail-send.js --from lee.park@pat.local --body "Workstation: LASER-01
//        Date: 2026-11-30
//        Work order: WO-2026-0142
//        Produced: 100 ..."
//
// Any recipient is accepted (catch-all): the address of the receiver carries no
// meaning, which is the point. Use it as a real MTA would be used — a workstation
// cron job, or a mail client pointed at 127.0.0.1:2525.
// ============================================================================

const net = require("net");
const fs = require("fs");

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

const host = arg("host", process.env.PAT_SMTP_HOST || "127.0.0.1");
const port = Number(arg("port", process.env.PAT_SMTP_PORT || 2525));
const from = arg("from");
const to = arg("to", "pat@pat.local");
const subject = arg("subject", "production report");
const body = arg("body", null) ?? (arg("body-file") ? fs.readFileSync(arg("body-file"), "utf8") : null);

if (!from || body === null) {
  console.error("usage: mail-send.js --from <addr> [--to <addr>] [--subject <s>] (--body <text> | --body-file <path>)");
  process.exit(2);
}

const socket = net.createConnection({ host, port });
let buffer = "";
const waiters = [];

socket.on("data", (chunk) => {
  buffer += chunk.toString();
  for (let i = waiters.length - 1; i >= 0; i--) {
    if (waiters[i].pattern.test(buffer)) {
      const w = waiters.splice(i, 1)[0];
      clearTimeout(w.timer);
      buffer = "";
      w.resolve();
    }
  }
});

const step = (command, expect) =>
  new Promise((resolve, reject) => {
    const waiter = { pattern: new RegExp(expect), resolve, timer: null };
    waiter.timer = setTimeout(() => {
      const i = waiters.indexOf(waiter);
      if (i !== -1) waiters.splice(i, 1);
      reject(new Error(`timeout waiting for ${expect}`));
    }, 5000);
    waiters.push(waiter);
    if (command) socket.write(command);
  });

(async () => {
  await step(null, "^220");
  await step("EHLO pat-sender\r\n", "250 HELP");
  await step(`MAIL FROM:<${from}>\r\n`, "^250");
  await step(`RCPT TO:<${to}>\r\n`, "^250");
  await step("DATA\r\n", "^354");

  const raw = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Message-ID: <${Date.now()}@${host}>`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    body,
  ].join("\r\n");

  await step(raw + "\r\n.\r\n", "^250 2\\.0\\.0 Ok: queued");
  await step("QUIT\r\n", "^221");
  socket.end();
  console.log(`sent from ${from} → ${to} (${body.length} bytes)`);
})().catch((err) => {
  console.error("send failed:", err.message);
  socket.destroy();
  process.exit(1);
});
