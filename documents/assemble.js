// ============================================================================
// Xdoc assembly — from what the document SAYS to what the ledger would post.
//
// Before this module, `propose_document_action` took a payload the model had
// hand-built. That is the one thing an accounting system must never accept: the
// model would be choosing the net amount, the tax and the counterparty, and any
// transposition in those becomes a balanced-but-wrong journal entry that no
// control downstream can catch, because every control downstream trusts the
// envelope it is given.
//
// So the payload is now DERIVED. Every field has a declared source, and the
// source is one of:
//
//   field      a value the extractor read from the document, with its citation
//   lines      the resolved line items, summed in minor units
//   derived    computed here by a named, testable rule (reverse charge, match)
//   constant   a fact about the form, not about the document ("no discount")
//
// Three consequences, and they are the point:
//
//   1. Provenance is per field. A reviewer can see that gross_amount came from
//      `total` on page 1 and that reverse_charge came from the two VAT numbers,
//      not from a guess.
//   2. A field that cannot be sourced is a BLOCKER with the catalog's own
//      standard reference attached. Nothing is invented, and the reviewer is told
//      what to obtain rather than what the system assumed.
//   3. Assembly is replayable. The same document assembles to the same payload
//      today and in a year, because it re-reads the extraction and re-runs the
//      rules instead of remembering an answer.
// ============================================================================

const { db, getConfig } = require("./config");
const { toMinor, fromMinor } = require("./validate");
const xdocs = require("./xdocs");
const resolve = require("./resolve");

// --- VAT residency ----------------------------------------------------------
// EU member states, used only to decide whether two registrations are in the same
// VAT territory. Not a statement about the entity's tax residence, which the
// document itself provides through the two registration numbers.
const EU = new Set([
  "AT","BE","BG","HR","CY","CZ","DK","EE","FI","FR","DE","GR","EL","HU","IE","IT",
  "LV","LT","LU","MT","NL","PL","PT","RO","SK","SI","ES","SE",
]);

const countryOf = (vatId) => {
  const m = /^([A-Z]{2})/.exec(String(vatId || "").toUpperCase());
  return m ? m[1] : null;
};

/**
 * Reverse-charge position, from the two registration numbers on the document.
 *
 * The rule, in order:
 *   · the document states it ("reverse charge", "intra-community", "import") — the
 *     statement wins, because it is the parties' declared position;
 *   · two registrations in different EU states → intra_eu_b2b;
 *   · supplier outside the EU → import;
 *   · same country → none;
 *   · otherwise → undetermined, and the caller must block rather than assume.
 *     Assuming "none" on a 0% invoice understates input tax by the whole VAT
 *     amount; assuming "intra_eu_b2b" books a deduction nobody claimed.
 */
function reverseChargeFor({ supplierTaxId, recipientTaxId, corpus = "", taxAmount = null }) {
  const text = String(corpus).toLowerCase();
  const s = countryOf(supplierTaxId);
  const r = countryOf(recipientTaxId);

  const declared =
    /\bintra[- ]community\b/.test(text) && /\breverse charge\b/.test(text)
      ? "intra_eu_b2b"
      : /\breverse charge\b/.test(text) && /art(?:icle)?\.?\s*19[46]/.test(text)
        ? "intra_eu_b2b"
        : /\bimport (?:vat|declaration|entry)\b/.test(text)
          ? "import"
          : null;

  // A supplier who charged VAT did not reverse-charge. This is the signal every
  // ordinary domestic invoice carries, and it is stronger than silence.
  const tax = toMinor(taxAmount);
  const byTax = tax != null && tax > 0n ? "none" : null;

  const byResidency = !s || !r ? null : s === r ? "none" : EU.has(s) && EU.has(r) ? "intra_eu_b2b" : EU.has(r) && !EU.has(s) ? "import" : "none";

  const signals = [];
  if (declared) signals.push({ signal: "declared_statement", value: declared });
  if (byTax) signals.push({ signal: "tax_charged", value: byTax });
  if (byResidency) signals.push({ signal: "registration_countries", value: byResidency });

  const countries = { supplier_country: s, recipient_country: r };

  if (!signals.length) return { value: null, source: "undetermined", ...countries };

  const values = new Set(signals.map((x) => x.value));
  if (values.size > 1) {
    // Never silently pick one: this is a VAT position, and both readings change
    // the ledger.
    return { value: null, source: "conflict", conflict: { signals, ...countries }, ...countries };
  }

  return { value: signals[0].value, source: signals[0].signal, agree: signals.map((x) => x.signal), ...countries };
}

