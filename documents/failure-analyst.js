// ============================================================================
// Cloud-LLM failure analyst — a proposer, not an actuator.
//
// It receives one failed case (and optionally a batch) and returns a structured proposal: probable stage,
// evidence it actually saw, hypothesis, proposed correction, expected impact, verification cases. It cannot
// write a classification as `hil`, cannot modify extraction rules, the index or accounting data — the only way
// its output enters the record is through `diagnostics.review()`, called by a human.
//
// Provider-independent by construction: the caller injects `ask({system,user}) -> Promise<string>`. Nothing
// here reads an API key, opens a socket or knows a vendor name. If no provider is injected, it reports
// unavailable instead of pretending to have analysed anything.
// ============================================================================

const { CLASSES, VALID } = require("./diagnostics");

function available({ ask } = {}) {
  if (typeof ask !== "function") {
    return { configured: false, reason: "no LLM provider injected (pass ask({system,user}))" };
  }
  return { configured: true };
}

const SYSTEM = `You are a failure analyst for a document-processing pipeline.
You are given one failed document-understanding case: the document, the Docling artifact, the extraction output,
the claims produced, the Xdocs requirement, the retrieval trace and any human correction.

Rules:
- Separate what you OBSERVED in the supplied evidence from what you HYPOTHESISE. Never blur the two.
- Choose the probable failure stage from this closed list: ${Object.values(CLASSES).join(", ")}.
- If the evidence does not distinguish two stages, say so and list both.
- Propose a correction as a testable change, with the evaluation cases that would verify it.
- You may not claim your diagnosis is correct. A human reviewer decides.
- Answer as JSON: {"observed":[...],"hypotheses":[...],"probable_stage":"...","explanation":"...",
  "isolated_or_recurring":"isolated|recurring|unknown","proposed_correction":"...","expected_impact":"...",
  "verification_cases":[...],"uncertainties":[...]}`;

function buildPrompt({ failure, context }) {
  const f = failure || {};
  return [
    `Document: ${f.document_id || "unknown"} revision ${f.revision || "none"}`,
    `Xdocs requirement: ${f.requirement_id || "n/a"}`,
    `Query (${f.query_lang || "?"}): ${f.query || "n/a"}`,
    `Candidates: ${JSON.stringify(f.candidates || {})}`,
    `Sufficiency: ${f.sufficiency || "n/a"} | match result: ${f.match_result || "n/a"}`,
    `System classification (unconfirmed): ${f.classification || "n/a"}`,
    `Evidence refs: ${JSON.stringify(f.evidence_refs || {})}`,
    context ? `Extraction and Docling context:\n${JSON.stringify(context).slice(0, 12000)}` : "",
  ].filter(Boolean).join("\n");
}

/** Analyse one failure. Returns a proposal; it never persists anything. */
async function analyse({ failure, context, ask } = {}) {
  const a = available({ ask });
  if (!a.configured) throw new Error(`analyst unavailable: ${a.reason}`);
  const raw = await ask({ system: SYSTEM, user: buildPrompt({ failure, context }) });
  let parsed;
  try {
    const text = typeof raw === "string" ? raw : JSON.stringify(raw);
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch (err) {
    throw new Error(`analyst returned unparseable output: ${err.message}`);
  }
  const stage = parsed.probable_stage;
  if (!VALID.has(stage)) {
    throw new Error(`analyst proposed an unknown stage "${stage}"; refusing to record it`);
  }
  return {
    // Provenance is explicit: these are a machine's observations and hypotheses, not findings.
    observed: Array.isArray(parsed.observed) ? parsed.observed : [],
    hypotheses: Array.isArray(parsed.hypotheses) ? parsed.hypotheses : [],
    probable_stage: stage,
    explanation: parsed.explanation || null,
    isolated_or_recurring: ["isolated", "recurring", "unknown"].includes(parsed.isolated_or_recurring)
      ? parsed.isolated_or_recurring : "unknown",
    proposed_correction: parsed.proposed_correction || null,
    expected_impact: parsed.expected_impact || null,
    verification_cases: Array.isArray(parsed.verification_cases) ? parsed.verification_cases : [],
    uncertainties: Array.isArray(parsed.uncertainties) ? parsed.uncertainties : [],
    // Hard boundaries, enforced here rather than documented and hoped for.
    classified_by: "analyst",
    awaiting_human_confirmation: true,
    applies_automatically: false,
  };
}

module.exports = { available, analyse, buildPrompt, SYSTEM };
