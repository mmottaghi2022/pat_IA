// ============================================================================
// tests/people-permissions.test.js — declaring people, roles and permissions.
//
// The platform enforced permissions from the first security wave, but the declarations lived in
// `persons.role` (a seed script) and `KERNEL_SCOPE_GRANTS` (an environment variable). These tests
// pin the layer that replaced them, and — more importantly — the four guards that make it safe:
//
//   · no lockout: the last active person holding "admin" cannot be deactivated, downgraded or
//     stripped, because that leaves a platform nobody can administer;
//   · no invention: an undeclared role or permission is refused, so a typo cannot create power;
//   · no silent change: every write appends to a log that refuses UPDATE and DELETE;
//   · no leak: the API reports whether a credential exists, never the hash and never the PIN.
//
// Plus the property the whole thing exists for: a permission declared here changes what the kernel
// allows, on the next check, without a restart.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");
const people = require("../security/people");
const authority = require("../kernel/authority");
const session = require("../kernel/session");

// A fresh database with the security layer installed. The kernel's storage is resolved from
// `documents/config`, so one configure() wires the module under test and the authority together.
function boot() {
  const pat = helpers.freshDb();
  documents.configure({ pat });
  documents.setup({ pat, migrate: true, watch: false });
  authority.configure({ pat, grants: "" });
  session.configure({ sessionSecret: "test-secret-".padEnd(40, "x") });
  delete process.env.KERNEL_SCOPE_GRANTS;
  return pat;
}

const asActor = (name) => authority.resolve({ name });

test("the permission vocabulary and the built-in roles are seeded", () => {
  const pat = boot();
  const scopes = people.scopes({ pat });
  assert.deepEqual(
    scopes.map((s) => s.scope).sort(),
    ["accounting", "admin", "ceo", "finance", "hil", "operations", "procurement", "production", "vendor", "warehouse"]
  );
  const roles = people.roles({ pat });
  assert.ok(roles.length >= 10);
  const operator = roles.find((r) => r.role === "admin");
  assert.equal(operator.builtin, true);
  // The owner's rule, now visible as rows instead of an environment variable.
  assert.deepEqual(operator.scopes.sort(), scopes.map((s) => s.scope).sort(), "the operator holds every permission");
  assert.deepEqual(roles.find((r) => r.role === "accounting").scopes, ["accounting"]);
  pat.close();
});

test("a person declared from the product can sign in, and holds their role's permissions", () => {
  const pat = boot();
  const created = people.declare({
    pat,
    name: "Marta Ruiz",
    role: "accounting",
    email: "marta@pat.local",
    pin: "4821",
    scopes: ["warehouse"],
    actor: "admin",
    reason: "new accountant, covers stock counts",
  });
  assert.equal(created.person.name, "Marta Ruiz");
  assert.equal(created.person.role, "accounting");
  assert.deepEqual(created.person.scopes, ["accounting", "warehouse"]);
  assert.deepEqual(created.person.scopeSources.person, ["warehouse"], "the extra grant is named separately from the role");
  assert.equal(created.person.hasCredential, true);

  const login = session.login({ name: "Marta Ruiz", pin: "4821", sourceIp: "127.0.0.1" });
  assert.ok(login.token);

  const actor = asActor("Marta Ruiz");
  assert.equal(actor.role, "accounting");
  assert.equal(authority.check({ name: "record_invoice", mode: "write", scope: ["accounting"] }, actor).allowed, true);
  assert.equal(authority.check({ name: "record_payment", mode: "write", scope: ["finance"] }, actor).allowed, false, "the role does not carry finance");
  assert.equal(authority.check({ name: "hil_approve_all", mode: "write", scope: ["hil"] }, actor).allowed, false);
  assert.equal(authority.check({ name: "list_people", mode: "read", scope: ["admin"] }, actor).allowed, false);

  // The PIN never appears in the record, and a person without one exists but cannot sign in.
  assert.equal(Object.values(created.person).filter((v) => String(v).includes("4821")).length, 0);
  const unfunded = people.declare({ pat, name: "Tom Reyes", role: "hil", actor: "admin" });
  assert.equal(unfunded.person.hasCredential, false);
  assert.throws(() => session.login({ name: "Tom Reyes", pin: "0000", sourceIp: "127.0.0.1" }), /credential|PIN/i);
  pat.close();
});

test("an undeclared role, permission, address or weak PIN is refused", () => {
  const pat = boot();
  assert.throws(() => people.declare({ pat, name: "Wizard", role: "wizard", actor: "admin" }), /not a declared role/);
  assert.throws(() => people.declare({ pat, name: "Wizard", role: "accounting", scopes: ["god"], actor: "admin" }), /not a declared permission/);
  assert.throws(() => people.declare({ pat, name: "Wizard", role: "accounting", email: "nope", actor: "admin" }), /not an address/);
  assert.throws(() => people.declare({ pat, name: "Wizard", role: "accounting", pin: "12", actor: "admin" }), /at least 4/);
  assert.throws(() => people.declare({ pat, name: "Wizard", role: "accounting" }), /needs the person doing it/);
  people.declare({ pat, name: "Marta Ruiz", role: "accounting", actor: "admin" });
  assert.throws(() => people.declare({ pat, name: "marta ruiz", role: "hil", actor: "admin" }), /already exists/);
  pat.close();
});