// --- three-way match --------------------------------------------------------
/**
 * Three-way match against the paperwork actually on file.
 *
 * The catalog's `match_result` is not an opinion: PO ↔ GRN ↔ invoice either all
 * exist and agree, or the invoice opens a review. So the rule is:
 *   · no purchase order on file with this reference        → unmatched
 *   · the order exists but no goods receipt               → unmatched
 *   · a line priced differently from the order            → price_variance
 *   · a line claiming more than was ordered or received    → quantity_variance
 *   · otherwise                                           → matched
 */
function threeWayMatch({ poReference, lines = [], itemLines = [] }) {
  if (!poReference) {
    return { value: "unmatched", source: "no_po_reference", detail: "the invoice carries no purchase order reference" };
  }

  const documentsOfType = (type) =>
    db()
      .prepare(
        `SELECT e.document_id, e.payload FROM document_extractions e
           JOIN documents d ON d.document_id = e.document_id
          WHERE e.document_type = ? AND d.status = 'validated'
          ORDER BY e.created_at DESC`
      )
      .all(type)
      .map((row) => {
        try {
          return { document_id: row.document_id, extraction: JSON.parse(row.payload) };
        } catch (_) {
          return null;
        }
      })
      .filter(Boolean);

  const sameRef = (extraction) => String(extraction?.fields?.po_number?.value || "").trim().toLowerCase() === String(poReference).trim().toLowerCase();

  const po = documentsOfType("purchase_order").find((d) => sameRef(d.extraction));
  if (!po) {
    return { value: "unmatched", source: "no_po_on_file", detail: `no validated purchase order carries ${poReference}` };
  }
  const grn = documentsOfType("goods_receipt").find((d) => sameRef(d.extraction));
  if (!grn) {
    return { value: "unmatched", source: "no_goods_receipt", detail: `${poReference} has no validated goods receipt` };
  }

  // Compare by resolved object first, SKU second: the paper key is the SKU, the
  // inventory key is the object.
  const key = (l) => l.resolved?.object_id || l.identifiers?.object_ids?.[0] || String(l.resolved?.sku || l.identifiers?.skus?.[0] || l.description || "").toLowerCase();
  const index = (extraction) => {
    const map = new Map();
    for (const item of extraction.line_items || []) {
      const r = resolve.resolveLine(item);
      const k = key({ ...item, resolved: r });
      const prev = map.get(k) || { quantity: 0n, unit_price: null };
      map.set(k, {
        quantity: prev.quantity + (toMinor(item.quantity) ?? 0n),
        unit_price: prev.unit_price ?? (String(item.unit_price ?? "").trim() || null),
      });
    }
    return map;
  };

  const ordered = index(po.extraction);
  const received = index(grn.extraction);
  const billed = index({ line_items: lines });
  const price = [];
  const quantity = [];

  for (const [k, line] of billed) {
    const o = ordered.get(k);
    if (!o) {
      quantity.push({ line: k, reason: "not on the purchase order" });
      continue;
    }
    if (o.unit_price && line.unit_price && toMinor(o.unit_price) !== toMinor(line.unit_price)) {
      price.push({ line: k, ordered: o.unit_price, invoiced: line.unit_price });
    }
    const r = received.get(k);
    const ceiling = r ? r.quantity : o.quantity; // billed beyond the receipt is the sharper finding
    if (line.quantity > ceiling) {
      quantity.push({ line: k, ceiling: fromMinor(ceiling), invoiced: fromMinor(line.quantity), basis: r ? "received" : "ordered" });
    }
  }

  const grnNumber =
    grn.extraction.fields?.receipt_number?.value ||
    grn.extraction.fields?.document_number?.value ||
    grn.extraction.fields?.invoice_number?.value ||
    grn.document_id;

  if (price.length) return { value: "price_variance", source: "po_comparison", details: price, po: po.document_id, grn: grn.document_id, grn_reference: grnNumber };
  if (quantity.length) return { value: "quantity_variance", source: "po_comparison", details: quantity, po: po.document_id, grn: grn.document_id, grn_reference: grnNumber };
  return { value: "matched", source: "po_grn_invoice", po: po.document_id, grn: grn.document_id, grn_reference: grnNumber };
}

