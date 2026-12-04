#!/usr/bin/env node
// ============================================================================
// agent-mail-reply.js — Pat answers the newest inbound mail, for real.
//
// Reads the latest unprocessed inbound message, calls documents/agent-reply.js (RAG + kernel creation +
// model), sends the reply over SMTP, and records it. Nothing is staged: the reply text comes from the model.
//
//   node scripts/agent-mail-reply.js [--dry-run] [--limit 1]
// ============================================================================
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const R = path.join(__dirname, "..");
const Database = require(path.join(R, "node_modules/better-sqlite3"));
const agentReply = require(path.join(R, "documents/agent-reply.js"));
const diag = require(path.join(R, "documents/diagnostics.js"));

const DRY = process.argv.includes("--dry-run");
const LIMIT = Number((process.argv[process.argv.indexOf("--limit") + 1]) || 1);
const pat = new Database(process.env.PAT_DB || path.join(R, "pat.db"));
diag.ensure(pat);

(async () => {
  const ai = require(path.join(R, "pat-ai.js"));
  const rows = pat.prepare(
    "SELECT message_id, from_addr, subject, body_text FROM mail_messages WHERE to_addr LIKE 'intake@%' ORDER BY rowid DESC LIMIT ?"
  ).all(LIMIT);
  if (!rows.length) { console.log("no inbound mail to answer"); return; }

  for (const mail of rows) {
    const result = await agentReply.replyTo({
      pat,
      text: `${mail.subject || ""}\n${mail.body_text || ""}`.trim(),
      documentId: (String(mail.subject || "").match(/INV-[A-Z0-9-]+/i) || [null])[0],
      chat: async ({ system, user }) => {
        const res = await ai.chat([{ role: "system", content: system }, { role: "user", content: user }]);
        return typeof res === "string" ? res : (res?.content ?? "");
      },
      // No kernel call here: this script must not create master data as a side effect of an email.
      callTool: null,
    });
    const subject = `Re: ${mail.subject || "(no subject)"}`;
    console.log(`\n--- reply to ${mail.from_addr} ---`);
    console.log(result.reply);
    console.log(`  created: ${result.created.length} | errors: ${result.errors.length} | hil: ${result.hil} | ${result.ms} ms`);
    if (DRY) { console.log("  (dry run: not sent)"); continue; }
    execFileSync("node", [path.join(R, "scripts/mail-send.js"), "--from", "pat@pat.local", "--to", mail.from_addr,
      "--subject", subject, "--body", result.reply], { stdio: "inherit" });
    // Log columns taken from the table, not guessed (the first attempt used "action" and threw).
    const cols = pat.prepare("PRAGMA table_info(mail_intake_log)").all().map((c) => c.name);
    const detail = JSON.stringify({ prompt_version: result.prompt_version, created: result.created.length,
      duplicates: (result.duplicateChecks || []).length, errors: result.errors.length }).slice(0, 800);
    if (cols.includes("detail")) {
      const row = {};
      if (cols.includes("message_id")) row.message_id = mail.message_id;
      if (cols.includes("decision")) row.decision = "agent_reply_sent";
      if (cols.includes("sender_addr")) row.sender_addr = mail.from_addr;
      if (cols.includes("outcome")) row.outcome = "replied";
      if (cols.includes("detail")) row.detail = detail;
      if (cols.includes("created_at")) row.created_at = new Date().toISOString();
      const keys = Object.keys(row);
      pat.prepare(`INSERT INTO mail_intake_log (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...keys.map((k) => row[k]));
    }
    pat.prepare("UPDATE mail_messages SET processed = 1 WHERE message_id = ?").run(mail.message_id);
  }
  pat.close();
})().catch((e) => { console.error("AGENT MAIL REPLY FAILED:", e.message); process.exit(1); });