test("an extra permission changes what the kernel allows, and revoking it changes it back", () => {
  const pat = boot();
  const person = people.declare({ pat, name: "Priya Test", role: "accounting", actor: "admin" }).person;
  const hilTool = { name: "hil_approve_all", mode: "write", scope: ["hil"] };
  assert.equal(authority.check(hilTool, asActor("Priya Test")).allowed, false);

  people.setScopes({ pat, personId: person.person_id, scopes: ["hil"], actor: "admin", reason: "covers approvals while Ink is away" });
  assert.equal(authority.check(hilTool, asActor("Priya Test")).allowed, true, "the grant must take effect on the next check");

  people.setScopes({ pat, personId: person.person_id, scopes: [], actor: "admin", reason: "Ink is back" });
  assert.equal(authority.check(hilTool, asActor("Priya Test")).allowed, false);

  assert.throws(
    () => people.setScopes({ pat, personId: person.person_id, scopes: [], actor: "admin" }),
    /needs a reason/,
    "a revoke without a reason leaves no record of why somebody lost the power"
  );
  pat.close();
});

test("moving a person between roles revokes their sessions, because authority changed", () => {
  const pat = boot();
  const person = people.declare({ pat, name: "Marta Ruiz", role: "accounting", pin: "4821", actor: "admin" }).person;
  const login = session.login({ name: "Marta Ruiz", pin: "4821", sourceIp: "127.0.0.1" });
  assert.equal(session.parseToken(login.token).ok, true);

  people.setRole({ pat, personId: person.person_id, role: "finance", actor: "admin", reason: "moved to treasury" });
  assert.equal(session.parseToken(login.token).ok, false, "the session issued under the old role must stop working");
  assert.equal(asActor("Marta Ruiz").role, "finance");
  assert.throws(() => people.setRole({ pat, personId: person.person_id, role: "wizard", actor: "admin" }), /not a declared role/);
  pat.close();
});

test("issuing a PIN revokes existing sessions and refuses a deactivated person", () => {
  const pat = boot();
  const person = people.declare({ pat, name: "Marta Ruiz", role: "accounting", pin: "4821", actor: "admin" }).person;
  const login = session.login({ name: "Marta Ruiz", pin: "4821", sourceIp: "127.0.0.1" });
  people.setPin({ pat, personId: person.person_id, pin: "9911", actor: "admin" });
  assert.equal(session.parseToken(login.token).ok, false);
  assert.ok(session.login({ name: "Marta Ruiz", pin: "9911", sourceIp: "127.0.0.1" }).token);

  people.deactivate({ pat, personId: person.person_id, actor: "admin", reason: "left the company" });
  assert.throws(() => people.setPin({ pat, personId: person.person_id, pin: "1234", actor: "admin" }), /deactivated/);
  assert.equal(asActor("Marta Ruiz").identified, false, "a deactivated person is not an actor");
  pat.close();
});

test("the last person holding admin cannot be removed, downgraded, stripped or deactivated", () => {
  const pat = boot();
 	const operator = people.declare({ pat, name: "Solo Operator", role: "admin", pin: "1234", actor: "admin" }).person;
  assert.throws(() => people.deactivate({ pat, personId: operator.person_id, actor: "admin" }), /no active person holding "admin"/);
  assert.throws(() => people.setRole({ pat, personId: operator.person_id, role: "accounting", actor: "admin" }), /no active person holding "admin"/);
  // A person whose admin comes from a *grant* rather than a role: stripping it must be refused.
  const granted = people.declare({ pat, name: "Granted Admin", role: "accounting", scopes: ["admin"], actor: "admin" }).person;
  people.deactivate({ pat, personId: operator.person_id, actor: "admin", reason: "handover to the granted admin" });
  assert.throws(
    () => people.setScopes({ pat, personId: granted.person_id, scopes: [], actor: "admin", reason: "try to strip admin" }),
    /no active person holding "admin"/,
    "the only admin left holds it by grant, so removing the grant is a lockout"
  );
  people.reactivate({ pat, personId: operator.person_id, actor: "admin" });
  // The operator holds admin from the ROLE, so clearing their personal grants removes nothing and
  // the guard stays quiet — the model distinguishes a grant from a role, and so must the check.
  const cleared = people.setScopes({ pat, personId: operator.person_id, scopes: [], actor: "admin", reason: "no personal grants needed" });
  assert.ok(cleared.person.scopes.includes("admin"), "admin still comes from the role");
  // The role-level path is guarded too: removing "admin" from the operator role would strand
  // every operator at once, and no per-person count would notice.
  assert.throws(
    () => people.revokeFromRole({ pat, role: "admin", scope: "admin", actor: "admin" }),
    /must keep the "admin" scope/
  );

  // With a second operator, the first may be deactivated — the platform stays administrable.
  people.declare({ pat, name: "Second Operator", role: "admin", pin: "1234", actor: "admin" });
  const result = people.deactivate({ pat, personId: operator.person_id, actor: "admin", reason: "handover complete" });
  assert.equal(result.person.active, false);
  pat.close();
});

