// ============================================================================
// security/people.js — declaring people, roles and permissions.
//
// The kernel has enforced scopes since Debug_1 K3/N8, but the declarations lived in `persons.role`
// (one string, set by a seed script) and `KERNEL_SCOPE_GRANTS` (an env var). So a role could not
// be declared in the product, a permission could not be granted without editing `.env` and
// restarting, and nothing recorded who decided either.
//
// The layer that fixes that, in order:
//
//   scopes()        the vocabulary — one row per permission a tool may require
//   roles()         the roles that exist, each with the scopes it holds
//   people()        who exists, what role they hold, what extra permissions they were given
//   declare()       create a person (name, role, address, PIN, extras)
//   setRole()       move a person between roles — revoking their sessions
//   setScopes()     replace a person's extra grants, with a reason
//   setPin() / deactivate()
//   grantToRole() / revokeFromRole()   the role → permission matrix
//
// Four guards, because a permission system is a controlled object:
//
//   1. **No lockout.** The last active person holding `admin` cannot be deactivated, moved to a
//      role without it, or stripped of it. The platform would otherwise become unadministrable
//      with no way back except editing the database by hand.
//   2. **No invention.** A role that is not declared, or a scope that is not in the vocabulary,
//      is refused — a typo must not silently create a permission.
//   3. **No self-service escalation.** Every write here requires the `admin` scope at the route
//      and the tool, so the only path to a permission is a person who already holds the power to
//      grant it (`no privilege escalation by naming it`).
//   4. **No silent change.** Every write appends to `security_audit`, including the actor and the
//      reason. The table refuses UPDATE and DELETE.
// ============================================================================

const crypto = require("crypto");

const sessionAuth = require("../kernel/session");

class PeopleError extends Error {
  constructor(message, { code = "PEOPLE_INVALID", details = null } = {}) {
    super(message);
    this.name = "PeopleError";
    this.code = code;
    this.details = details;
  }
}

const PERSON_NAME = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}' ._-]{1,79}$/u;
const ROLE_CODE = /^[a-z][a-z0-9_]{1,31}$/;
const SCOPE_CODE = /^[a-z][a-z0-9_]{1,31}$/;

function db(pat) {
  if (!pat) throw new PeopleError("a database handle is required", { code: "NO_DATABASE" });
  return pat;
}

const nowIso = () => new Date().toISOString().replace("T", " ").slice(0, 19);

function audit(pat, { actor, action, subject, detail = null }) {
  db(pat)
    .prepare("INSERT INTO security_audit (actor, action, subject, detail) VALUES (?,?,?,?)")
    .run(actor || "system", action, subject, detail ? JSON.stringify(detail) : null);
}

// --- the vocabulary ---------------------------------------------------------
function scopes({ pat } = {}) {
  return db(pat)
    .prepare("SELECT scope, label, description, category FROM security_scopes ORDER BY sort_order, scope")
    .all();
}

function scopeSet({ pat } = {}) {
  return new Set(scopes({ pat }).map((row) => row.scope));
}

// --- roles ------------------------------------------------------------------
function roles({ pat } = {}) {
  const handle = db(pat);
  const roleRows = handle.prepare("SELECT * FROM security_roles ORDER BY is_builtin DESC, role").all();
  const grants = handle.prepare("SELECT role, scope FROM role_scopes ORDER BY scope").all();
  const counts = handle.prepare("SELECT role, count(*) AS n FROM persons WHERE is_active = 1 GROUP BY role").all();
  const byRole = new Map();
  for (const grant of grants) {
    if (!byRole.has(grant.role)) byRole.set(grant.role, []);
    byRole.get(grant.role).push(grant.scope);
  }
  const holders = new Map(counts.map((row) => [row.role, row.n]));
  return roleRows.map((role) => ({
    role: role.role,
    label: role.label,
    description: role.description,
    builtin: Boolean(role.is_builtin),
    active: Boolean(role.is_active),
    scopes: byRole.get(role.role) ?? [],
    holders: holders.get(role.role) ?? 0,
  }));
}

function assertRole(pat, role) {
  const found = db(pat).prepare("SELECT role FROM security_roles WHERE role = ? AND is_active = 1").get(role);
  if (!found) throw new PeopleError(`${JSON.stringify(role)} is not a declared role`, { code: "ROLE_UNKNOWN" });
  return found.role;
}

