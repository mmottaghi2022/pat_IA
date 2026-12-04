// ============================================================================
// Claim derivation: extraction output -> structured, traceable claims.
//
// Where this sits in the pipeline (nothing new is invented):
//
//   accept()            documents/pipeline.js   original file -> var/documents, sha256
//   processDocument()   docling.js              conversion -> docling_json + markdown artifacts
//   extract()           extract.js              fields, each with page-level evidence[]
//   deriveClaims()      here                    fields -> claims (this file)
//   writeClaimsBundle() here                    claims -> var/documents/<id>/claims.json artifact
//   patia-index         crates/patia-retrieval  bundle -> rag.node (PostgreSQL, as pat_app)
//   Engine::retrieve                            rag.node -> packet
//   conflict::assess                            packet items -> findings
//
// Two properties matter more than coverage:
//
//   1. NOTHING IS INVENTED. A claim exists only for a field the extractor actually produced. Dates, revisions,
//      supersession and effective periods are carried only when they were explicitly supplied; this module
//      never derives a revision from a filename, an upload time or text similarity, and never decides that a
//      newer upload supersedes an older document.
//   2. EVERY CLAIM IS TRACEABLE. A claim without a page is refused (the packet cites pages), and a claim whose
//      value cannot be found in its own evidence text is kept but marked `unverified` — the evidence is
//      preserved, the assertion is not promoted.
//
// Claims are *not* authoritative business facts. `status` says how far each one got:
//   extracted  — value found in the source span, normalised exactly, no ambiguity detected
//   ambiguous  — the source is readable but the value cannot be normalised with confidence
//   unverified — the value could not be located in the evidence text the extractor recorded
// ============================================================================

const crypto = require("crypto");

/**
 * Which extracted fields become claims, and what kind of value each one holds.
 *
 * Deliberately a short list of fields the extractor actually produces. A field that appears here but not in the
 * extraction simply produces no claim — the mapping is a statement about the *schema*, not about any document.
 */
const CLAIM_FIELDS = Object.freeze({
  total: { field: "total", kind: "money" },
  subtotal: { field: "subtotal", kind: "money" },
  tax: { field: "tax", kind: "money" },
  invoice_number: { field: "invoice_number", kind: "identifier" },
  po_number: { field: "po_number", kind: "identifier" },
  invoice_date: { field: "invoice_date", kind: "date" },
  due_date: { field: "due_date", kind: "date" },
});

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Collapse whitespace and lower-case, for locating a value inside its evidence text. */
function normaliseText(value) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Exact decimal normalisation. Returns { number, scale } as strings/integers — never a float.
 *
 * A float would make 0.1 + 0.2 a business dispute, and would silently equate 1200.00 with 1200.0000001.
 * Returns null when the text is not a plain decimal, so the caller can mark the claim ambiguous instead of
 * guessing.
 */
