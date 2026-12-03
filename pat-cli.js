#!/usr/bin/env node
// ============================================================================
// Pat CLI — one copilot pane per persona
// Each terminal in the copilots tab runs this with --name, --role, --dept.
// All 8 instances share the same backend at localhost:4000.
// ============================================================================

const readline = require("readline");
const { createInterface } = readline;

// --- Config ----------------------------------------------------------------

const API = process.env.PAT_URL || `http://127.0.0.1:${process.env.PORT || 4000}`;

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === "--name") args.name = process.argv[++i];
  else if (a === "--title") args.title = process.argv[++i];
  else if (a === "--dept") args.dept = process.argv[++i];
  else if (a.startsWith("--help") || a === "-h") { printHelp(); process.exit(0); }
}

if (!args.name) {
  console.error("Usage: node pat-cli.js --name \"Persona\" --title \"Role\" --dept \"Dept\"");
  console.error("       node pat-cli.js --help");
  process.exit(1);
}

const NAME = args.name;
const TITLE = args.title || "Staff";
const DEPT = args.dept || "Unassigned";

// --- Helpers ---------------------------------------------------------------

// Session token, obtained once at start-up (Debug_1 K1/K3). Without a credential the
// pane cannot act as its persona at all — which is the point: the name on the pane is
// no longer the proof of who is typing.
let SESSION_TOKEN = null;