function assertScopes(pat, list) {
  const vocabulary = scopeSet({ pat });
  const cleaned = [...new Set((list || []).map((s) => String(s).trim().toLowerCase()).filter(Boolean))];
  for (const scope of cleaned) {
    if (!vocabulary.has(scope)) {
      throw new PeopleError(`${JSON.stringify(scope)} is not a declared permission`, { code: "SCOPE_UNKNOWN", details: { known: [...vocabulary] } });
    }
  }
  return cleaned;
}

// --- the lockout guard ------------------------------------------------------
/**
 * How many *other* active people would still hold `admin` if this person lost it?
 *
 * Called before every path that removes admin from somebody — deactivation, a role change, a role
 * losing the scope. One admin is enough; zero is a platform that can only be recovered with a
 * database console.
 */
function otherAdmins(pat, personId) {
  return db(pat)
    .prepare(
      `SELECT count(*) AS n FROM persons p
        WHERE p.is_active = 1 AND p.person_id <> ?
          AND (p.role = 'admin' OR EXISTS (
                SELECT 1 FROM person_scopes ps WHERE ps.person_id = p.person_id AND ps.scope = 'admin'))`
    )
    .get(personId).n;
}

function assertNotLastAdmin(pat, personId, why) {
  const row = db(pat).prepare("SELECT name FROM persons WHERE person_id = ?").get(personId);
  if (!row) throw new PeopleError("unknown person", { code: "PERSON_UNKNOWN" });
  if (otherAdmins(pat, personId) === 0) {
    throw new PeopleError(
      `${why} would leave no active person holding "admin" — the platform would be unadministrable`,
      { code: "LAST_ADMIN" }
    );
  }
}

// --- people -----------------------------------------------------------------
function effectiveScopes(pat, person) {
  const handle = db(pat);
  const fromRole = handle.prepare("SELECT scope FROM role_scopes WHERE role = ? ORDER BY scope").all(person.role ?? "").map((r) => r.scope);
  const fromPerson = handle.prepare("SELECT scope FROM person_scopes WHERE person_id = ? ORDER BY scope").all(person.person_id).map((r) => r.scope);
  // Deployment grants stay additive: a deployment can bootstrap an operator before anybody can
  // sign in to declare one. They are read from the kernel's configured grants rather than from
  // the environment again, so what this screen reports is exactly what the checker enforces.
  const deployment = require("../kernel/authority")
    .deploymentGrants()
    .map((pair) => pair.split(":").map((s) => (s || "").trim().toLowerCase()))
    .filter(([role, scope]) => role && scope && role === String(person.role || "").toLowerCase())
    .map(([, scope]) => scope);
  return {
    fromRole: [...new Set(fromRole)],
    fromPerson: [...new Set(fromPerson)],
    fromDeployment: [...new Set(deployment.filter((scope) => !fromRole.includes(scope) && !fromPerson.includes(scope)))],
    effective: [...new Set([...fromRole, ...fromPerson, ...deployment])].sort(),
  };
}

function people({ pat, includeInactive = true } = {}) {
  const handle = db(pat);
  const rows = handle
    .prepare(
      `SELECT person_id, name, role, email, is_active, credential_hash IS NOT NULL AS has_credential,
              credential_updated_at, created_at, updated_at
         FROM persons ${includeInactive ? "" : "WHERE is_active = 1"} ORDER BY is_active DESC, role, name`
    )
    .all();
  const roleLabels = new Map(roles({ pat }).map((role) => [role.role, role.label]));
  const lastLogin = new Map(
    handle
      .prepare(`SELECT lower(person_name) AS name, max(issued_at) AS last_at FROM sessions GROUP BY lower(person_name)`)
      .all()
      .map((row) => [row.name, row.last_at])
  );
  const sessionCount = new Map(
    handle
      .prepare(`SELECT lower(person_name) AS name, count(*) AS n FROM sessions WHERE revoked_at IS NULL AND expires_at > datetime('now') GROUP BY lower(person_name)`)
      .all()
      .map((row) => [row.name, row.n])
  );
  return rows.map((row) => {
    const scopesForPerson = effectiveScopes(handle, row);
    return {
      person_id: row.person_id,
      name: row.name,
      role: row.role,
      roleLabel: roleLabels.get(row.role) ?? row.role,
      email: row.email,
      active: Boolean(row.is_active),
      hasCredential: Boolean(row.has_credential),
      credentialUpdatedAt: row.credential_updated_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
      lastLoginAt: lastLogin.get(row.name.toLowerCase()) ?? null,
      activeSessions: sessionCount.get(row.name.toLowerCase()) ?? 0,
      // Never the hash, never the PIN: the API reports whether a credential exists, nothing more.
      scopes: scopesForPerson.effective,
      scopeSources: {
        role: scopesForPerson.fromRole,
        person: scopesForPerson.fromPerson,
        deployment: scopesForPerson.fromDeployment,
      },
    };
  });
}