test("roles are declared objects: create one, grant it permissions, move a person into it", () => {
  const pat = boot();
  const created = people.declareRole({ pat, role: "auditor", label: "External auditor", description: "Read-only assurance work", scopes: ["accounting"], actor: "admin" });
  assert.equal(created.roles.role, "auditor");
  assert.deepEqual(created.roles.scopes, ["accounting"]);

  people.grantToRole({ pat, role: "auditor", scope: "finance", actor: "admin", reason: "needs to read the statements" });
  const person = people.declare({ pat, name: "Ana Auditora", role: "auditor", actor: "admin" }).person;
  assert.deepEqual(person.scopes, ["accounting", "finance"]);

  people.revokeFromRole({ pat, role: "auditor", scope: "finance", actor: "admin", reason: "scope narrowed" });
  assert.deepEqual(people.people({ pat }).find((p) => p.name === "Ana Auditora").scopes, ["accounting"]);
  assert.throws(() => people.declareRole({ pat, role: "auditor", label: "Again", actor: "admin" }), /already exists/);
  assert.throws(() => people.declareRole({ pat, role: "Not A Code", label: "x", actor: "admin" }), /not a role code/);
  pat.close();
});

test("the declaration log is append-only and records who did what", () => {
  const pat = boot();
  people.declare({ pat, name: "Marta Ruiz", role: "accounting", pin: "4821", actor: "admin", reason: "hired" });
  const log = people.auditLog({ pat });
  assert.equal(log[0].action, "person.declared");
  assert.equal(log[0].subject, "Marta Ruiz");
  assert.equal(log[0].actor, "admin");
  assert.throws(() => pat.prepare("UPDATE security_audit SET actor = 'nobody'").run(), /append-only/);
  assert.throws(() => pat.prepare("DELETE FROM security_audit").run(), /append-only/);
  pat.close();
});

test("deployment grants stay additive, and are reported separately from declared ones", () => {
  const pat = boot();
  people.declare({ pat, name: "Priya Test", role: "accounting", actor: "admin" });
  authority.invalidate();
  assert.equal(authority.check({ name: "hil_approve_all", mode: "write", scope: ["hil"] }, asActor("Priya Test")).allowed, false);

  // A deployment that bootstraps a scope before anybody can sign in to declare one. The
  // environment is parsed once at boot, so the test configures the kernel the way boot does.
  authority.configure({ grants: "accounting:hil" });
  try {
    authority._reset();
    assert.equal(authority.check({ name: "hil_approve_all", mode: "write", scope: ["hil"] }, asActor("Priya Test")).allowed, true);
    const listed = people.people({ pat }).find((p) => p.name === "Priya Test");
    assert.deepEqual(listed.scopeSources.deployment, ["hil"]);
    assert.deepEqual(listed.scopeSources.role, ["accounting"]);
  } finally {
    authority.configure({ grants: "" });
    authority._reset();
  }
  pat.close();
});

test("a person record never exposes the credential hash", () => {
  const pat = boot();
  people.declare({ pat, name: "Marta Ruiz", role: "accounting", pin: "4821", actor: "admin" });
  const raw = pat.prepare("SELECT credential_hash FROM persons WHERE name = 'Marta Ruiz'").get();
  assert.match(raw.credential_hash, /^scrypt\$/, "the hash exists in the table");
  const listed = JSON.stringify(people.people({ pat }));
  assert.ok(!listed.includes("scrypt$"), "the listing must not carry the hash");
  assert.ok(!/\b4821\b/.test(listed), "nor the PIN");
  pat.close();
});

test("a database that predates the declaration tables degrades to the old behaviour", () => {
  // Not a hypothetical: an existing pat.db is migrated on boot, but a deployment can run the
  // server against a copy that has not been. The kernel must not start denying every scoped tool
  // because a table is missing — it falls back to the role-name rule and the env grants.
  const pat = helpers.freshDb();
  documents.configure({ pat });
  pat.exec("DROP TABLE IF EXISTS person_scopes; DROP TABLE IF EXISTS role_scopes;");
  authority.configure({ pat, grants: "" });
  authority._reset();
  const actor = { name: "Priya Nair", role: "accounting", identified: true };
  assert.equal(authority.check({ name: "record_invoice", mode: "write", scope: ["accounting"] }, actor).allowed, true);
  assert.equal(authority.check({ name: "record_payment", mode: "write", scope: ["finance"] }, actor).allowed, false);
  pat.close();
});
