// ============================================================================
// Query Kernel — EXECUTE GATE
// The ONLY place a tool call is allowed to run. Validates args against the
// registry schema, checks mode/scope, delegates to the implementation, and
// writes a trace. No raw SQL from any LLM ever reaches the databases directly.
// ============================================================================

const { getTool } = require("./registry");
const authority = require("./authority");

/** Validate required args against the tool's schema. Returns an error string or null. */
/**
 * Validate a tool call against the registry schema.
 *
 * Debug_1 K4: this used to check only that required arguments were *present*, so a
 * string reached a SQL interval, a number arrived as "12abc", and an enum accepted
 * anything. The registry already declares every type — it was simply not read.
 */
function validateArgs(tool, args) {
  const required = tool.required || [];
  const missing = required.filter(
    (r) => args?.[r] === undefined || args?.[r] === null || args?.[r] === ""
  );
  if (missing.length) {
    return `Missing required argument(s): ${missing.join(", ")}`;
  }

  const props = tool.properties || {};
  for (const [name, value] of Object.entries(args || {})) {
    if (value === undefined || value === null) continue;
    const spec = props[name];
    if (!spec || !spec.type) continue; // undeclared extras are allowed, but untyped
    const bad = typeMismatch(name, value, spec);
    if (bad) return bad;
  }
  return null;
}

/** @returns {string|null} a message when the value does not match its declared type */
function typeMismatch(name, value, spec) {
  switch (spec.type) {
    case "integer": {
      if (!Number.isInteger(value)) return `"${name}" must be an integer`;
      if (spec.minimum !== undefined && value < spec.minimum) return `"${name}" must be ≥ ${spec.minimum}`;
      if (spec.maximum !== undefined && value > spec.maximum) return `"${name}" must be ≤ ${spec.maximum}`;
      return null;
    }
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return `"${name}" must be a number`;
      if (spec.minimum !== undefined && value < spec.minimum) return `"${name}" must be ≥ ${spec.minimum}`;
      if (spec.maximum !== undefined && value > spec.maximum) return `"${name}" must be ≤ ${spec.maximum}`;
      return null;
    }
    case "boolean":
      return typeof value === "boolean" ? null : `"${name}" must be true or false`;
    case "array":
      return Array.isArray(value) ? null : `"${name}" must be an array`;
    case "object":
      return value && typeof value === "object" && !Array.isArray(value) ? null : `"${name}" must be an object`;
    case "string": {
      if (typeof value !== "string") return `"${name}" must be a string`;
      if (spec.enum && !spec.enum.includes(value)) {
        return `"${name}" must be one of: ${spec.enum.join(", ")}`;
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * Run a tool call through the gate.
 * @param {{name:string, args:object}} toolCall
 * @param {object} persona          current persona { name, title, dept }
 * @param {Function} implementation  (toolCall, persona) => Promise<result>
 * @param {Function} trace           ({ name, args, result, mode, scope, ms }) => void
 */
async function execute(toolCall, persona, implementation, trace) {
  const { name, args } = toolCall || {};
  const tool = getTool(name);
  if (!tool) return { success: false, error: `Unknown tool: ${name}` };
  if (tool.enabled === false) return { success: false, error: `Tool disabled: ${name}` };

  // --- Authority: who is asking, and may they? ---------------------------
  // Runs before validation so an unauthorised caller learns nothing about the
  // schema. Role comes from `persons`, never from the request payload.
  const actor = authority.resolve(persona);
  const decision = authority.check(tool, actor);
  if (!decision.allowed && !decision.wouldBlock) {
    const denial = {
      success: false,
      code: decision.code,
      error: decision.message,
      tool: name,
      scope: tool.scope,
      actor: actor.name,
      role: actor.role,
    };
    if (typeof trace === "function") {
      try {
        // A refusal is evidence, not silence: it lands in pat_traces.
        trace({
          toolName: name,
          toolArgs: args,
          toolResult: denial,
          mode: tool.mode,
          scope: tool.scope,
          ms: 0,
          blocked: true,
          content: `denied ${name}: ${decision.message}`,
        });
      } catch (_) {}
    }
    return denial;
  }

  const validationError = validateArgs(tool, args);
  if (validationError) {
    return { success: false, error: validationError };
  }

  const startedAt = Date.now();
  let result;
  try {
    result = await implementation({ name, args }, persona);
  } catch (err) {
    result = { success: false, error: err.message };
  }

  if (typeof trace === "function") {
    try {
      trace({
        toolName: name,
        toolArgs: args,
        toolResult: result,
        mode: tool.mode,
        scope: tool.scope,
        ms: Date.now() - startedAt,
        // log mode: the call ran, but the trace still records that it should not have
        ...(decision.wouldBlock ? { blocked: true, content: `would_block ${name}: ${decision.message}` } : {}),
      });
    } catch (_) {
      // tracing must never break the tool result
    }
  }

  return result;
}

module.exports = { execute, validateArgs, typeMismatch, authority };