function findPerson(pat, { personId = null, name = null } = {}) {
  const handle = db(pat);
  if (personId) return handle.prepare("SELECT * FROM persons WHERE person_id = ?").get(personId) ?? null;
  if (name) return handle.prepare("SELECT * FROM persons WHERE lower(name) = lower(?)").get(name) ?? null;
  return null;
}

/**
 * Declare a person.
 *
 * A person without a credential cannot sign in — which is a legitimate state (a roster entry for
 * somebody who has not been issued a PIN), so `pin` is optional and reported as such.
 */
function declare({ pat, name, role, email = null, pin = null, scopes: extra = [], actor, reason = null } = {}) {
  const handle = db(pat);
  if (!actor) throw new PeopleError("declaring a person needs the person doing it", { code: "ACTOR_REQUIRED" });
  const cleanName = String(name || "").trim().replace(/\s+/g, " ");
  if (!PERSON_NAME.test(cleanName)) throw new PeopleError(`"${name}" is not a usable name`, { code: "NAME_INVALID" });
  if (findPerson(pat, { name: cleanName })) {
    throw new PeopleError(`${cleanName} already exists — change their role instead of declaring them twice`, { code: "PERSON_EXISTS" });
  }
  const roleCode = assertRole(pat, String(role || "").trim().toLowerCase());
  if (email !== null && email !== "" && !/^[^@\s]+@[^@\s]+$/.test(String(email))) {
    throw new PeopleError(`${JSON.stringify(email)} is not an address`, { code: "EMAIL_INVALID" });
  }
  const grants = assertScopes(pat, extra);
  if (pin !== null && String(pin).length < 4) throw new PeopleError("a PIN is at least 4 characters", { code: "WEAK_CREDENTIAL" });

  const personId = crypto.randomUUID();
  const write = handle.transaction(() => {
    handle
      .prepare("INSERT INTO persons (person_id, name, role, email, is_active, created_at, updated_at) VALUES (?,?,?,?,1,?,?)")
      .run(personId, cleanName, roleCode, email || null, nowIso(), nowIso());
    for (const scope of grants) {
      handle
        .prepare("INSERT INTO person_scopes (person_id, scope, granted_by, reason) VALUES (?,?,?,?)")
        .run(personId, scope, actor, reason ?? "declared with the person");
    }
    audit(handle, {
      actor,
      action: "person.declared",
      subject: cleanName,
      detail: { role: roleCode, email: email || null, scopes: grants, hasCredential: Boolean(pin), reason },
    });
  });
  write();

  if (pin) sessionAuth.setCredential(cleanName, String(pin));

  return {
    success: true,
    person: people({ pat }).find((row) => row.person_id === personId),
    note: pin
      ? "the person can sign in with the PIN that was set"
      : "no PIN was set: the person exists but cannot sign in until one is issued",
  };
}

function setRole({ pat, personId, role, actor, reason = null } = {}) {
  const handle = db(pat);
  if (!actor) throw new PeopleError("changing a role needs the person doing it", { code: "ACTOR_REQUIRED" });
  const person = handle.prepare("SELECT * FROM persons WHERE person_id = ?").get(personId);
  if (!person) throw new PeopleError("unknown person", { code: "PERSON_UNKNOWN" });
  const roleCode = assertRole(pat, String(role || "").trim().toLowerCase());
  if (person.role === roleCode) {
    return { success: true, changed: false, person: people({ pat }).find((row) => row.person_id === personId) };
  }
  const losesAdmin = person.role === "admin" && roleCode !== "admin";
  if (losesAdmin) assertNotLastAdmin(pat, personId, `moving ${person.name} off "admin"`);

  const write = handle.transaction(() => {
    handle.prepare("UPDATE persons SET role = ?, updated_at = ? WHERE person_id = ?").run(roleCode, nowIso(), personId);
    // A role change is a change of authority, so the sessions that were issued under the old role
    // stop being valid: otherwise a demotion takes effect at the next login and not before.
    handle.prepare("UPDATE sessions SET revoked_at = ? WHERE lower(person_name) = lower(?) AND revoked_at IS NULL").run(nowIso(), person.name);
    audit(handle, {
      actor,
      action: "person.role_changed",
      subject: person.name,
      detail: { from: person.role, to: roleCode, sessionsRevoked: true, reason },
    });
  });
  write();
  require("../kernel/authority").invalidate();
  return { success: true, changed: true, person: people({ pat }).find((row) => row.person_id === personId) };
}

