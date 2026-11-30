#!/usr/bin/env node
// ============================================================================
// seed-org-mail — give the org chart its addresses, and the stations their people.
//
// Idempotent. Run it once after the backend has applied migration 013:
//
//   node scripts/seed-org-mail.js
//
// Design notes:
//   · Addresses are PERSONAL (first.last@pat.local), never per-workstation. The
//     mailbox is a catch-all: the address says who is speaking, the message says
//     what about.
//   · The reporter and the validator on a station must be different people. That
//     is the whole control: the person who claims the numbers does not accept them.
// ============================================================================

const path = require("path");
const Database = require("better-sqlite3");

const DB_PATH = process.env.PAT_DB || path.join(__dirname, "..", "pat.db");
const db = new Database(DB_PATH);
db.pragma("foreign_keys = ON");

const DOMAIN = process.env.PAT_MAIL_DOMAIN || "pat.local";

const emailFor = (name) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, "")
    .trim()
    .split(/\s+/)
    .join(".") + `@${DOMAIN}`;

// The floor as it is actually staffed: one operator covers every station, the
// operations lead signs the day off. Segregation of duties, not a hierarchy.
const AUTHORITY = [
  { station: "LASER-01", reporter: "Lee Park", validator: "Tom Reyes" },
  { station: "ASSY-02", reporter: "Lee Park", validator: "Tom Reyes" },
  { station: "TEST-03", reporter: "Lee Park", validator: "Tom Reyes" },
];

const missing = [];
const assignment = (name, address) => {
  const row = db.prepare("SELECT person_id, email FROM persons WHERE name = ?").get(name);
  if (!row) return missing.push(`person "${name}"`);
  if (row.email === address) return;
  db.prepare("UPDATE persons SET email = ? WHERE person_id = ?").run(address, row.person_id);
  console.log(`  ${name.padEnd(12)} → ${address}`);
};

console.log(`persons in ${path.basename(DB_PATH)}:`);
for (const { name } of db.prepare("SELECT name FROM persons ORDER BY name").all()) {
  assignment(name, emailFor(name));
}

let grants = 0;
for (const a of AUTHORITY) {
  const center = db.prepare("SELECT code FROM work_centers WHERE code = ?").get(a.station);
  if (!center) {
    missing.push(`work center "${a.station}"`);
    continue;
  }
  if (a.reporter === a.validator) {
    missing.push(`${a.station}: reporter and validator are the same person`);
    continue;
  }
  for (const [person, kind] of [
    [a.reporter, "reporter"],
    [a.validator, "validator"],
  ]) {
    const before = db
      .prepare("SELECT 1 FROM work_center_authority WHERE work_center_code = ? AND person_name = ? AND kind = ?")
      .get(a.station, person, kind);
    if (before) continue;
    db.prepare("INSERT INTO work_center_authority (work_center_code, person_name, kind, created_by) VALUES (?,?,?,?)").run(
      a.station,
      person,
      kind,
      "seed-org-mail"
    );
    console.log(`  ${a.station.padEnd(9)} ${kind.padEnd(9)} ${person}`);
    grants++;
  }
}

const chart = db
  .prepare(
    `SELECT work_center_code, group_concat(CASE kind WHEN 'reporter' THEN person_name END) reporters,
            group_concat(CASE kind WHEN 'validator' THEN person_name END) validators
       FROM work_center_authority GROUP BY work_center_code ORDER BY work_center_code`
  )
  .all();

console.log(`\norg chart for reporting (${grants} new grant${grants === 1 ? "" : "s"}):`);
for (const c of chart) console.log(`  ${c.work_center_code.padEnd(9)} reporters: ${c.reporters || "—"} · validators: ${c.validators || "—"}`);

if (missing.length) {
  console.error("\nnot seeded (does this database have the M7 schema?):");
  for (const m of missing) console.error(`  · ${m}`);
  process.exitCode = 1;
}
