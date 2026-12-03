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

// Retained for backwards compatibility with existing imports only. It is NOT used for
// authorisation any more (Debug_1 K3): a title is request data.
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

// Cache keyed on the resolved identity ONLY for people who exist in `persons`. The
// previous cache was keyed on the name alone and was filled even for unknown names,
// so a role minted from a title was reused later for the same name without one
// (Debug_1 N7). Unknown callers are never cached.
const cache = new Map(); // lowercase name -> { role, identified: true, source: "persons" }
const scopeCache = new Map(); // "<name>:<role>" -> Set<scope> declared in the database

/**
 * Resolve the caller's identity and role.
 *
 * The DB is the only source of truth. Deliberate removals (Debug_1 K3):
 *   · no title fallback — "Accountant" is a string in a request, not a credential;
 *   · an unknown name is NOT identified, so every write tool refuses it;
 *   · only DB-resolved identities are memoised, and a person's role change is picked
 *     up by invalidate() (called after persons/credential changes).
 */
function resolve(persona) {
  const name = persona && typeof persona.name === "string" ? persona.name.trim() : "";
  if (!name) return { name: null, role: null, identified: false, source: "none" };

  const key = name.toLowerCase();
  if (cache.has(key)) return { ...cache.get(key), name };

  const pat = handle();
  if (!pat) return { name, role: null, identified: false, source: "no-person-master" };

  let row = null;
  try {
    row = pat.prepare("SELECT name, role, is_active FROM persons WHERE lower(name) = lower(?)").get(name);
  } catch (_) {
    return { name, role: null, identified: false, source: "no-person-master" };
  }
  if (!row) return { name, role: null, identified: false, source: "unknown-person" };
  if (row.is_active === 0) return { name, role: null, identified: false, source: "deactivated-person" };

  const actor = { name: row.name, role: String(row.role || "").toLowerCase() || null, identified: true, source: "persons" };
  cache.set(key, actor);
  return actor;
}

/** Drop memoised roles and declared scopes (call after any person, role or permission change). */
function invalidate() {
  cache.clear();
  scopeCache.clear();
}

/**
 * Decide whether `actor` may call `tool`.
 * @returns {{allowed:boolean, code?:string, message?:string, wouldBlock?:boolean}}
 */
/**
 * Decide whether `actor` may call `tool`.
 *
 * Debug_1 N8: `scope` was declared on 5 of 56 tools, so 25 of 30 write tools were
 * open to any identified caller. Every write tool now declares a scope (a role name
 * or a list of role names), and a write tool that declares none is DENIED rather
 * than defaulting to "anyone" — a missing scope is a registry bug, not a permission.
 */
function check(tool, actor) {
  const declared = tool.scope;
  const scopes = Array.isArray(declared) ? declared : declared ? [declared] : [];
  const needsActor = tool.mode === "write";
  const decision = (allowed, code, message) => ({ allowed, code, message, wouldBlock: !allowed && mode === "log" });

  if (needsActor && !scopes.length) {
    return decision(false, "SCOPE_UNDECLARED", `"${tool.name}" is a write tool with no declared scope — the registry must be fixed`);
  }
  if (!scopes.length) scopes.push("*");

  if (!actor || !actor.identified) {
    if (needsActor) return decision(false, "ACTOR_REQUIRED", `"${tool.name}" is a write tool and requires an identified actor`);
    if (scopes.includes("*")) return decision(true);
    return decision(false, "ACTOR_REQUIRED", `"${tool.name}" requires an identified actor (scope ${scopes.join("/")})`);
  }

  if (scopes.includes("*")) return decision(true);

  const role = actor.role;
  const granted = role && [...grants.values()].some((set) => scopes.some((sc) => set.has(sc))) && grants.has(role) && scopes.some((sc) => grants.get(role).has(sc));

  // Declared permissions (migrations/024): the role's scopes and any extra grant to the person,
  // both stored in the database and editable in the product. The environment grants above stay
  // additive — they bootstrap an operator before anybody can sign in to declare one — and the
  // settings screen shows the two sources separately so neither is mistaken for the other.
  const declaredForActor = declaredScopes(actor);

  if (scopes.includes(role) || granted || scopes.some((scope) => declaredForActor.has(scope))) return decision(true);

  return decision(
    false,
    "FORBIDDEN_SCOPE",
    `"${tool.name}" requires scope ${scopes.map((x) => `"${x}"`).join(" or ")}; ${actor.name} resolves to role ${role ? `"${role}"` : "(none)"}`
  );
}

/**
 * The scopes a person holds, read from `role_scopes` and `person_scopes`.
 *
 * Memoised per (person_id, role) and cleared by `invalidate()`, which every declaration path calls
 * — a permission change must take effect on the next check, not on the next restart.
 */
function declaredScopes(actor) {
  const pat = handle();
  if (!pat || !actor || !actor.name) return new Set();
  const cacheKey = `scopes:${String(actor.name).toLowerCase()}:${actor.role || ""}`;
  if (scopeCache.has(cacheKey)) return scopeCache.get(cacheKey);
  let out = new Set();
  try {
    const person = pat.prepare("SELECT person_id, role, is_active FROM persons WHERE lower(name) = lower(?)").get(actor.name);
    if (!person || person.is_active === 0) return out;
    for (const row of pat.prepare("SELECT scope FROM role_scopes WHERE role = ?").all(person.role ?? "")) out.add(row.scope);
    for (const row of pat.prepare("SELECT scope FROM person_scopes WHERE person_id = ?").all(person.person_id)) out.add(row.scope);
  } catch (_) {
    // A database that predates migration 024 has no declaration tables: the env grants and the
    // role-name rule still apply, so the platform degrades to its previous behaviour rather than
    // failing closed on every scoped tool.
    return out;
  }
  scopeCache.set(cacheKey, out);
  return out;
}

/**
 * The deployment grants as `role:scope` strings — the same list `check` uses.
 *
 * One source, because two readers had drifted: the kernel parsed the environment once at boot
 * while the people module re-read it per call, so a screen could report a grant the checker did
 * not have (or the reverse).
 */
function deploymentGrants() {
  const out = [];
  for (const [role, scopes] of grants) for (const scope of scopes) out.push(`${role}:${scope}`);
  return out;
}

function describeGrants() {
  const out = [];
  for (const [role, scopes] of grants) for (const s of scopes) out.push(`${role}:${s}`);
  return out;
}

function describe() {
  return { mode, grants: describeGrants(), cachedActors: cache.size };
}

module.exports = {
  configure,
  resolve,
  check,
  invalidate,
  describe,
  declaredScopes,
  deploymentGrants,
  TITLE_ROLES,
  _reset: () => {
    cache.clear();
    scopeCache.clear();
  },
};
