// ============================================================================
// Sessions — the only source of caller identity.
//
// Debug_1 K3: the kernel resolved a role server-side, but from a name the *caller*
// sent, and `kernel/authority.js` minted a role from a title string ("Accountant").
// Naming a seeded person was therefore equivalent to being them, and any invented
// name plus `title: "HIL"` satisfied the `hil` scope. Attribution (H2) failed for the
// same reason: the approvals register recorded whoever the request claimed.
//
// The rule now: a caller acts as the person a valid session says they are, and
// nothing else. A session requires a credential (PIN, scrypt-hashed per person),
// expires, and can be revoked. A request that names anyone else is a protocol error,
// not a permission question.
//
// Token format: `pat1.<session_id>.<expires_epoch>.<hmac>` — stateless verification
// (HMAC over the three fields) plus a database check for revocation. The HMAC key is
// per-process unless PAT_SESSION_SECRET is set, so a restart invalidates outstanding
// tokens by default; that is deliberate for a single-machine deployment.
// ============================================================================

const crypto = require("crypto");
const { db } = require("../documents/config");

const TOKEN_PREFIX = "pat1";
const DEFAULT_TTL_HOURS = 12;
const SCRYPT_KEYLEN = 64;
// Cheap enough for a local PIN entry, expensive enough that an offline guess on a
// stolen hash is not free. Parameters are stored inside the hash string.
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

let secret = process.env.PAT_SESSION_SECRET || crypto.randomBytes(32).toString("hex");
let ttlHours = Number(process.env.PAT_SESSION_TTL_HOURS) || DEFAULT_TTL_HOURS;

/** Configure for tests: a fixed secret and TTL keep tokens deterministic. */
function configure({ sessionSecret, ttl } = {}) {
  if (sessionSecret) secret = sessionSecret;
  if (ttl) ttlHours = Number(ttl);
  return { ttlHours, secretSource: process.env.PAT_SESSION_SECRET ? "env" : "process" };
}

const nowIso = () => new Date().toISOString().replace("T", " ").slice(0, 19);

// --- credentials ------------------------------------------------------------
function hashPin(pin) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(pin), salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

/** Constant-time comparison; a malformed stored hash fails closed. */
function verifyPin(pin, stored) {
  if (!stored || typeof stored !== "string") return false;
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, saltHex, hashHex] = parts;
  let expected;
  try {
    expected = Buffer.from(hashHex, "hex");
  } catch (_) {
    return false;
  }
  if (!expected.length) return false;
  const actual = crypto.scryptSync(String(pin), Buffer.from(saltHex, "hex"), expected.length, SCRYPT_PARAMS);
  return crypto.timingSafeEqual(actual, expected);
}

function setCredential(personName, pin) {
  if (!pin || String(pin).length < 4) {
    const err = new Error("a PIN of at least 4 characters is required");
    err.code = "WEAK_CREDENTIAL";
    throw err;
  }
  const pat = db();
  const person = pat.prepare("SELECT person_id FROM persons WHERE lower(name) = lower(?)").get(personName);
  if (!person) {
    const err = new Error(`unknown person: ${personName}`);
    err.code = "UNKNOWN_PERSON";
    throw err;
  }
  pat
    .prepare("UPDATE persons SET credential_hash = ?, credential_updated_at = ? WHERE person_id = ?")
    .run(hashPin(pin), nowIso(), person.person_id);
  // A credential change invalidates every existing session for that person.
  pat.prepare("UPDATE sessions SET revoked_at = ? WHERE lower(person_name) = lower(?) AND revoked_at IS NULL").run(nowIso(), personName);
  return { person: personName, updated_at: nowIso() };
}

const hasCredential = (personName) => {
  const row = db().prepare("SELECT credential_hash FROM persons WHERE lower(name) = lower(?)").get(personName);
  return Boolean(row && row.credential_hash);
};

// --- tokens -----------------------------------------------------------------
const sign = (payload) => crypto.createHmac("sha256", secret).update(payload).digest("hex");

function issueToken(sessionId, expiresEpoch) {
  const payload = `${TOKEN_PREFIX}.${sessionId}.${expiresEpoch}`;
  return `${payload}.${sign(payload)}`;
}

/** @returns {{ok:true, session:object}|{ok:false, code:string, reason:string}} */
function parseToken(token) {
  const raw = String(token || "").replace(/^Bearer\s+/i, "").trim();
  if (!raw) return { ok: false, code: "UNAUTHENTICATED", reason: "missing token" };
  const parts = raw.split(".");
  if (parts.length !== 4 || parts[0] !== TOKEN_PREFIX) return { ok: false, code: "UNAUTHENTICATED", reason: "malformed token" };
  const [, sessionId, expiresEpoch, signature] = parts;
  const expected = sign(`${TOKEN_PREFIX}.${sessionId}.${expiresEpoch}`);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, code: "UNAUTHENTICATED", reason: "bad signature" };
  }
  if (Number(expiresEpoch) * 1000 <= Date.now()) return { ok: false, code: "SESSION_EXPIRED", reason: "token expired" };

  const row = db().prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId);
  if (!row) return { ok: false, code: "UNAUTHENTICATED", reason: "unknown session" };
  if (row.revoked_at) return { ok: false, code: "SESSION_REVOKED", reason: "session revoked" };
  return { ok: true, session: row };
}