async function signIn() {
  const pin = process.env.PAT_PIN || args.pin || null;
  if (!pin) {
    throw new Error(
      `no PIN for ${NAME}. Start the pane with PAT_PIN set, or run: node scripts/set-credential.js --name "${NAME}"`
    );
  }
  const res = await fetch(`${API}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: NAME, pin }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`sign-in failed: ${body.error || res.status}`);
  SESSION_TOKEN = body.token;
  return body.person;
}

async function api(method, path, body) {
  const headers = { "Content-Type": "application/json" };
  if (SESSION_TOKEN) headers.Authorization = `Bearer ${SESSION_TOKEN}`;
  const opts = { method, headers };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${API}${path}`, opts);
  if (res.status === 401) {
    throw new Error("session expired — restart the pane to sign in again");
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

function fmtTime(d) {
  if (!d) return "";
  const t = new Date(d);
  return t.toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function fmtMoney(n) {
  if (n === 0 || n == null) return "—";
  return Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// --- Commands  -------------------------------------------------------------

const COMMANDS = {
  inbox: "Check my messages",
  send: `send <person> <message>  — Send a message to someone`,
  skills: "Browse skill library",
  workflows: "Show my active workflows",
  tasks: "Show my open followup tasks",
  paste: "paste <multi-line BOM/text> — then . to submit as one message",
  start: `start <skill-name>  — Kick off a workflow from a skill`,
  post: `post <type>  — Create an operation (stock_movement, journal_entry, order, invoice, party, item)`,
  approve: `approve <thing>  — Sign off a pending item or skill proposal`,
  chat: `chat <text>  — Talk to Pat (stores in my conversation history)`,
  history: "Show my conversation history",
  whoami: "Show my profile",
  help: "Show this menu",
  exit: "Exit",
};

function printHelp() {
  console.log("\n  Pat Copilot CLI — connect to the shared backend");
  console.log("  Usage: node pat-cli.js --name \"Name\" --title \"Role\" --dept \"Dept\"\n");
  for (const [cmd, desc] of Object.entries(COMMANDS)) {
    console.log(`    ${cmd.padEnd(12)} ${desc}`);
  }
  console.log("");
}

async function cmdHelp() {
  printHelp();
}

async function cmdInbox() {
  try {
    const msgs = await api("GET", `/api/pat/messages?to_role=${encodeURIComponent(NAME)}&status=unread`);
    if (!msgs || !msgs.length) {
      console.log("  📭 Inbox empty");
      return;
    }
    console.log(`  📬 ${msgs.length} unread message${msgs.length > 1 ? "s" : ""}:`);
    for (const m of msgs) {
      console.log(`     [${m.message_id.slice(0, 8)}] ${fmtTime(m.created_at)}  from: ${m.from_role}`);
      if (m.subject) console.log(`          subject: ${m.subject}`);
      if (m.body) {
        // Show the full body with proper line indentation
        const lines = String(m.body).split("\n");
        console.log("          body:");
        for (const line of lines) console.log("            " + line);
      }
      await api("PATCH", `/api/pat/messages/${m.message_id}/read`);
    }
  } catch (e) {
    console.log(`  ⚠️  ${e.message}`);
  }
}

async function cmdSend(parts) {
  const p = parts.map((x) => String(x).toLowerCase());
  let to = null;
  let bodyParts = [];

  // "send to <person> <msg>"  |  "send inquiry to <person> <msg>"  |  "send <person> <msg>"
  if (parts[0] && p[0] === "to") {
    to = parts[1]; bodyParts = parts.slice(2);
  } else if (parts[1] && p[1] === "to") {
    to = parts[2]; bodyParts = parts.slice(3);
  } else {
    to = parts[0]; bodyParts = parts.slice(1);
  }

  if (!to) {
    console.log("  Usage: send <person> <message>  |  send to <person> <message>");
    return;
  }
  const body = bodyParts.join(" ");
  if (!body) {
    console.log("  Usage: send <person> <message>");
    return;
  }

  to = await resolveRecipient(to);
  try {
    const result = await api("POST", "/api/pat/messages", {
      from_role: NAME,
      to_role: to,
      subject: `From ${NAME}`,
      body,
    });
    console.log(`  ✅ Message sent to ${to} [${result.message_id.slice(0, 8)}]`);
  } catch (e) {
    console.log(`  ⚠️  ${e.message}`);
  }
}

/** Fuzzy-match a recipient to a known party or persona name. */
async function resolveRecipient(input) {
  try {
    const candidates = [];
    const parties = await api("GET", "/api/parties");
    if (Array.isArray(parties)) parties.forEach((p) => p.name && candidates.push(p.name));
    ["Alex Morgan", "Jane Lee", "Tom Reyes", "Priya Nair", "Sam Okafor", "Lee Park", "Ink", "Pip", "Max Welhoner"].forEach((n) => candidates.push(n));
    const q = String(input).toLowerCase();
    const exact = candidates.find((c) => c.toLowerCase() === q);
    if (exact) return exact;
    const partial = candidates.find((c) => c.toLowerCase().includes(q) || q.includes(c.toLowerCase()));
    if (partial) return partial;
  } catch {}
  return input;
}

async function cmdSkills() {
  try {
    const skills = await api("GET", "/api/pat/skills");
    if (!skills || !skills.length) {
      console.log("  📋 No skills in library yet");
      return;
    }
    console.log(`  📋 ${skills.length} skill${skills.length > 1 ? "s" : ""}:`);
    for (const s of skills) {
      const steps = JSON.parse(s.steps || "[]");
      console.log(`     ${s.name}  v${s.version} [${s.status}]  ${steps.length} step${steps.length > 1 ? "s" : ""}`);
      if (s.description) console.log(`        ${s.description}`);
    }
  } catch (e) {
    console.log(`  ⚠️  ${e.message}`);
  }
}

async function cmdWorkflows() {
  try {
    const wfs = await api("GET", `/api/pat/workflows?assigned_to=${encodeURIComponent(NAME)}`);
    if (!wfs || !wfs.length) {
      console.log("  🔄 No active workflows assigned to me");
      return;
    }
    console.log(`  🔄 ${wfs.length} workflow${wfs.length > 1 ? "s" : ""}:`);
    for (const w of wfs) {
      const ctx = JSON.parse(w.context || "{}");
      console.log(`     [${w.instance_id.slice(0, 8)}] step ${w.current_step}/${w.total_steps}  status: ${w.status}`);
      if (ctx.po_ref) console.log(`        PO: ${ctx.po_ref}`);
    }
  } catch (e) {
    console.log(`  ⚠️  ${e.message}`);
  }
}

async function cmdTasks() {
  try {
    const [byName, byTitle] = await Promise.all([
      api("GET", `/api/followups?role=${encodeURIComponent(NAME)}&status=open`),
      api("GET", `/api/followups?role=${encodeURIComponent(TITLE)}&status=open`),
    ]);
    const seen = new Set();
    const tasks = [...(byName || []), ...(byTitle || [])].filter((f) => {
      if (seen.has(f.followup_id)) return false;
      seen.add(f.followup_id); return true;
    });
    if (!tasks.length) { console.log("  ✅ No open tasks"); return; }
    console.log(`  📋 ${tasks.length} open task${tasks.length > 1 ? "s" : ""}:`);
    for (const f of tasks) {
      const due = f.due_date ? new Date(f.due_date).toLocaleDateString() : "no due date";
      console.log(`     [${f.followup_id.slice(0, 8)}] ${f.task_type.replaceAll("_", " ")} — due ${due}`);
      if (f.description) console.log(`          ${String(f.description).slice(0, 140)}`);
    }
  } catch (e) {
    console.log(`  ⚠️  ${e.message}`);
  }
}

async function cmdStart(skillName) {
  if (!skillName) {
    console.log("  Usage: start <skill-name>");
    return;
  }
  try {
    const skills = await api("GET", "/api/pat/skills");
    const match = skills.find((s) => s.name.toLowerCase().includes(skillName.toLowerCase()));
    if (!match) {
      // Not a recognized skill name — pass to Pat as natural language
      return cmdChat("start " + skillName);
    }
    const wf = await api("POST", "/api/pat/workflows", { skill_id: match.skill_id, context: { started_by: NAME } });
    console.log(`  🚀 Started workflow [${wf.instance_id.slice(0, 8)}] — ${match.name}`);
    console.log(`     Step 1 assigned to: ${wf.assigned_to || "unassigned"}`);
  } catch (e) {
    console.log(`  ⚠️  ${e.message}`);
  }
}

async function cmdPost(opType, ...rest) {
  const MAP = {
    stock_movement: { operation_type: "stock_movement", movement_type: "receipt", context: "purchase" },
    journal_entry: { operation_type: "journal_entry", entry_type: "manual" },
    order: { operation_type: "order", direction: "purchase" },
    invoice: { operation_type: "invoice", direction: "payable" },
    party: { operation_type: "party" },
  };
  const tmpl = MAP[opType];
  if (!tmpl) {
    console.log("  Usage: post <type>  (stock_movement | journal_entry | order | invoice | party | item)");
    return;
  }
  console.log(`  ✍️  Posting ${opType} as ${NAME}`);
  console.log("     (Quick-post with defaults — full interactive mode coming)");
  try {
    const payload = { ...tmpl, created_by: NAME, status: "posted", tags: { department: DEPT } };
    if (payload.movement_type) {
      payload.item_id = rest[0] || "item-uuid-here";
      payload.quantity = Number(rest[1]) || 100;
      payload.warehouse_id = rest[2] || "wh-uuid-here";
    }
    const result = await api("POST", "/api/operations", payload);
    console.log(`  ✅ ${opType} created [${Object.values(result)[0]?.slice(0, 8) || "ok"}]`);
  } catch (e) {
    console.log(`  ⚠️  ${e.message}`);
  }
}

async function cmdApprove(item) {
  if (!item) {
    console.log("  Usage: approve <skill-name | op-id>");
    return;
  }
  try {
    // Try skill first
    const skills = await api("GET", "/api/pat/skills?status=proposed");
    const skill = skills.find((s) => s.name.toLowerCase().includes(item.toLowerCase()));
    if (skill) {
      await api("PATCH", `/api/pat/skills/${skill.skill_id}`, { status: "approved", approved_by: NAME });
      console.log(`  ✅ Skill "${skill.name}" approved by ${NAME}`);
      return;
    }
    console.log(`  ❌ Nothing found to approve matching "${item}"`);
  } catch (e) {
    console.log(`  ⚠️  ${e.message}`);
  }
}

async function cmdChat(text) {
  if (!text) {
    console.log("  Usage: chat <your message>");
    return;
  }
  try {
    // Find or create a conversation for this persona
    let convs = await api("GET", `/api/pat/conversations?persona_role=${encodeURIComponent(NAME)}`);
    let conv;
    if (convs && convs.length) {
      conv = convs[0];
    } else {
      conv = await api("POST", "/api/pat/conversations", { persona_role: NAME, persona_name: NAME, thread_label: "General" });
    }

    // Show a brief thinking indicator
    console.log("  💭 Pat is thinking...");

    // Call the AI endpoint
    const result = await api("POST", "/api/pat/chat", {
      persona: { name: NAME, title: TITLE, dept: DEPT },
      message: text,
      conversation_id: conv.conversation_id,
    });

    // Display the reply
    console.log(`\n  ${result.reply}\n`);
  } catch (e) {
    console.log(`  ⚠️  ${e.message}`);
  }
}

async function cmdHistory() {
  try {
    const convs = await api("GET", `/api/pat/conversations?persona_role=${encodeURIComponent(NAME)}`);
    if (!convs || !convs.length) {
      console.log("  📝 No conversation history");
      return;
    }
    for (const c of convs) {
      const msgs = JSON.parse(c.messages || "[]");
      console.log(`  📝 Thread: ${c.thread_label || "General"}  (${msgs.length} messages)`);
      for (const m of msgs.slice(-5)) {  // last 5
        console.log(`     ${m.role}: ${m.content.slice(0, 120)}`);
      }
    }
  } catch (e) {
    console.log(`  ⚠️  ${e.message}`);
  }
}

async function cmdWhoami() {
  console.log(`  ${NAME}`);
  console.log(`  ${TITLE}`);
  console.log(`  ${DEPT}`);
}

/** Check for unread messages + open tasks and print a notification line
 *  (deduped so it only pings once per new item, not every poll). */
const announcedMessages = new Set();
let announcedTasks = 0;
async function checkNotifications() {
  try {
    const [msgs, tasks] = await Promise.all([
      api("GET", `/api/pat/messages?to_role=${encodeURIComponent(NAME)}&status=unread`),
      api("GET", `/api/followups?role=${encodeURIComponent(NAME)}&status=open`),
    ]);
    const fresh = (msgs || []).filter((m) => !announcedMessages.has(m.message_id));
    if (fresh.length) {
      console.log(`  \x1b[33m📬 ${fresh.length} new message${fresh.length > 1 ? "s" : ""} — type inbox to read\x1b[0m`);
      fresh.forEach((m) => announcedMessages.add(m.message_id));
    }
    const openTasks = (tasks || []).length;
    if (openTasks > announcedTasks) {
      console.log(`  \x1b[33m📋 ${openTasks} open task${openTasks > 1 ? "s" : ""} — type tasks to view\x1b[0m`);
      announcedTasks = openTasks;
    }
  } catch {}
}

// --- Main loop ------------------------------------------------------------

async function main() {
  console.log(`\n  ╔══════════════════════════════════════════╗`);
  console.log(`  ║     Pat Copilot — ${NAME.padEnd(20)} ║`);
  console.log(`  ║     ${(TITLE + " · " + DEPT).padEnd(37)}║`);
  console.log(`  ╚══════════════════════════════════════════╝`);
  // Sign in before anything else: identity is a session, not the pane title.
  try {
    const who = await signIn();
    console.log(`  signed in as ${who.name} (${who.role || "no role"})\n`);
  } catch (err) {
    console.error(`\n  ✗ ${err.message}\n`);
    process.exit(1);
  }
  console.log(`  Type help for commands\n`);

  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: `\x1b[36m[${NAME}]\x1b[0m > ` });
  rl.prompt();

  // Background poll: ping this pane when new messages arrive, even while idle.
  const poller = setInterval(checkNotifications, 10000);
  poller.unref?.();
  rl.on("close", () => clearInterval(poller));

  let pasteBuffer = null; // explicit multi-line paste mode
  let chatBuffer = [];    // debounced natural-language buffer (auto-groups pastes)
  let chatTimer = null;
  const KNOWN_CMDS = new Set(["inbox","i","send","s","skills","sk","workflows","wf","tasks","todo","followups","t","start","st","post","p","approve","ap","chat","c","history","h","whoami","w","paste","bom","m","help","?","exit","quit","q"]);

  function flushChat() {
    if (!chatBuffer.length) return;
    const text = chatBuffer.join("\n").trim();
    chatBuffer = [];
    if (text) {
      cmdChat(text).catch((e) => console.log(`  ⚠️  ${e.message}`)).finally(() => rl.prompt());
    }
  }

  rl.on("line", async (line) => {
    // Explicit multi-line paste mode: buffer until "." or "done".
    if (pasteBuffer !== null) {
      if (line.trim() === "." || line.trim() === "done") {
        const text = pasteBuffer.join("\n").trim();
        pasteBuffer = null;
        if (text) {
          console.log(`  (submitting ${text.split("\n").length} line(s) as one message)`);
          await cmdChat(text);
        } else {
          console.log("  (cancelled — nothing to submit)");
        }
      } else {
        pasteBuffer.push(line);
      }
      rl.prompt();
      return;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      // Ignore empty lines (they're formatting) — the debounce auto-submits the paste.
      rl.prompt();
      return;
    }

    const parts = trimmed.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const rest = parts.slice(1);

    if (KNOWN_CMDS.has(cmd)) {
      // A known command runs immediately; flush any pending chat first.
      flushChat();
      try {
        switch (cmd) {
          case "inbox": case "i": await cmdInbox(); break;
          case "send": case "s": await cmdSend(rest); break;
          case "skills": case "sk": await cmdSkills(); break;
          case "workflows": case "wf": await cmdWorkflows(); break;
          case "tasks": case "todo": case "followups": case "t": await cmdTasks(); break;
          case "start": case "st": await cmdStart(rest.join(" ")); break;
          case "post": case "p": await cmdPost(rest[0], ...rest.slice(1)); break;
          case "approve": case "ap": await cmdApprove(rest.join(" ")); break;
          case "chat": case "c": await cmdChat(rest.join(" ")); break;
          case "history": case "h": await cmdHistory(); break;
          case "whoami": case "w": cmdWhoami(); break;
          case "paste": case "bom": case "m": {
            pasteBuffer = [];
            console.log("  Paste your multi-line BOM/text now, then type . on its own line to submit:");
            break;
          }
          case "help": case "?": await cmdHelp(); break;
          case "exit": case "quit": case "q": rl.close(); process.exit(0); break;
        }
      } catch (e) {
        console.log(`  ⚠️  ${e.message}`);
      }
      await checkNotifications();
      rl.prompt();
      return;
    }

    // Natural language → debounce so a rapid multi-line paste groups into ONE message.
    chatBuffer.push(trimmed);
    clearTimeout(chatTimer);
    chatTimer = setTimeout(flushChat, 400);
    rl.prompt();
  });

  rl.on("close", () => {
    console.log(`\n  👋 ${NAME} disconnected`);
    process.exit(0);
  });
}

main().catch(console.error);