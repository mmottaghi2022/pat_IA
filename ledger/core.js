// ============================================================================
// ledger/core.js — which posting core executes an operation.
//
// Debug_1 D-CORE-1d, phase 3 of the Rust migration. Two implementations now agree on a
// corpus (scripts/conformance.js), so the next step is not "port more": it is to be able to
// *choose*, per operation, and to be able to choose back.
//
// The rule this file exists to enforce:
//
//   A posting is never retried across cores.
//
// Because a posting is not idempotent in the way an HTTP GET is: the ledger refuses a second
// event with the same (source_ref, event_type), but an operation without a source_ref has no
// such guard. So the switch has one hard safety property:
//
//   * `PAT_LEDGER_CORE=js`    (default) — the Rust service is not consulted at all.
//   * `PAT_LEDGER_CORE=rust`  — every operation goes to the service; a failure is a failure.
//   * `PAT_LEDGER_CORE=shadow` — JS posts, and the operation is ALSO sent to the Rust service
//     against a separate database, and the two results are compared. Nothing is routed; this
//     is the observation mode that a release candidate runs in first.
//
// There is deliberately no "try Rust, fall back to JS" mode. If the service accepted the
// operation and the answer was lost on the wire, a fallback would post it twice. A caller who
// wants resilience gets it from the ledger's own idempotency key, not from a retry across
// implementations.
// ============================================================================

const config = require("../documents/config");

const MODES = new Set(["js", "rust", "shadow"]);

function mode() {
  const raw = (process.env.PAT_LEDGER_CORE || "js").trim().toLowerCase();
  if (!MODES.has(raw)) {
    throw new Error(
      `PAT_LEDGER_CORE=${JSON.stringify(raw)} is not a mode (known: ${[...MODES].join(", ")})`
    );
  }
  return raw;
}

function serviceUrl() {
  return (process.env.PAT_LEDGER_URL || "http://127.0.0.1:4100").replace(/\/+$/, "");
}

function serviceToken() {
  const token = process.env.PAT_LEDGER_TOKEN || "";
  return token;
}

/** The JS core, loaded lazily so a Rust-only deployment does not need the module. */
function jsCore() {
  return require("./posting");
}

/**
 * Send one operation to the Rust posting service.
 *
 * One attempt, no retry — see the header. The HTTP status and body are returned as they
 * arrive so the caller sees the service's own refusal text, which is the same text the JS
 * core would produce (the conformance corpus compares acceptance *and* refusals).
 */
async function applyRust(op, { timeoutMs = 15000 } = {}) {
  const token = serviceToken();
  if (!token) {
    throw new Error(
      "PAT_LEDGER_TOKEN is not set: the Rust posting service refuses unauthenticated writes, and so does this client"
    );
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(`${serviceUrl()}/api/ledger/apply`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ op }),
      signal: controller.signal,
    });
  } catch (err) {
    // A transport failure is reported as such. It is NOT a reason to post with the other
    // core: the request may have been committed before the connection dropped.
    const reason = err?.name === "AbortError" ? `timed out after ${timeoutMs}ms` : err?.message;
    throw new Error(`ledger core unreachable at ${serviceUrl()} (${reason}) — nothing was retried`);
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch (_) {
    throw new Error(`ledger core returned ${response.status} with a non-JSON body: ${text.slice(0, 200)}`);
  }
  if (!response.ok || payload.ok === false) {
    throw new Error(payload.error || `ledger core refused the operation (HTTP ${response.status})`);
  }
  return payload.result ?? payload;
}

/** Health of the Rust service, for the status endpoint and for a pre-flight check. */
async function serviceHealth({ timeoutMs = 2000 } = {}) {
  try {
    const response = await fetch(`${serviceUrl()}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    const body = await response.json().catch(() => ({}));
    return { reachable: response.ok, status: response.status, ...body };
  } catch (err) {
    return { reachable: false, error: err?.message || String(err) };
  }
}

/**
 * Apply one operation through the configured core.
 *
 * @param {object} op  the operation, exactly as it would be passed to posting.apply
 * @param {{client?: object, timeoutMs?: number}} [options]
 */
async function apply(op, options = {}) {
  const selected = mode();
  if (selected === "js") return jsCore().apply(op);

  if (selected === "shadow") {
    const jsResult = await jsCore().apply(op);
    // The shadow call is best-effort and its divergence is reported, not acted on: the point
    // of shadow mode is to find disagreements in production shapes, not to change behaviour.
    try {
      const rsResult = await applyRust(op, { timeoutMs: options.timeoutMs });
      const sameShape = Object.keys(jsResult).sort().join(",") === Object.keys(rsResult).sort().join(",");
      if (!sameShape) {
        console.error(
          `[ledger] shadow divergence on ${op.operation_type}: JS {${Object.keys(jsResult).sort()}} vs Rust {${Object.keys(rsResult).sort()}}`
        );
      }
    } catch (err) {
      console.error(`[ledger] shadow call failed (the JS result stands): ${err.message}`);
    }
    return jsResult;
  }

  // mode === "rust"
  return applyRust(op, { timeoutMs: options.timeoutMs });
}

/**
 * A reversal is still a write, and in `rust` mode a write that the service does not yet
 * expose one-for-one (`posting.reverse({operationId, reason})` is a different shape from the
 * operation payload). It therefore stays with the JS core, and says so — the one thing this
 * module must never do is let a caller believe all writes went one way when they did not.
 */
async function reverse(args) {
  const selected = mode();
  if (selected === "rust") {
    console.warn(
      "[ledger] PAT_LEDGER_CORE=rust: reversals still execute in the JS core (same database, same DB-enforced invariants). Porting reverse() to the service is outstanding."
    );
  }
  return jsCore().reverse(args);
}

module.exports = { apply, applyRust, reverse, serviceHealth, mode, serviceUrl, MODES };

// `config` is required above for symmetry with the rest of the ledger package, which resolves
// its pool from it. This module needs no pool of its own: in every mode the work happens in
// the core, never here.
void config;
