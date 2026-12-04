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
    pat.prepare("INSERT INTO mail_intake_log (message_id, action, detail, created_at) VALUES (?,?,?,datetime('now'))")
      .run(mail.message_id, "agent_reply_sent", JSON.stringify({ prompt_version: result.prompt_version, errors: result.errors.length }).slice(0, 800));
    pat.prepare("UPDATE mail_messages SET processed = 1 WHERE message_id = ?").run(mail.message_id);
  }
  pat.close();
})().catch((e) => { console.error("AGENT MAIL REPLY FAILED:", e.message); process.exit(1); });