function setScopes({ pat, personId, scopes: list = [], actor, reason = null } = {}) {
  const handle = db(pat);
  if (!actor) throw new PeopleError("changing permissions needs the person doing it", { code: "ACTOR_REQUIRED" });
  if (!String(reason || "").trim()) {
    throw new PeopleError("a permission change needs a reason — it is the record of why somebody has the power", { code: "REASON_REQUIRED" });
  }
  const person = handle.prepare("SELECT * FROM persons WHERE person_id = ?").get(personId);
  if (!person) throw new PeopleError("unknown person", { code: "PERSON_UNKNOWN" });
  const wanted = assertScopes(pat, list);

  const roleScopes = handle.prepare("SELECT scope FROM role_scopes WHERE role = ?").all(person.role ?? "").map((r) => r.scope);
  const effectiveBefore = effectiveScopes(handle, person).effective;
  const effectiveAfter = [...new Set([...roleScopes, ...wanted])];
  if (effectiveBefore.includes("admin") && !effectiveAfter.includes("admin")) {
    assertNotLastAdmin(pat, personId, `removing "admin" from ${person.name}`);
  }

  const write = handle.transaction(() => {
    handle.prepare("DELETE FROM person_scopes WHERE person_id = ?").run(personId);
    for (const scope of wanted) {
      handle
        .prepare("INSERT INTO person_scopes (person_id, scope, granted_by, reason) VALUES (?,?,?,?)")
        .run(personId, scope, actor, String(reason).trim());
    }
    audit(handle, {
      actor,
      action: "person.scopes_set",
      subject: person.name,
      detail: { scopes: wanted, reason: String(reason).trim() },
    });
  });
  write();
  require("../kernel/authority").invalidate();
  return { success: true, person: people({ pat }).find((row) => row.person_id === personId) };
}

function setPin({ pat, personId, pin, actor } = {}) {
  const handle = db(pat);
  if (!actor) throw new PeopleError("issuing a credential needs the person doing it", { code: "ACTOR_REQUIRED" });
  const person = handle.prepare("SELECT * FROM persons WHERE person_id = ?").get(personId);
  if (!person) throw new PeopleError("unknown person", { code: "PERSON_UNKNOWN" });
  if (!person.is_active) throw new PeopleError(`${person.name} is deactivated`, { code: "PERSON_INACTIVE" });
  const result = sessionAuth.setCredential(person.name, String(pin || ""));
  audit(handle, { actor, action: "person.credential_set", subject: person.name, detail: { note: "all sessions revoked" } });
  return { success: true, person: result.person, note: "PIN set; existing sessions were revoked" };
}

function deactivate({ pat, personId, actor, reason = null } = {}) {
  const handle = db(pat);
  if (!actor) throw new PeopleError("deactivating needs the person doing it", { code: "ACTOR_REQUIRED" });
  const person = handle.prepare("SELECT * FROM persons WHERE person_id = ?").get(personId);
  if (!person) throw new PeopleError("unknown person", { code: "PERSON_UNKNOWN" });
  if (!person.is_active) return { success: true, changed: false };
  if (effectiveScopes(handle, person).effective.includes("admin")) {
    assertNotLastAdmin(pat, personId, `deactivating ${person.name}`);
  }
  const write = handle.transaction(() => {
    handle.prepare("UPDATE persons SET is_active = 0, updated_at = ? WHERE person_id = ?").run(nowIso(), personId);
    handle.prepare("UPDATE sessions SET revoked_at = ? WHERE lower(person_name) = lower(?) AND revoked_at IS NULL").run(nowIso(), person.name);
    audit(handle, { actor, action: "person.deactivated", subject: person.name, detail: { reason } });
  });
  write();
  require("../kernel/authority").invalidate();
  return { success: true, changed: true, person: people({ pat }).find((row) => row.person_id === personId) };
}

function reactivate({ pat, personId, actor } = {}) {
  const handle = db(pat);
  const person = handle.prepare("SELECT * FROM persons WHERE person_id = ?").get(personId);
  if (!person) throw new PeopleError("unknown person", { code: "PERSON_UNKNOWN" });
  handle.prepare("UPDATE persons SET is_active = 1, updated_at = ? WHERE person_id = ?").run(nowIso(), personId);
  audit(handle, { actor, action: "person.reactivated", subject: person.name });
  require("../kernel/authority").invalidate();
  return { success: true, person: people({ pat }).find((row) => row.person_id === personId) };
}

