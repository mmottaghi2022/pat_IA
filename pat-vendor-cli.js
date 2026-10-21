#!/usr/bin/env node
// Pat Vendor CLI — lightweight inbox for external companies
// Usage: node pat-vendor-cli.js --name "Bosch Inc"
const args = {};
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--name") args.name = process.argv[++i];
}
const NAME = args.name || "Vendor";

const readline = require("readline").createInterface({
  input: process.stdin, output: process.stdout,
  prompt: `\x1b[36m[${NAME}]\x1b[0m > `
});
const API = "http://localhost:4000";

async function api(method, path, body) {
  const opts = { method, headers: { "Content-Type": "application/json" } };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${API}${path}`, opts);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "HTTP ${res.status}");
  return res.status === 204 ? null : res.json();
}

console.log(`\n  ╔══════════════════════════════════╗`);
console.log(`  ║  ${NAME.padEnd(33)}║`);
console.log(`  ╚══════════════════════════════════╝`);
console.log(`  inbox  — check messages from customers`);
console.log(`  reply <id> <text> — respond to a message`);
console.log(`  send <person> <text> — message a specific person`);
console.log(`  pi <to> <item> <qty> <unit_price> <terms...> — issue a Proforma Invoice`);
console.log(`  quotes — list all quote requests`);
console.log(`  help\n`);

readline.prompt();

readline.on("line", async (line) => {
  const parts = line.trim().split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const rest = parts.slice(1);

  try {
    if (cmd === "inbox" || cmd === "i") {
      const msgs = await api("GET", `/api/pat/messages?to_role=${encodeURIComponent(NAME)}&status=unread`);
      if (!msgs?.length) { console.log("  📭 No messages"); readline.prompt(); return; }
      console.log(`  📬 ${msgs.length} message${msgs.length > 1 ? "s" : ""}:`);
      for (const m of msgs) {
        console.log(`     [${m.message_id.slice(0, 8)}] from: ${m.from_role}`);
        if (m.subject) console.log(`          subject: ${m.subject}`);
        for (const line of String(m.body || "").split("\n")) console.log("            " + line);
        await api("PATCH", `/api/pat/messages/${m.message_id}/read`);
      }
    } else if (cmd === "reply" && rest.length >= 2) {
      const msgId = rest[0];
      const text = rest.slice(1).join(" ");
      const original = await api("GET", `/api/pat/messages`);
      const orig = original?.find(m => m.message_id.startsWith(msgId));
      if (!orig) { console.log("  ❌ Message not found"); readline.prompt(); return; }
      await api("POST", "/api/pat/messages", {
        from_role: NAME, to_role: orig.from_role,
        subject: `Re: ${orig.subject || "inquiry"}`, body: text
      });
      console.log(`  ✅ Reply sent to ${orig.from_role}`);
    } else if (cmd === "send" && rest.length >= 2) {
      const to = rest[0];
      const text = rest.slice(1).join(" ");
      await api("POST", "/api/pat/messages", { from_role: NAME, to_role: to, subject: `From ${NAME}`, body: text });
      console.log(`  ✅ Sent to ${to}`);
    } else if (cmd === "pi" && rest.length >= 4) {
      // pi <to> <item> <qty> <unit_price> <terms...>
      const to = rest[0];
      const item = rest[1];
      const qty = Number(rest[2]);
      const price = Number(rest[3]);
      const terms = rest.slice(4).join(" ");
      if (!qty || !price) { console.log("  ❌ qty and unit_price must be numbers"); readline.prompt(); return; }
      const total = qty * price;
      await api("POST", "/api/operations", {
        operation_type: "proforma_invoice", direction: "payable",
        party_name: NAME, item, quantity: qty, unit_price: price, total_amount: total,
        currency: "USD", payment_terms: terms || null,
        source_ref: "PI-" + Date.now().toString(36).toUpperCase(),
        tags: { vendor: NAME, proforma: true },
        created_by: NAME, status: "posted",
        next_move: { expected_operation_type: "order", trigger: "awaiting_external", note: "Awaiting buyer confirmation to issue PO" },
      });
      await api("POST", "/api/pat/messages", {
        from_role: NAME, to_role: to,
        subject: `Proforma Invoice: ${item} × ${qty}`,
        body: `PI for ${item} × ${qty} @ ${price} USD = ${total} USD. Terms: ${terms || "TBD"}. Please confirm to proceed to purchase order.`,
      });
      console.log(`  ✅ PI issued to ${to} — total ${total} USD`);
    } else if (cmd === "quotes" || cmd === "q") {
      const msgs = await api("GET", `/api/pat/messages?to_role=${encodeURIComponent(NAME)}`);
      const quotes = msgs?.filter(m => (m.body || "").toLowerCase().includes("quote")) || [];
      if (!quotes.length) { console.log("  📋 No quote requests"); readline.prompt(); return; }
      console.log(`  📋 ${quotes.length} quote request${quotes.length > 1 ? "s" : ""}:`);
      for (const q of quotes) {
        console.log(`     [${q.message_id.slice(0, 8)}] ${(q.body || "").slice(0, 150)}`);
      }
    } else if (cmd === "help" || cmd === "?") {
      console.log("  inbox    — check messages");
      console.log("  reply <id> <text>  — respond to a message");
      console.log("  send <person> <text>  — message a specific person");
      console.log("  pi <to> <item> <qty> <unit_price> <terms...>  — issue a Proforma Invoice");
      console.log("  quotes   — list quote requests");
      console.log("  exit     — quit");
    } else if (cmd === "exit" || cmd === "q") {
      console.log(`  👋 ${NAME} disconnected`);
      process.exit(0);
    } else {
      // Natural language — auto-reply to the last sender
      const lastMsg = await api("GET", `/api/pat/messages?to_role=${encodeURIComponent(NAME)}`);
      const sender = lastMsg?.[0]?.from_role;
      if (sender) {
        await api("POST", "/api/pat/messages", {
          from_role: NAME, to_role: sender,
          subject: "Re: " + (lastMsg[0].subject || "inquiry"),
          body: line.trim()
        });
        console.log(`  ✅ Reply sent to ${sender}`);
      } else {
        console.log("  ❌ No one has messaged me yet");
      }
    }
  } catch (e) {
    console.log(`  ⚠️  ${e.message}`);
  }
  readline.prompt();
});

readline.on("close", () => process.exit(0));