// --- line items -------------------------------------------------------------
/**
 * Map resolved line items onto the catalog's line shape.
 *
 * The resolver has already answered "which inventory object is this". A line that
 * did not resolve keeps its description and its page: it is still a real claim on
 * the invoice, and dropping it would make the line total disagree with the net
 * amount — the exact failure that hides a missing receivable.
 */
function assembleLines(lineItems, { taxRate = null } = {}) {
  return (Array.isArray(lineItems) ? lineItems : []).map((item, idx) => {
    const resolved = item.resolved || resolve.resolveLine(item);
    const quantity = toMinor(item.quantity) != null ? String(item.quantity).trim() : null;
    const unitPrice = toMinor(item.unit_price) != null ? String(item.unit_price).trim() : null;
    const amount =
      toMinor(item.amount) != null
        ? String(item.amount).trim()
        : quantity && unitPrice
          ? fromMinor((toMinor(quantity) * toMinor(unitPrice)) / 100n) // ×100 to keep the scale right
          : null;
    return {
      line_no: idx + 1,
      description: item.description || resolved.name || "(no description)",
      quantity,
      uom: item.uom || null,
      unit_price: unitPrice,
      amount,
      tax_rate: taxRate,
      discount: "0.00",
      object_id: resolved.object_id || null,
      sku: resolved.sku || null,
      resolved_via: resolved.via || null,
      page: item.evidence?.[0]?.page ?? null,
    };
  });
}

// --- recipes ----------------------------------------------------------------
/**
 * One recipe per Xdoc type: which extraction field feeds which catalog field.
 *
 * A type without a recipe is not assembled at all. That is deliberate — a
 * half-invented recipe is worse than "not yet", because it looks authoritative.
 */
const RECIPES = {
  "ADOC.PUR.INVOICE": {
    family: "accounting",
    from: ["supplier_invoice", "invoice"],
    fields: {
      supplier_name: { from: "field", key: "vendor_name" },
      currency: { from: "field", key: "currency", fallback: "functional" },
      doc_date: { from: "field", key: "invoice_date" },
      // Which account absorbs the cost is decided by whether the goods were
      // received: 2100 (goods received, not invoiced) when a receipt exists,
      // 1200 (inventory) when the invoice arrives without one. The catalog's legs
      // key on exactly these two flags, so assembly must set exactly one.
      grn_reference: { from: "grn" },
      supplier_tax_id: { from: "field", key: "supplier_tax_id" },
      invoice_number: { from: "field", key: "invoice_number" },
      due_date: { from: "field", key: "due_date" },
      po_reference: { from: "field", key: "po_number" },
      net_amount: { from: "field", key: "subtotal", fallback: "sum_lines" },
      tax_amount: { from: "field", key: "tax", fallback: "zero" },
      gross_amount: { from: "field", key: "total", fallback: "net_plus_tax" },
      line_items: { from: "lines" },
      reverse_charge: { from: "reverse_charge" },
      match_result: { from: "match" },
    },
    // Envelope fields the catalog demands that no invoice prints. They are facts
    // about the posting, not about the paper, so they are supplied by the caller
    // (period from the tax point, number from the sequence) — never by the model.
    envelope: ["posting_period", "doc_number", "tax_point_date"],
  },
};