// --- the role → permission matrix -----------------------------------------
function declareRole({ pat, role, label, description = null, scopes: list = [], actor } = {}) {
  const handle = db(pat);
  if (!actor) throw new PeopleError("declaring a role needs the person doing it", { code: "ACTOR_REQUIRED" });
  const code = String(role || "").trim().toLowerCase();
  if (!ROLE_CODE.test(code)) throw new PeopleError(`"${role}" is not a role code (lowercase, 2-32 characters)`, { code: "ROLE_CODE_INVALID" });
  if (handle.prepare("SELECT 1 FROM security_roles WHERE role = ?").get(code)) {
    throw new PeopleError(`role "${code}" already exists — change its permissions instead`, { code: "ROLE_EXISTS" });
  }
  const wanted = assertScopes(pat, list);
  const write = handle.transaction(() => {
    handle.prepare("INSERT INTO security_roles (role, label, description, is_builtin, created_by) VALUES (?,?,?,0,?)").run(code, label || code, description, actor);
    for (const scope of wanted) {
      handle.prepare("INSERT INTO role_scopes (role, scope, granted_by, reason) VALUES (?,?,?,?)").run(code, scope, actor, "declared with the role");
    }
    audit(handle, { actor, action: "role.declared", subject: code, detail: { label, scopes: wanted } });
  });
  write();
  require("../kernel/authority").invalidate();
  return { success: true, roles: roles({ pat }).find((row) => row.role === code) };
}

function grantToRole({ pat, role, scope, actor, reason = null } = {}) {
  const handle = db(pat);
  if (!actor) throw new PeopleError("granting a permission needs the person doing it", { code: "ACTOR_REQUIRED" });
  const roleCode = assertRole(pat, String(role || "").trim().toLowerCase());
  const [scopeCode] = assertScopes(pat, [scope]);
  const write = handle.transaction(() => {
    handle
      .prepare("INSERT OR IGNORE INTO role_scopes (role, scope, granted_by, reason) VALUES (?,?,?,?)")
      .run(roleCode, scopeCode, actor, reason);
    audit(handle, { actor, action: "role.scope_granted", subject: roleCode, detail: { scope: scopeCode, reason } });
  });
  write();
  require("../kernel/authority").invalidate();
  return { success: true, role: roles({ pat }).find((row) => row.role === roleCode) };
}

function revokeFromRole({ pat, role, scope, actor, reason = null } = {}) {
  const handle = db(pat);
  if (!actor) throw new PeopleError("revoking a permission needs the person doing it", { code: "ACTOR_REQUIRED" });
  const roleCode = assertRole(pat, String(role || "").trim().toLowerCase());
  const scopeCode = String(scope || "").trim().toLowerCase();
  if (roleCode === "admin" && scopeCode === "admin") {
    // Removing admin from the operator role would strand every operator at once; the last-admin
    // guard cannot see this because it counts people, not roles.
    throw new PeopleError('the "admin" role must keep the "admin" scope — otherwise no operator can grant anything', { code: "LAST_ADMIN" });
  }
  const holders = handle.prepare("SELECT person_id FROM persons WHERE role = ? AND is_active = 1").all(roleCode);
  if (scopeCode === "admin") {
    for (const holder of holders) assertNotLastAdmin(pat, holder.person_id, `removing "admin" from role "${roleCode}"`);
  }
  const write = handle.transaction(() => {
    handle.prepare("DELETE FROM role_scopes WHERE role = ? AND scope = ?").run(roleCode, scopeCode);
    audit(handle, { actor, action: "role.scope_revoked", subject: roleCode, detail: { scope: scopeCode, reason } });
  });
  write();
  require("../kernel/authority").invalidate();
  return { success: true, role: roles({ pat }).find((row) => row.role === roleCode) };
}

// --- the log ----------------------------------------------------------------
function auditLog({ pat, limit = 50 } = {}) {
  return db(pat)
    .prepare("SELECT audit_id, at, actor, action, subject, detail FROM security_audit ORDER BY audit_id DESC LIMIT ?")
    .all(Math.max(1, Math.min(500, Number(limit) || 50)))
    .map((row) => ({ ...row, detail: row.detail ? JSON.parse(row.detail) : null }));
}

module.exports = {
  PeopleError,
  scopes,
  scopeSet,
  roles,
  people,
  findPerson,
  effectiveScopes,
  declare,
  setRole,
  setScopes,
  setPin,
  deactivate,
  reactivate,
  declareRole,
  grantToRole,
  revokeFromRole,
  auditLog,
  SCOPE_CODE,
};
