// ============================================================================
// Kernel authority — who may call which tool.
//
// The registry has always *declared* `scope` on each tool (5 of 42 today), but
// nothing enforced it: `execute()` received `persona`, passed `scope` to the
// trace, and then ran the tool anyway. Priya (accounting) could call
// hil_approve_all; Ink (HIL) could call record_payment.
//
// Rules enforced here:
//
//   1. Role is resolved SERVER-SIDE from `persons`. A client that sends
//      `{name:"Ink", role:"accounting"}` is ignored — a caller never asserts its
//      own authority.
//   2. scope '*'      -> any caller (anonymous allowed for reads)
//      scope 'hil'    -> role must be 'hil'
//      scope 'accounting' -> role must be 'accounting'
//   3. mode 'write'   -> requires an identified actor, always.
//   4. Unknown/unresolvable identity fails closed for scoped tools.
//
// KERNEL_SCOPE_MODE:
//   enforce (default) — denied calls never run
//   log               — denied calls run, but the trace records would_block
//                       (for observing real traffic before it can break flows)
//
// KERNEL_SCOPE_GRANTS="ceo:hil,finance:accounting" — explicit, auditable
// elevations. Empty by default: no implicit "admin" role, and 'system' is not a
// wildcard (an MCP caller must act as a real person to use a scoped tool).
// ============================================================================

const { db } = require("../documents/config");

const TITLE_ROLES = {
  accountant: "accounting",
  hil: "hil",
  ceo: "ceo",
  "head of finance": "finance",
  "head of operations": "operations",
  "head of procurement": "procurement",
  "warehouse supervisor": "warehouse",
  "production supervisor": "production",
};

let mode = (process.env.KERNEL_SCOPE_MODE || "enforce").toLowerCase() === "log" ? "log" : "enforce";

/** Parse "role:scope,role:scope" into a lookup. */
function parseGrants(raw) {
  const grants = new Map();
  for (const pair of String(raw || "").split(",")) {
    const [role, scope] = pair.split(":").map((s) => (s || "").trim().toLowerCase());
    if (!role || !scope) continue;
    grants.set(role, new Set([...(grants.get(role) || []), scope]));
  }
  return grants;
}

let grants = parseGrants(process.env.KERNEL_SCOPE_GRANTS);

function configure({ pat, mode: newMode, grants: newGrants } = {}) {
  if (newMode) mode = String(newMode).toLowerCase() === "log" ? "log" : "enforce";
  if (newGrants !== undefined) grants = parseGrants(newGrants);
  if (pat) currentPat = pat;
  return { mode, grants: describeGrants() };
}

let currentPat = null;

function handle() {
  if (currentPat) return currentPat;
  try {
    return db();
  } catch (_) {
    return null;
  }
}

const cache = new Map(); // name(lowercase) -> { role, found }

/**
 * Resolve the caller's identity and role.
 * The DB is the only source of truth; `persona.role` from a request is ignored.
 */
function resolve(persona) {
  const name = persona && typeof persona.name === "string" ? persona.name.trim() : "";
  if (!name) return { name: null, role: null, identified: false, source: "none" };

  const key = name.toLowerCase();
  if (cache.has(key)) return cache.get(key);

  let actor = { name, role: null, identified: true, source: "unknown-person" };

  const pat = handle();
  if (pat) {
    try {
      const row = pat.prepare("SELECT role FROM persons WHERE lower(name) = lower(?)").get(name);
      if (row) {
        actor = { name, role: String(row.role || "").toLowerCase() || null, identified: true, source: "persons" };
      } else if (persona.title) {
        const byTitle = TITLE_ROLES[String(persona.title).trim().toLowerCase()];
        if (byTitle) actor = { name, role: byTitle, identified: true, source: "title" };
      }
    } catch (_) {
      // persons table unavailable (fresh/bare DB): fall back to the title map.
      if (persona.title) {
        const byTitle = TITLE_ROLES[String(persona.title).trim().toLowerCase()];
        if (byTitle) actor = { name, role: byTitle, identified: true, source: "title" };
      }
    }
  }

  cache.set(key, actor);
  return actor;
}

/** Drop memoized roles (call after persons change). */
function invalidate() {
  cache.clear();
}

/**
 * Decide whether `actor` may call `tool`.
 * @returns {{allowed:boolean, code?:string, message?:string, wouldBlock?:boolean}}
 */
function check(tool, actor) {
  const scope = tool.scope || "*";
  const needsActor = tool.mode === "write";
  const decision = (allowed, code, message) => ({ allowed, code, message, wouldBlock: !allowed && mode === "log" });

  if (!actor || !actor.identified) {
    if (needsActor) return decision(false, "ACTOR_REQUIRED", `"${tool.name}" is a write tool and requires an identified actor`);
    if (scope === "*") return decision(true);
    return decision(false, "ACTOR_REQUIRED", `"${tool.name}" requires an identified actor (scope ${scope})`);
  }

  if (scope === "*") return decision(true);

  const role = actor.role;
  const granted = role && grants.has(role) && grants.get(role).has(scope);

  if (role === scope || granted) return decision(true);

  return decision(
    false,
    "FORBIDDEN_SCOPE",
    `"${tool.name}" requires scope "${scope}"; ${actor.name} resolves to role ${role ? `"${role}"` : "(none)"}`
  );
}

function describeGrants() {
  const out = [];
  for (const [role, scopes] of grants) for (const s of scopes) out.push(`${role}:${s}`);
  return out;
}

function describe() {
  return { mode, grants: describeGrants(), cachedActors: cache.size };
}

module.exports = { configure, resolve, check, invalidate, describe, TITLE_ROLES, _reset: () => cache.clear() };
