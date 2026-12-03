#!/usr/bin/env node
// ============================================================================
// set-credential — give a person a PIN, or revoke it.
//
//   node scripts/set-credential.js --name "Priya Nair" --pin 1234
//   node scripts/set-credential.js --name "Priya Nair" --pin 1234 --dev   (marks it as dev-provisioned)
//   node scripts/set-credential.js --list
//
// Why a PIN at all: Debug_1 K3 was that identity came from a name in the request, so
// knowing a seeded person's name was the same as being them. A credential is the
// smallest thing that makes "who is asking" a claim someone has to prove. It is a
// local single-machine deployment, so a PIN plus scrypt plus a login lockout is the
// proportionate control — not a password policy.
//
// The PIN is read from the argument, from PAT_PIN, or from stdin (prompted, not echoed).
// ============================================================================

const path = require("path");
const readline = require("readline");

const ROOT = path.join(__dirname, "..");
const Database = require(path.join(ROOT, "node_modules", "better-sqlite3"));
const DB_PATH = process.env.PAT_DB || path.join(ROOT, "pat.db");

const { runMigrations } = require(path.join(ROOT, "migrations"));
const config = require(path.join(ROOT, "documents", "config"));
const session = require(path.join(ROOT, "kernel", "session"));

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}
const flag = (name) => process.argv.includes(`--${name}`);

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const onData = (char) => {
      // Suppress echo for the duration of the prompt.
      if (["\n", "\r", "\u0004"].includes(char.toString())) return;
      readline.moveCursor(process.stdout, -1, 0);
      readline.clearLine(process.stdout, 1);
    };
    process.stdin.on("data", onData);
    rl.question(question, (answer) => {
      process.stdin.off("data", onData);
      rl.close();
      resolve(answer);
    });
  });
}

(async () => {
  const db = new Database(DB_PATH);
  db.pragma("foreign_keys = ON");
  config.configure({ pat: db });
  runMigrations(db);

  if (flag("list")) {
    const rows = db
      .prepare("SELECT name, role, credential_hash IS NOT NULL AS has_credential, credential_updated_at FROM persons ORDER BY name")
      .all();
    console.log(`${"person".padEnd(16)} ${"role".padEnd(14)} credential`);
    for (const r of rows) {
      console.log(`${r.name.padEnd(16)} ${String(r.role || "—").padEnd(14)} ${r.has_credential ? "set " + (r.credential_updated_at || "") : "—"}`);
    }
    return;
  }

  const name = arg("name") || process.env.PAT_NAME;
  let pin = arg("pin") || process.env.PAT_PIN || null;
  const revoke = flag("revoke");
  const create = flag("create");
  const role = arg("role") || null;

  if (!name) {
    console.error("usage: set-credential.js --name <person> (--pin <pin> | --revoke | --list)");
    process.exit(2);
  }

  let person = db.prepare("SELECT name, role FROM persons WHERE lower(name) = lower(?)").get(name);
  if (!person) {
    if (!create) {
      console.error(`no person named "${name}". Known: ` + db.prepare("SELECT name FROM persons ORDER BY name").all().map((r) => r.name).join(", "));
      console.error(`To create an operator account: --create --role <role>  (roles: ceo, finance, accounting, operations, warehouse, production, procurement, hil, vendor)`);
      process.exit(1);
    }
    // `admin` is a role with NO implicit scopes: it only holds what KERNEL_SCOPE_GRANTS
    // gives it. That keeps elevation explicit and auditable instead of a wildcard.
    const ROLE_SET = ["ceo", "finance", "accounting", "operations", "warehouse", "production", "procurement", "hil", "vendor", "admin"];
    if (!role || !ROLE_SET.includes(role)) {
      console.error(`--create needs --role, one of: ${ROLE_SET.join(", ")}`);
      process.exit(2);
    }
    db.prepare("INSERT INTO persons (person_id, name, role, key_algorithm, key_status) VALUES (?,?,?,'ed25519','active')").run(
      "person-" + require("crypto").randomUUID(),
      name,
      role
    );
    person = { name, role };
    console.log(`created person ${name} with role ${role}`);
  }

  if (revoke) {
    db.prepare("UPDATE persons SET credential_hash = NULL, credential_updated_at = ? WHERE lower(name) = lower(?)").run(
      new Date().toISOString().replace("T", " ").slice(0, 19),
      name
    );
    db.prepare("UPDATE sessions SET revoked_at = datetime('now') WHERE lower(person_name) = lower(?) AND revoked_at IS NULL").run(name);
    console.log(`credential revoked for ${person.name} · existing sessions invalidated`);
    return;
  }

  if (!pin) {
    pin = await askHidden(`PIN for ${person.name}: `);
    const again = await askHidden("repeat: ");
    if (pin !== again) {
      console.error("the two PINs differ");
      process.exit(1);
    }
  }

  try {
    const r = session.setCredential(person.name, pin);
    const origin = flag("dev") ? " (development credential)" : "";
    console.log(`credential set for ${r.person}${origin} · existing sessions invalidated`);
  } catch (err) {
    console.error(err.message);
    process.exit(err.code === "UNKNOWN_PERSON" ? 1 : 2);
  }
})();
