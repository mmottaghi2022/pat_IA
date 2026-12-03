// ============================================================================
// Request authentication — the gate in front of every /api route.
//
// Debug_1 K1: all 59 app routes were open; anyone who could reach the port could
// post to the ledger, reset the database, and choose which model the assistant used.
// K2: the SQLite database and the evidence files were served as static files.
//
// Three independent checks, all cheap:
//
//   1. AUTHENTICATED   — a bearer session token is required for /api/*. The session
//                        is the only identity; a request may not name its own persona.
//   2. SAME-SITE       — a state-changing request that carries an Origin header must
//                        come from this dashboard. Blocks a foreign page from driving
//                        the local API through the operator's browser (K1's CSRF path).
//   3. JSON-ONLY BODY  — state-changing requests must be application/json (uploads are
//                        the documented multipart exception), which removes the
//                        "simple request" class of cross-site POST entirely.
//
// The public allowlist is deliberately tiny: login, logout and health. Everything
// else — including /api/ingest — sits behind the gate.
// ============================================================================

const session = require("./session");

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Paths reachable without a session. */
const PUBLIC_PATHS = [
  /^\/api\/session$/, // login (POST) and whoami (GET) — whoami checks its own token
  /^\/api\/ingest\/health$/, // liveness only: no document data
];

const isPublic = (path) => PUBLIC_PATHS.some((re) => re.test(path));

function clientIp(req) {
  const raw = req.socket?.remoteAddress || "";
  return raw.replace(/^::ffff:/, "");
}

const isLoopback = (ip) => ip === "127.0.0.1" || ip === "::1" || /^127\./.test(ip);

function allowedOrigins() {
  const port = process.env.PORT || 4000;
  const list = [`http://localhost:${port}`, `http://127.0.0.1:${port}`, `http://[::1]:${port}`];
  if (process.env.PAT_ALLOWED_ORIGINS) {
    for (const o of process.env.PAT_ALLOWED_ORIGINS.split(",")) {
      const trimmed = o.trim();
      if (trimmed) list.push(trimmed.replace(/\/+$/, ""));
    }
  }
  return list;
}

/**
 * @param {{requireToken?: boolean, allowLoopbackAnonymous?: boolean}} opts
 *   requireToken            — default true. Set false only in a test harness.
 *   allowLoopbackAnonymous  — explicit opt-in for local read-only use (default false).
 */
function createAuthMiddleware({ requireToken = true, allowLoopbackAnonymous = false } = {}) {
  const origins = allowedOrigins();

  return function authenticate(req, res, next) {
    const path = req.path;

    // --- same-site + content-type checks (cheap, before any token work) -----
    if (STATE_CHANGING.has(req.method)) {
      const origin = req.get("origin");
      if (origin && !origins.includes(origin)) {
        return res.status(403).json({
          error: "cross-site request refused",
          code: "CROSS_SITE_BLOCKED",
          detail: `Origin ${origin} is not an allowed dashboard origin`,
        });
      }
      const ctype = String(req.get("content-type") || "").toLowerCase();
      const isJson = ctype.startsWith("application/json");
      // A document upload is the only legitimate non-JSON body, and only on the
      // ingest prefix. Allowing text/* everywhere would have re-opened the
      // "simple request" CSRF path this check exists to close.
      const isUpload = /^\/api\/ingest\//.test(path) && (
        /^multipart\/form-data/.test(ctype) ||
        /^application\/(pdf|octet-stream|xml)/.test(ctype) ||
        /^image\//.test(ctype) ||
        /^text\/(plain|markdown|xml)/.test(ctype)
      );
      if (!isJson && !isUpload) {
        return res.status(415).json({
          error: "state-changing requests must send JSON (or a document upload)",
          code: "UNSUPPORTED_MEDIA_TYPE",
          got: ctype || "(none)",
        });
      }
    }

    if (!requireToken || isPublic(path)) return next();

    const ip = clientIp(req);
    if (allowLoopbackAnonymous && isLoopback(ip)) return next();

    const verdict = session.parseToken(req.get("authorization"));
    if (!verdict.ok) {
      session.logAuthEvent({ event: "session_rejected", reason: `${verdict.code}: ${verdict.reason}`, sourceIp: ip });
      return res.status(401).json({ error: verdict.reason, code: verdict.code });
    }

    // The identity is the session. Anything the body claims is recorded and ignored —
    // rejecting outright would break clients that still echo it, and silently using
    // it is the defect this replaces.
    req.actor = {
      sessionId: verdict.session.session_id,
      name: verdict.session.person_name,
      role: verdict.session.role,
      claimed: req.body && req.body.persona ? req.body.persona : null,
    };
    if (req.actor.claimed && String(req.actor.claimed.name || "").toLowerCase() !== String(req.actor.name).toLowerCase()) {
      session.logAuthEvent({
        personName: req.actor.name,
        event: "session_rejected",
        reason: `body claimed to be ${req.actor.claimed.name}`,
        sourceIp: ip,
      });
      return res.status(403).json({
        error: "a request cannot act as another person",
        code: "IDENTITY_MISMATCH",
        detail: `session is ${req.actor.name}; the body claimed ${req.actor.claimed.name}`,
      });
    }
    return next();
  };
}

module.exports = {
  createAuthMiddleware,
  isPublic,
  isLoopback,
  clientIp,
  allowedOrigins,
  PUBLIC_PATHS,
  STATE_CHANGING,
};