function normaliseDecimal(raw) {
  const cleaned = String(raw == null ? "" : raw)
    .replace(/\u00a0/g, " ")
    .trim()
    .replace(/(\d)[ ,'](?=\d{3}\b)/g, "$1"); // thousands separators only between digits
  if (!cleaned) return null;
  if (!/^[+-]?\d+(\.\d+)?$/.test(cleaned)) return null;
  const sign = cleaned.startsWith("-") ? "-" : "";
  const body = cleaned.replace(/^[+-]/, "");
  const [whole, fraction = ""] = body.split(".");
  let digits = (whole + fraction).replace(/^0+(?=\d)/, "");
  let scale = fraction.length;
  while (scale > 0 && digits.endsWith("0")) {
    digits = digits.slice(0, -1);
    scale -= 1;
  }
  if (digits === "") digits = "0";
  return { number: `${sign}${digits}`, scale };
}

/** Canonical decimal text: exact, no float, no trailing zeros ("925.00" -> "925"). */
function canonicalDecimal(raw) {
  const parsed = normaliseDecimal(raw);
  if (!parsed) return null;
  if (parsed.scale === 0) return parsed.number;
  const negative = parsed.number.startsWith("-");
  const digits = (negative ? parsed.number.slice(1) : parsed.number).padStart(parsed.scale + 1, "0");
  const whole = digits.slice(0, digits.length - parsed.scale);
  const fraction = digits.slice(digits.length - parsed.scale);
  return `${negative ? "-" : ""}${whole}.${fraction}`;
}

function isIsoDate(value) {
  const match = ISO_DATE.exec(String(value || ""));
  if (!match) return false;
  const [, y, m, d] = match;
  const month = Number(m);
  const day = Number(d);
  return month >= 1 && month <= 12 && day >= 1 && day <= 31 && Number(y) >= 1900 && Number(y) <= 2999;
}

/**
 * The subject a claim is about.
 *
 * An invoice number identifies the business object; without one, the document itself is the subject. This is not
 * a guess about relationships — it is the narrowest identity the document states about itself. Two scans of the
 * same invoice therefore share a subject, and two revisions of one document share it too (the engine compares
 * identity separately).
 */
function subjectFor({ invoiceNumber, documentId }) {
  const number = String(invoiceNumber || "").trim();
  if (number) return `invoice:${number}`;
  return `document:${documentId}`;
}

/**
 * Derive claims from one extraction payload.
 *
 * @param {object} extraction  the payload stored by extract.js: { fields, line_items, ... }
 * @param {object} meta        { documentId, revision?, supersedes?, effectiveFrom?, effectiveTo?, method? }
 * @returns {{claims: Array, skipped: Array}}
 */
function deriveClaims(extraction, meta = {}) {
  const documentId = meta.documentId;
  if (!documentId) throw new Error("deriveClaims requires a documentId: a claim without a document is not traceable");
  const fields = (extraction && extraction.fields) || {};
  const method = meta.method || extraction?.extractor || "heuristic-v1";

  const invoiceNumber = fields.invoice_number?.value ?? null;
  const subject = subjectFor({ invoiceNumber, documentId });
  const claims = [];
  const skipped = [];

  for (const [key, spec] of Object.entries(CLAIM_FIELDS)) {
    const found = fields[key];
    if (!found || found.value == null || found.value === "") {
      // Absent, not invented: no claim, and no placeholder.
      continue;
    }
    const evidence = Array.isArray(found.evidence) ? found.evidence : [];
    const page = evidence[0]?.page;
    if (!Number.isInteger(page) || page < 1) {
      // A claim that cannot be cited to a page is not usable as evidence, and inventing page 1 would be worse.
      skipped.push({ field: spec.field, value: String(found.value), reason: "no page-level evidence" });
      continue;
    }

    const sourceText = String(evidence[0].text || "");
    const evidenceTextPresent = normaliseText(sourceText).includes(normaliseText(found.value));

    let value = String(found.value);
    let status = "extracted";
    let reason = null;

    if (spec.kind === "money") {
      const canonical = canonicalDecimal(found.value);
      if (canonical == null) {
        status = "ambiguous";
        reason = "the amount is not a plain decimal, so it cannot be compared exactly";
      } else {
        value = canonical;
      }
    } else if (spec.kind === "date") {
      if (!isIsoDate(found.value)) {
        status = "ambiguous";
        reason = "the date is not an ISO date, so it cannot be placed on a timeline";
      }
    }

    // Traceability is checked against the span the extractor recorded, not against the document as a whole:
    // "the value appears somewhere in the file" is a much weaker statement than "the value appears in the line
    // this claim says it came from".
    if (!evidenceTextPresent && status === "extracted") {
      status = "unverified";
      reason = "the value was not found in the evidence text recorded for it";
    }

    claims.push({
      document_id: documentId,
      // Explicit only. Never derived from a filename, an upload timestamp or text similarity.
      revision: meta.revision ?? null,
      supersedes: meta.supersedes ?? null,
      page,
      self_ref: evidence[0].self_ref ?? null,
      subject,
      field: spec.field,
      kind: spec.kind,
      value,
      // Units and currency are separate attributes, never concatenated into the value: a conflict engine that
      // compares "1200 USD" with "1200 EUR" as one string cannot tell a currency difference from a price change.
      currency: found.currency ? String(found.currency).toUpperCase() : null,
      unit: found.unit ? String(found.unit) : null,
      effective_from: isIsoDate(meta.effectiveFrom) ? meta.effectiveFrom : null,
      effective_to: isIsoDate(meta.effectiveTo) ? meta.effectiveTo : null,
      source_text: sourceText.slice(0, 500),
      method,
      status,
      reason,
    });
  }

  return { claims, skipped, subject };
}

/** Canonical JSON: sorted keys, so the same claim always hashes to the same digest. */
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function claimHash(claim) {
  return crypto.createHash("sha256").update(canonicalJson(claim)).digest("hex");
}

/**
 * Build the bundle handed to the indexer.
 *
 * `content_sha256` covers the claims and the document identity, so the indexer can verify that what it is about
 * to write is what the pipeline produced. It is not a signature and is not treated as one.
 */
function buildBundle({ documentId, organisationId, tenantId, revision = null, supersedes = null,
                       effectiveFrom = null, effectiveTo = null, documentSha256 = null, extraction, method }) {
  const derived = deriveClaims(extraction, { documentId, revision, supersedes, effectiveFrom, effectiveTo, method });
  const claims = derived.claims.map((claim) => ({ ...claim, claim_hash: claimHash(claim) }));
  const bundle = {
    bundle_version: 1,
    tenant_id: tenantId ?? null,
    organisation_id: organisationId ?? null,
    document: {
      document_id: documentId,
      revision: revision ?? null,
      supersedes: supersedes ?? null,
      sha256: documentSha256 ?? null,
      effective_from: isIsoDate(effectiveFrom) ? effectiveFrom : null,
      effective_to: isIsoDate(effectiveTo) ? effectiveTo : null,
      // Stated so the indexer can refuse a bundle whose claims are not the ones that were hashed.
      extraction_method: method || extraction?.extractor || "heuristic-v1",
    },
    claims,
    skipped: derived.skipped,
  };
  bundle.content_sha256 = crypto.createHash("sha256").update(canonicalJson({ document: bundle.document, claims })).digest("hex");
  return bundle;
}

module.exports = {
  CLAIM_FIELDS,
  deriveClaims,
  buildBundle,
  normaliseDecimal,
  canonicalDecimal,
  isIsoDate,
  subjectFor,
  claimHash,
  canonicalJson,
};
