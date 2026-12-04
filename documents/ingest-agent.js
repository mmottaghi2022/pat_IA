// ============================================================================
// ingest-agent.js — wires the existing pat agent (pat-ai.js) into ingestion.
//
// It is an ANALYST, not an actuator: it receives the document's extracted view and returns a review note with
// discrepancies and a recommended next step. It cannot post to the ledger, cannot change extraction, and cannot
// approve anything. Failure is non-fatal — ingestion must never depend on a model being reachable.
//
// Off by default: enabling it sends document text to the agent's configured provider on every ingestion, which
// the platform's own rule forbids for customer evidence. One env var turns it on deliberately:
//   PAT_AGENT_ON_INGEST=1
// ============================================================================
const path = require("node:path");
const R = path.join(__dirname, "..");

const SYSTEM = `You are Pat_IA's ingestion reviewer. You receive one document's extracted fields, its line items
and its derived claims. You do not extract and you do not decide accounting.

Return ONLY JSON:
{"summary":string,"discrepancies":[string],"missing_fields":[string],
 "recommended_action":"accept|review|reject","rationale":string,"confidence":"low|medium|high"}

Rules:
- Report only what the supplied extraction shows; never invent a value, a supplier or a policy.
- If a monetary total disagrees with its line items, say so in discrepancies.
- "accept" means the extraction is internally consistent, NOT that the invoice is payable.`;
const VERSION = "ingest-agent-v1";

function available(env = process.env) {
  if (String(env.PAT_AGENT_ON_INGEST || "") !== "1") return { configured: false, reason: "PAT_AGENT_ON_INGEST is not 1" };
  try {
    const ai = require(path.join(R, "pat-ai.js"));
    if (typeof ai.chat !== "function") return { configured: false, reason: "pat-ai has no chat()" };
    return { configured: true };
  } catch (e) {
    return { configured: false, reason: `agent unavailable: ${e.message}` };
  }
}

function payload({ documentId, filename, extraction, claims, pageCount }) {
  const f = extraction?.fields || {};
  const val = (k) => (f[k] && typeof f[k] === "object" ? f[k].value : f[k]) ?? null;
  return {
    document_id: documentId, filename: filename || null, pages: pageCount ?? null,
    fields: { vendor: val("vendor_name"), invoice_number: val("invoice_number"), invoice_date: val("invoice_date"),
      due_date: val("due_date"), currency: val("currency"), subtotal: val("subtotal"), tax: val("tax"), total: val("total") },
    line_items: (extraction?.line_items || []).slice(0, 40).map((i) => ({
      description: i.description, quantity: i.quantity, unit_price: i.unit_price, line_total: i.line_total, page: i.page })),
    claims: (claims || []).slice(0, 40).map((c) => ({ field: c.field, value: c.value, page: c.page })),
  };
}

function parse(raw) {
  const t = String(raw || "").replace(/```json|```/g, "").trim();
  const s = t.indexOf("{"), e = t.lastIndexOf("}");
  if (s < 0 || e <= s) return { ok: false, reason: "no JSON object in output" };
  try { return { ok: true, value: JSON.parse(t.slice(s, e + 1)) }; } catch (err) { return { ok: false, reason: err.message }; }
}

/**
 * Analyse one document. Returns { state: "analysed" | "skipped" | "failed", ... }.
 * Never throws: ingestion must continue when the model is unreachable.
 */
async function analyse(input, { chat = null } = {}) {
  const a = available();
  if (!a.configured) return { state: "skipped", reason: a.reason };
  const ai = chat ? { chat } : require(path.join(R, "pat-ai.js"));
  const body = payload(input);
  const started = Date.now();
  try {
    const res = await ai.chat(
      [{ role: "system", content: SYSTEM }, { role: "user", content: JSON.stringify(body) }],
      { model: process.env.PAT_AGENT_MODEL || undefined },
    );
    const text = typeof res === "string" ? res : (res?.content ?? res?.message?.content ?? "");
    const parsed = parse(text);
    if (!parsed.ok) return { state: "failed", reason: `unparseable model output: ${parsed.reason}`, ms: Date.now() - started, prompt_version: VERSION, document_id: input.documentId };
    return { state: "analysed", prompt_version: VERSION, ms: Date.now() - started, document_id: input.documentId, ...parsed.value };
  } catch (err) {
    return { state: "failed", reason: err.message, ms: Date.now() - started, prompt_version: VERSION, document_id: input.documentId };
  }
}

/** Persist the analysis as an audit row. Append-only, no accounting effect. */
function record(pat, input, result) {
  try {
    pat.prepare("INSERT INTO document_audit (document_id, action, actor, detail, created_at) VALUES (?,?,?,?,datetime('now'))")
      .run(input.documentId, "ingest_agent_analysis", "pat-agent", JSON.stringify({ ...result, prompt_version: VERSION }));
    return true;
  } catch {
    // no audit table / different column set: the analysis is still returned to the caller
    return false;
  }
}

module.exports = { analyse, available, payload, parse, record, SYSTEM, VERSION };