const RECIPE_TYPES = () => Object.keys(RECIPES);

// --- extraction access ------------------------------------------------------
function extractionFor(documentId) {
  const row = db()
    .prepare("SELECT document_type, extractor, extractor_version, payload, created_at FROM document_extractions WHERE document_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(documentId);
  if (!row) return null;
  try {
    return { ...row, extraction: JSON.parse(row.payload) };
  } catch (_) {
    return null;
  }
}

/** The document's text, for the rules that read the paper rather than a field. */
function corpusFor(documentId) {
  try {
    return (
      db()
        .prepare("SELECT GROUP_CONCAT(text, ' ') t FROM (SELECT text FROM document_chunks WHERE document_id = ? ORDER BY rowid)")
        .get(documentId)?.t || ""
    );
  } catch (_) {
    return "";
  }
}

// --- assembly ---------------------------------------------------------------
/**
 * Assemble the Xdoc payload for a document.
 *
 * @returns {{
 *   document_id:string, type_code:string|null, ok:boolean,
 *   payload:object, provenance:object, warnings:object[], blockers:object[],
 *   verdict:object|null
 * }}
 */
function assemble(documentId, { xdocType = null, overrides = {}, corpus = null } = {}) {
  const record = extractionFor(documentId);
  if (!record) {
    return {
      document_id: documentId,
      type_code: xdocType,
      ok: false,
      payload: {},
      provenance: {},
      warnings: [],
      blockers: [{ code: "NO_EXTRACTION", message: "the document has no extraction to assemble from" }],
      verdict: null,
    };
  }

  const extraction = record.extraction;
  const fields = extraction.fields || {};
  const text = corpus ?? corpusFor(documentId);

  // Which Xdoc does this document become? The document's own declared type decides;
  // the caller may name one explicitly, but never invent one that the declaration
  // does not bind to.
  const candidates = xdocs.classify({ document_type: record.document_type, fields });
  const type = xdocType || candidates[0] || null;
  const recipe = type ? RECIPES[type] : null;

  if (!type) {
    return {
      document_id: documentId,
      type_code: null,
      ok: false,
      payload: {},
      provenance: {},
      warnings: [],
      blockers: [
        {
          code: "NO_XDOC_FOR_DOCUMENT",
          message: `a ${record.document_type} document binds to no Xdoc type; nothing to post`,
        },
      ],
      verdict: null,
    };
  }
  // The declaration binds first. Asking for a type the document does not bind to
  // is a wrong question, and answering it with "no recipe" would hide that.
  if (xdocType && candidates.length && !candidates.includes(xdocType)) {
    return {
      document_id: documentId,
      type_code: xdocType,
      ok: false,
      payload: {},
      provenance: {},
      warnings: [],
      blockers: [
        {
          code: "TYPE_NOT_BOUND_TO_DOCUMENT",
          message: `a ${record.document_type} document binds to ${candidates.join(", ")}, not ${xdocType}`,
        },
      ],
      verdict: null,
    };
  }
  if (!recipe) {
    return {
      document_id: documentId,
      type_code: type,
      ok: false,
      payload: {},
      provenance: {},
      warnings: [],
      blockers: [
        {
          code: "NO_ASSEMBLY_RECIPE",
          message: `${type} has no assembly recipe: its payload cannot be derived from a document yet`,
          assembles: RECIPE_TYPES(),
        },
      ],
      verdict: null,
    };
  }

  const payload = {};
  const provenance = {};
  const warnings = [];
  const blockers = [];
  const contentBlockers = []; // content the document must supply
  const pending = [];         // envelope the POSTING must supply

  const money = (v) => (toMinor(v) == null ? null : String(v).trim());

  // Overrides come from the reviewer (a typo in the source, a number only the
  // posting knows) and from nowhere else — and they are recorded as overrides so a
  // later reader can tell what the paper said from what a person decided.
  const overridden = new Set(Object.keys(overrides).filter((k) => overrides[k] !== undefined));
  for (const [field, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    payload[field] = value;
    provenance[field] = { source: "override", note: "supplied by the reviewer, not read from the document" };
  }

  // Lines: the reviewer's rows if corrected, otherwise what the extractor read.
  // Everything downstream — the line sum, the tax rate, the match — must use the
  // SAME rows, or a correction would be checked against the data it replaced.
  const sourceLineItems = overridden.has("line_items") ? overrides.line_items : extraction.line_items || [];
  const lines = assembleLines(sourceLineItems, {});
  const lineSum = lines.reduce((sum, l) => sum + (toMinor(l.amount) ?? 0n), 0n);

  // Reverse charge and the match are document-level rules, not fields.
  const reverse = reverseChargeFor({
    supplierTaxId: fields.supplier_tax_id?.value,
    recipientTaxId: fields.recipient_tax_id?.value,
    corpus: text,
    taxAmount: fields.tax?.value,
  });
  // The reference the payload carries — including a reviewer's correction —
  // is what the match is performed against.
  const poReference = overrides.po_reference ?? fields.po_number?.value ?? null;
  const match = threeWayMatch({ poReference, lines: sourceLineItems });

  for (const [field, spec] of Object.entries(recipe.fields)) {
    if (overridden.has(field)) continue;

    if (spec.from === "field") {
      const hit = fields[spec.key];
      if (hit && hit.value !== undefined && hit.value !== null && hit.value !== "") {
        payload[field] = spec.key === spec.key && ["net_amount", "tax_amount", "gross_amount"].includes(field) ? money(hit.value) ?? hit.value : hit.value;
        provenance[field] = {
          source: `fields.${spec.key}`,
          page: hit.evidence?.[0]?.page ?? null,
          quote: hit.evidence?.[0]?.text ? String(hit.evidence[0].text).slice(0, 200) : null,
        };
        continue;
      }
      // Fallbacks are explicit, and each one leaves a mark.
      if (spec.fallback === "sum_lines" && lines.length) {
        payload[field] = fromMinor(lineSum);
        provenance[field] = { source: "sum(line_items)", note: `${lines.length} resolved lines summed in minor units` };
        warnings.push({ code: "FIELD_FROM_LINES", field, message: `${field} was not printed as a total; summed its ${lines.length} line items` });
        continue;
      }
      if (spec.fallback === "functional") {
        const configured = getConfig().functionalCurrency;
        payload[field] = configured;
        provenance[field] = { source: "config(functional_currency)", note: "the document prints no currency; the entity's functional currency is assumed" };
        warnings.push({ code: "CURRENCY_DEFAULTED", field, message: `no currency on the document; ${configured} assumed. Correct this if the document is in another currency.` });
        continue;
      }
      if (spec.fallback === "zero") {
        payload[field] = "0.00";
        provenance[field] = { source: "constant", note: "no tax figure on the document" };
        warnings.push({ code: "TAX_DEFAULTED_TO_ZERO", field, message: "the document prints no tax amount; it is recorded as 0.00, which is only correct for an exempt or reverse-charge supply" });
        continue;
      }
      if (spec.fallback === "net_plus_tax" && money(payload.net_amount) != null && money(payload.tax_amount) != null) {
        payload[field] = fromMinor(toMinor(payload.net_amount) + toMinor(payload.tax_amount));
        provenance[field] = { source: "computed(net_amount + tax_amount)" };
        warnings.push({ code: "FIELD_COMPUTED", field, message: `${field} was not printed; computed as net + tax` });
        continue;
      }
      contentBlockers.push({ code: "FIELD_NOT_SOURCED", field, key: spec.key, message: `"${field}" is required but the document does not state ${spec.key}` });
      continue;
    }

    if (spec.from === "lines") {
      if (!lines.length) {
        contentBlockers.push({ code: "NO_LINE_ITEMS", field, message: `"${field}" is required but no line item could be read` });
        continue;
      }
      const taxRate = money(payload.net_amount) != null && money(payload.tax_amount) != null && toMinor(payload.net_amount) !== 0n
        ? fromMinor((toMinor(payload.tax_amount) * 1000000n) / toMinor(payload.net_amount)) // percent, 6dp
        : null;
      payload[field] = assembleLines(sourceLineItems, { taxRate });
      provenance[field] = {
        source: "line_items(resolved)",
        rows: lines.length,
        resolved: lines.filter((l) => l.object_id).length,
        page: lines.find((l) => l.page != null)?.page ?? null,
      };
      continue;
    }

    if (spec.from === "reverse_charge") {
      if (reverse.value) {
        payload[field] = reverse.value;
        provenance[field] = { source: reverse.source, ...(reverse.supplier_country ? { supplier_country: reverse.supplier_country, recipient_country: reverse.recipient_country } : {}) };
      } else if (reverse.conflict) {
        const seen = reverse.conflict.signals.map((x) => `${x.signal}=${x.value}`).join(", ");
        contentBlockers.push({
          code: "REVERSE_CHARGE_CONFLICT",
          field,
          message: `the evidence disagrees on the reverse-charge position (${seen}). A person has to decide this one.`,
          detail: reverse.conflict,
        });
      } else {
        contentBlockers.push({
          code: "REVERSE_CHARGE_UNDETERMINED",
          field,
          message: `cannot determine the reverse-charge position: the document states neither the treatment nor both parties' VAT registrations (supplier ${reverse.supplier_country || "—"}, recipient ${reverse.recipient_country || "—"}). Guessing changes the input tax.`,
        });
      }
      continue;
    }

    if (spec.from === "grn") {
      if (match.grn_reference) {
        payload.grn_reference = match.grn_reference;
        provenance.grn_reference = { source: "goods_receipt", grn_document_id: match.grn, note: "the receipt the invoice is matched to" };
      } else {
        // `no_grn_reference` is not a negation of the condition — the catalog's
        // legs test for the PRESENCE of the flag, so it has to be set explicitly.
        payload.no_grn_reference = true;
        provenance.no_grn_reference = { source: "derived", note: "no validated goods receipt on file, so the cost goes straight to inventory (1200)" };
        warnings.push({ code: "NO_GOODS_RECEIPT", field: "grn_reference", message: "no goods receipt is on file: the invoice is posted to inventory rather than against the receipt accrual" });
      }
      continue;
    }

    if (spec.from === "match") {
      payload[field] = match.value;
      provenance[field] = { source: match.source, ...(match.po ? { po: match.po, grn: match.grn } : {}), ...(match.detail ? { detail: match.detail } : {}) };
      if (match.value !== "matched") {
        warnings.push({
          code: "THREE_WAY_MATCH_" + String(match.value).toUpperCase(),
          field,
          message: match.detail || `the invoice does not match the order and receipt (${match.value})`,
          details: match.details || null,
        });
      }
      continue;
    }
  }

  // --- the envelope: what the document determines, and what it cannot ------
  // A posting period and a tax point follow from the paper; a document NUMBER
  // does not — it is allocated when the entry is filed, because a rejected
  // proposal must not burn a sequence number.
  if (payload.tax_point_date === undefined) {
    const stated = fields.tax_point_date?.value || fields.chargeable_event_date?.value || fields.invoice_date?.value || fields.document_date?.value;
    if (stated) {
      payload.tax_point_date = stated;
      provenance.tax_point_date = { source: fields.tax_point_date ? "fields.tax_point_date" : fields.invoice_date?.value === stated ? "fields.invoice_date" : "fields.document_date", note: "the tax point of a supply is the chargeable event / invoice date on the paper" };
    }
  }
  if (payload.posting_period === undefined && /^\d{4}-\d{2}/.test(String(payload.tax_point_date || ""))) {
    payload.posting_period = String(payload.tax_point_date).slice(0, 7);
    provenance.posting_period = { source: "derived(tax_point_date)", note: "the period the tax point falls in" };
  }
  for (const field of recipe.envelope) {
    if (payload[field] === undefined || payload[field] === null || payload[field] === "") pending.push(field);
  }

  // --- arithmetic that must hold before anyone signs ----------------------
  // A balanced entry can still be economically wrong. These two checks are the
  // ones that catch a transposed digit while it is still cheap.
  if (lines.length && money(payload.net_amount) != null) {
    const net = toMinor(payload.net_amount);
    if (lineSum !== 0n && net != null && lineSum !== net) {
      contentBlockers.push({
        code: "LINE_SUM_MISMATCH",
        message: `the ${lines.length} line items total ${fromMinor(lineSum)} but the document states a net amount of ${payload.net_amount}`,
        difference: fromMinor(net - lineSum),
      });
    }
  }
  if (money(payload.net_amount) != null && money(payload.tax_amount) != null && money(payload.gross_amount) != null) {
    const sum = toMinor(payload.net_amount) + toMinor(payload.tax_amount);
    if (sum !== toMinor(payload.gross_amount)) {
      contentBlockers.push({
        code: "ENVELOPE_MISMATCH",
        message: `net ${payload.net_amount} + tax ${payload.tax_amount} = ${fromMinor(sum)}, but the document states a gross of ${payload.gross_amount}`,
        difference: fromMinor(toMinor(payload.gross_amount) - sum),
      });
    }
  }

  // --- the catalog has the last word -------------------------------------
  const verdict = xdocs.validate(type, payload);

  // Values that only the posting can supply, distinct from values the DOCUMENT
  // failed to give. The difference matters: a missing net amount is the paper's
  // fault and blocks the proposal; a missing FX rate is the treasury's job and
  // blocks the POSTING. Assembly will not invent an exchange rate any more than it
  // will invent a price.
  const needsInput = [];
  const verdictFailures = verdict.failures.filter((f) => {
    if (pending.includes(f.field) || blockers.some((b) => b.field === f.field)) return false;
    if (f.code === "FX_RATE_MISSING") {
      if (!needsInput.some((n) => n.field === f.field)) {
        needsInput.push({
          code: "FX_RATE_REQUIRED",
          field: f.field,
          message: f.message,
          reason: "a rate for the tax point must come from treasury or a rate feed; assembly does not invent exchange rates",
        });
      }
      return false;
    }
    if (f.code === "MISSING_ENVELOPE_FIELD" && pending.includes(f.field)) return false;
    return true;
  });

  const allBlockers = [...contentBlockers, ...verdictFailures.map((f) => ({ code: f.code, field: f.field || null, message: f.message, standard_ref: f.standard_ref || null }))];

  return {
    document_id: documentId,
    type_code: type,
    document_type: record.document_type,
    extractor: `${record.extractor}@${record.extractor_version}`,
    // `ok` answers "is the payload faithful to the document and internally
    // consistent?" — the question assembly owns. `postable` adds the envelope and
    // the catalog's own verdict, which the posting step completes.
    ok: contentBlockers.length === 0 && allBlockers.length === 0,
    postable: contentBlockers.length === 0 && allBlockers.length === 0 && pending.length === 0 && needsInput.length === 0 && verdict.ok,
    payload,
    provenance,
    warnings,
    blockers: allBlockers,
    pending_envelope: pending,
    needs_input: needsInput,
    verdict,
  };
}

module.exports = { assemble, assembleLines, reverseChargeFor, threeWayMatch, RECIPES, RECIPE_TYPES, extractionFor, countryOf, EU };