// --- sessions ---------------------------------------------------------------
function logAuthEvent({ personName = null, event, reason = null, sourceIp = null }) {
  try {
    db()
      .prepare("INSERT INTO auth_events (event_id, person_name, event, reason, source_ip) VALUES (?,?,?,?,?)")
      .run(crypto.randomUUID(), personName, event, reason, sourceIp);
  } catch (_) {
    // Auditing a failed login must never turn into a second failure.
  }
}

// Escalating delay per person, in memory: a local PIN has few possibilities, so the
// login path itself has to be slow rather than rely on the PIN's entropy.
const failures = new Map();
const MAX_FAILS = 5;
const LOCKOUT_MS = 60_000;

function lockedOut(personName) {
  const rec = failures.get(String(personName || "").toLowerCase());
  if (!rec) return false;
  if (Date.now() - rec.last > LOCKOUT_MS) {
    failures.delete(String(personName || "").toLowerCase());
    return false;
  }
  return rec.count >= MAX_FAILS;
}

/**
 * Log in. A person must exist AND have a credential: an unknown name and a wrong PIN
 * are the same failure, so the response cannot be used to enumerate the roster.
 * @returns {{token:string, expires_at:string, person:{name:string,role:string,origin:string}}}
 */
function login({ name, pin, sourceIp = null, userAgent = null }) {
  const personName = String(name || "").trim();
  if (!personName || !pin) {
    logAuthEvent({ personName: personName || null, event: "login_failed", reason: "missing name or pin", sourceIp });
    const err = new Error("name and pin are required");
    err.code = "BAD_REQUEST";
    err.status = 400;
    throw err;
  }
  if (lockedOut(personName)) {
    logAuthEvent({ personName, event: "login_failed", reason: "locked out", sourceIp });
    const err = new Error("too many failed attempts — wait a minute");
    err.code = "LOCKED_OUT";
    err.status = 429;
    throw err;
  }

  const row = db().prepare("SELECT person_id, name, role, credential_hash FROM persons WHERE lower(name) = lower(?)").get(personName);
  const ok = Boolean(row) && verifyPin(pin, row.credential_hash);
  if (!ok) {
    const key = personName.toLowerCase();
    const rec = failures.get(key) || { count: 0, last: 0 };
    failures.set(key, { count: rec.count + 1, last: Date.now() });
    logAuthEvent({ personName, event: "login_failed", reason: "invalid credential", sourceIp });
    const err = new Error("invalid credentials");
    err.code = "INVALID_CREDENTIALS";
    err.status = 401;
    throw err;
  }

  failures.delete(personName.toLowerCase());
  const sessionId = crypto.randomUUID();
  const expiresEpoch = Math.floor(Date.now() / 1000) + ttlHours * 3600;
  const expiresAt = new Date(expiresEpoch * 1000).toISOString().replace("T", " ").slice(0, 19);
  db()
    .prepare("INSERT INTO sessions (session_id, person_name, role, expires_at, source_ip, user_agent, origin) VALUES (?,?,?,?,?,?,?)")
    .run(sessionId, row.name, String(row.role || "").toLowerCase() || null, expiresAt, sourceIp, userAgent, "pin");
  logAuthEvent({ personName: row.name, event: "login_ok", sourceIp });

  return {
    token: issueToken(sessionId, expiresEpoch),
    expires_at: expiresAt,
    person: { name: row.name, role: String(row.role || "").toLowerCase() || null },
  };
}

function logout(sessionId, { personName = null, sourceIp = null } = {}) {
  db().prepare("UPDATE sessions SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL").run(nowIso(), sessionId);
  logAuthEvent({ personName, event: "logout", sourceIp });
  return { revoked: true };
}

const listSessions = ({ personName = null } = {}) =>
  db()
    .prepare(
      `SELECT session_id, person_name, role, issued_at, expires_at, revoked_at, origin
         FROM sessions ${personName ? "WHERE lower(person_name) = lower(?)" : ""}
        ORDER BY issued_at DESC LIMIT 50`
    )
    .all(...(personName ? [personName] : []));

const listAuthEvents = ({ limit = 50 } = {}) =>
  db().prepare("SELECT * FROM auth_events ORDER BY created_at DESC, rowid DESC LIMIT ?").all(Math.min(Number(limit) || 50, 500));

const purgeExpired = () => db().prepare("DELETE FROM sessions WHERE expires_at < datetime('now', '-1 day')").run().changes;

module.exports = {
  configure,
  hashPin,
  verifyPin,
  setCredential,
  hasCredential,
  login,
  logout,
  parseToken,
  issueToken,
  listSessions,
  listAuthEvents,
  purgeExpired,
  logAuthEvent,
  _failures: failures,
  DEFAULT_TTL_HOURS,
};
