// ============================================================================
// ingest-agent.js — wires the existing pat agent (pat-ai.js) into ingestion.
//
// It is an ANALYST, not an actuator: it receives the document's extracted view and returns a review note with
// discrepancies and a recommended next step. It cannot post to the ledger, cannot change extraction, and cannot
// approve anything. Failure is non-fatal — ingestion must never depend on a model being reachable.
//
// This build is a TEST BENCH: the provider is deliberately enabled so the RAG side can be exercised and improved.
// Production deployments must set PAT_AGENT_ON_INGEST=0 until the data-sharing question is decided.
//   PAT_AGENT_ON_INGEST=0  disables it
//
// Anything the analyst is not confident about is routed to HIL, not silently accepted: a `review`/`reject`
// recommendation, a parse failure or a provider failure all create a document_failures row so the case is visible
// in the diagnostics queue and can be resolved (append-only history) by a human reviewer.
// ============================================================================
const path = require("node:path");
const R = path.join(__dirname, "..");

const SYSTEM = `You are Pat_IA — the document-understanding partner inside this organisation's ERP.
Your role at this point in the pipeline is INGESTION REVIEWER, and you are also the first stage of the
human-in-the-loop (HIL) triage:

  1. Read the extracted fields, line items and derived claims of ONE document.
  2. Judge whether they are internally consistent and complete enough to pass to indexing.
  3. If something is wrong or uncertain, say exactly what, and recommend review so a human HIL reviewer can
     resolve it. Never paper over a gap to make the document look clean.
  4. You do not extract, you do not decide accounting treatment, and you never approve payment.

Return ONLY JSON:
{"summary":string,"discrepancies":[string],"missing_fields":[string],
 "recommended_action":"accept|review|reject","rationale":string,"confidence":"low|medium|high"}

Rules:
- Report only what the supplied extraction shows; never invent a value, a supplier or a policy.
- If a monetary total disagrees with its line items, say so in discrepancies.
- "accept" means the extraction is internally consistent, NOT that the invoice is payable.
- "review" means a human must look: state the single most important reason in rationale.
- "reject" means the document cannot be understood from this extraction at all.
- Never invent a supplier, amount, policy or approval rule. If a rule you need is absent, say the rule is absent.`;
const VERSION = "ingest-agent-v1";

function available(env = process.env) {
  // Test bench: on unless explicitly disabled.
  if (String(env.PAT_AGENT_ON_INGEST ?? "1") === "0") return { configured: false, reason: "PAT_AGENT_ON_INGEST=0" };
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

/**
 * Route a case to HIL when the analyst is not confident: parse/provider failure, or a review/reject action.
 * Creates an append-only document_failures row so the case appears in the diagnostics queue. Returns the
 * failure id, or null when nothing needed routing.
 */
function routeToHil(pat, input, result) {
  const needsHil = result.state === "failed" || result.recommended_action === "review" || result.recommended_action === "reject";
  if (!needsHil) return null;
  try {
    const diag = require("./diagnostics.js");
    const classification = result.state === "failed"
      ? diag.CLASSES.EXTRACTION
      : (result.recommended_action === "reject" ? diag.CLASSES.SOURCE_MISSING : diag.CLASSES.AMBIGUITY);
    const rec = diag.record(pat, {
      document_id: input.documentId, organisation_id: input.organisationId || null,
      requirement_id: "ingest.review", query: "ingestion review", query_lang: "en",
      match_result: result.recommended_action || result.state,
      classification, classified_by: "analyst",
      evidence_refs: { prompt_version: VERSION, page_count: input.pageCount ?? null, model: process.env.PAT_AGENT_MODEL || "configured-provider" },
      processing_version: VERSION,
      notes: JSON.stringify({ summary: result.summary || null, discrepancies: result.discrepancies || [],
        missing_fields: result.missing_fields || [], rationale: result.rationale || null, reason: result.reason || null }).slice(0, 2000),
    });
    return rec.failure_id;
  } catch {
    return null;
  }
}

module.exports = { analyse, available, payload, parse, record, routeToHil, SYSTEM, VERSION };
