// ============================================================================
// kernel/context-token.js — mint the execution-context assertion the Rust API verifies.
//
// Why this lives on the JavaScript side: the session layer (PIN → scrypt → HMAC session) already
// authenticates people here. The Rust platform must not authenticate people a second time — it
// verifies *this* assertion, then reads the person's memberships and permissions from PostgreSQL.
// So the assertion carries identity and scope only, never permissions:
//
//     { sub: person_id, ten: tenant_id, org: organisation_id, exp: unix seconds, jti: nonce }
//
// Wire format (verified by crates/patia-api/src/identity.rs):
//
//     v1.<base64url(payload JSON)>.<hex HMAC-SHA256(secret, "v1.<base64url payload>")>
//
// Four rules, each a way this goes wrong:
//
//   1. **No permissions in the payload.** Authority is read from `platform.membership` per request,
//      so a leaked or replayed token cannot escalate and a revoked membership takes effect at once.
//   2. **Short life.** 120 seconds by default, 300 maximum — the Rust side refuses anything longer.
//   3. **The secret is deployment configuration** (`PAT_CONTEXT_SECRET`), shared with the API. It is
//      not per-user and not stored in the browser.
//   4. **The nonce is unique.** It becomes the correlation id, so an audit event can be tied to the
//      request that caused it without trusting a client-supplied header.
// ============================================================================

const crypto = require("crypto");

const MAX_TTL_SECONDS = 300;
const DEFAULT_TTL_SECONDS = 120;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class ContextTokenError extends Error {
  constructor(message, code = "CONTEXT_TOKEN_INVALID") {
    super(message);
    this.name = "ContextTokenError";
    this.code = code;
  }
}

const base64url = (buffer) => Buffer.from(buffer).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function secretOrThrow(secret) {
  const value = secret || process.env.PAT_CONTEXT_SECRET || "";
  if (value.trim().length < 16) {
    throw new ContextTokenError(
      "PAT_CONTEXT_SECRET is not set (at least 16 characters), so no assertion can be signed",
      "CONTEXT_SECRET_MISSING"
    );
  }
  return value;
}

/**
 * Mint an assertion for one person, acting for one organisation.
 *
 * @param {{person: string, tenant: string, organisation: string, ttlSeconds?: number, secret?: string, now?: number}} args
 */
function sign({ person, tenant, organisation, ttlSeconds = DEFAULT_TTL_SECONDS, secret = null, now = null } = {}) {
  for (const [field, value] of [["person", person], ["tenant", tenant], ["organisation", organisation]]) {
    if (!UUID.test(String(value || ""))) throw new ContextTokenError(`${field} must be a UUID`, "CONTEXT_TOKEN_INVALID");
  }
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > MAX_TTL_SECONDS) {
    throw new ContextTokenError(`ttlSeconds must be 1..${MAX_TTL_SECONDS}`, "CONTEXT_TTL_INVALID");
  }
  const issuedAt = Number.isInteger(now) ? now : Math.floor(Date.now() / 1000);
  const claims = {
    sub: person,
    ten: tenant,
    org: organisation,
    exp: issuedAt + ttlSeconds,
    jti: crypto.randomUUID(),
  };
  const payload = base64url(Buffer.from(JSON.stringify(claims), "utf8"));
  const signature = crypto.createHmac("sha256", secretOrThrow(secret)).update(`v1.${payload}`).digest("hex");
  return { token: `v1.${payload}.${signature}`, claims };
}

/** Verify locally (tests and diagnostics). The API verifies again — this is not the boundary. */
function verify(token, { secret = null, now = null } = {}) {
  const parts = String(token || "").trim().split(".");
  if (parts.length !== 3 || parts[0] !== "v1") throw new ContextTokenError("malformed assertion", "CONTEXT_MALFORMED");
  const [, payload, signature] = parts;
  const expected = crypto.createHmac("sha256", secretOrThrow(secret)).update(`v1.${payload}`).digest("hex");
  const a = Buffer.from(signature, "hex");
  const b = Buffer.from(expected, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new ContextTokenError("the assertion is not signed by this deployment", "CONTEXT_BAD_SIGNATURE");
  }
  const claims = JSON.parse(Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  const at = Number.isInteger(now) ? now : Math.floor(Date.now() / 1000);
  if (!Number.isInteger(claims.exp) || claims.exp <= at) throw new ContextTokenError("the assertion has expired", "CONTEXT_EXPIRED");
  return claims;
}

module.exports = { sign, verify, ContextTokenError, MAX_TTL_SECONDS, DEFAULT_TTL_SECONDS };

// CLI: `node kernel/context-token.js <person> <tenant> <organisation> [ttl]` prints a token.
if (require.main === module) {
  const [person, tenant, organisation, ttl] = process.argv.slice(2);
  try {
    const { token } = sign({
      person,
      tenant,
      organisation,
      ttlSeconds: ttl ? Number(ttl) : DEFAULT_TTL_SECONDS,
    });
    process.stdout.write(`${token}\n`);
  } catch (err) {
    console.error(`${err.code || "ERROR"}: ${err.message}`);
    process.exit(1);
  }
}
