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

  // --- the rest of the movement family ------------------------------------
  // Same shape as the receipt: one movement per line, a cost per line, a location
  // that must exist. The DIRECTION differs (and therefore the accounts), which is
  // why each is its own recipe rather than a parameter on one.
  "WRDOC.ISSUE": {
    family: "warehouse",
    from: ["material_issue"],
    per_line: true,
    fields: {
      doc_date: { from: "field", key: "document_date", fallback: "invoice_date" },
      currency: { from: "field", key: "currency", fallback: "functional" },
      item_id: { from: "line", key: "object_id" },
      quantity: { from: "line", key: "quantity" },
      uom: { from: "line", key: "uom", fallback: "each" },
      unit_cost: { from: "line", key: "unit_price" },
      warehouse_id: { from: "warehouse" },
      production_order_id: { from: "work_order" },
      issued_date: { from: "field", key: "issued_date", fallback: "document_date" },
    },
    envelope: ["posting_period", "doc_number"],
  },

  "WRDOC.PROD_RCV": {
    family: "warehouse",
    from: ["production_receipt"],
    per_line: true,
    fields: {
      doc_date: { from: "field", key: "document_date", fallback: "invoice_date" },
      currency: { from: "field", key: "currency", fallback: "functional" },
      item_id: { from: "line", key: "object_id" },
      quantity: { from: "line", key: "quantity" },
      uom: { from: "line", key: "uom", fallback: "each" },
      unit_cost: { from: "line", key: "unit_price" },
      warehouse_id: { from: "warehouse" },
      production_order_id: { from: "work_order" },
      received_date: { from: "field", key: "received_date", fallback: "document_date" },
    },
    envelope: ["posting_period", "doc_number"],
  },

  "WRDOC.SHIP": {
    family: "warehouse",
    from: ["shipping_note"],
    per_line: true,
    fields: {
      doc_date: { from: "field", key: "document_date", fallback: "invoice_date" },
      currency: { from: "field", key: "currency", fallback: "functional" },
      item_id: { from: "line", key: "object_id" },
      quantity: { from: "line", key: "quantity" },
      uom: { from: "line", key: "uom", fallback: "each" },
      unit_cost: { from: "line", key: "unit_price" },
      warehouse_id: { from: "warehouse" },
      customer_name: { from: "field", key: "customer_name" },
      shipped_date: { from: "field", key: "dispatch_date", fallback: "document_date" },
    },
    envelope: ["posting_period", "doc_number"],
  },

  "WRDOC.TRANSFER": {
    family: "warehouse",
    from: ["transfer_note"],
    per_line: true,
    fields: {
      doc_date: { from: "field", key: "document_date", fallback: "invoice_date" },
      currency: { from: "field", key: "currency", fallback: "functional" },
      item_id: { from: "line", key: "object_id" },
      quantity: { from: "line", key: "quantity" },
      uom: { from: "line", key: "uom", fallback: "each" },
      unit_cost: { from: "line", key: "unit_price", optional: true },
      from_warehouse_id: { from: "warehouse", role: "from" },
      to_warehouse_id: { from: "warehouse", role: "to" },
      moved_date: { from: "field", key: "moved_date", fallback: "document_date" },
    },
    envelope: ["posting_period", "doc_number"],
  },

  "WRDOC.ADJUST": {
    family: "warehouse",
    from: ["stock_adjustment"],
    per_line: true,
    fields: {
      doc_date: { from: "field", key: "document_date", fallback: "invoice_date" },
      currency: { from: "field", key: "currency", fallback: "functional" },
      item_id: { from: "line", key: "object_id" },
      quantity_delta: { from: "line", key: "quantity" },
      unit_cost: { from: "line", key: "unit_price" },
      extended_cost: { from: "adjustment_amount" },
      warehouse_id: { from: "warehouse" },
      reason: { from: "adjustment_reason" },
    },
    envelope: ["posting_period", "doc_number"],
  },

  "WRDOC.GRN": {
    family: "warehouse",
    from: ["goods_receipt"],
    // A goods receipt is not one document. Each line received into stock is its own
    // movement, its own batch and its own pair of legs — a receipt note with two
    // items is two WRDOC.GRNs, and collapsing them would lose one item's cost.
    per_line: true,
    fields: {
      // COMMON requires doc_date and currency on every type, not only on the ones
      // that post money.
      doc_date: { from: "field", key: "document_date", fallback: "invoice_date" },
      currency: { from: "field", key: "currency", fallback: "functional" },
      item_id: { from: "line", key: "object_id" },
      quantity: { from: "line", key: "quantity" },
      uom: { from: "line", key: "uom", fallback: "each" },
      unit_cost: { from: "line", key: "unit_price" },
      warehouse_id: { from: "warehouse" },
      received_date: { from: "field", key: "received_date", fallback: "document_date" },
      po_reference: { from: "field", key: "po_number" },
      condition: { from: "condition" },
      batch: { from: "field", key: "delivery_note_reference", optional: true },
    },
    envelope: ["posting_period", "doc_number"],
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
/**
 * Assemble the Xdoc payloads for a document.
 *
 * Most documents become ONE Xdoc. A goods receipt does not: each received line is
 * its own movement, with its own batch and its own legs. Asking the caller to
 * split the receipt themselves would put the split back in a human's head, which
 * is the thing this module exists to avoid — so a `per_line` recipe returns one
 * assembly per line, all sharing the document's envelope.
 *
 * @returns {{count:number, per_line:boolean, items:object[]}}
 */
function assembleBatch(documentId, { xdocType = null, overrides = {}, corpus = null, docNumber = null, overrideSource = "model" } = {}) {
  // A document number belongs to the posting, and a batch needs one per movement:
  // the caller may pass a base number, and each movement gets it suffixed below.
  const base = { ...(docNumber ? { doc_number: docNumber } : {}), ...overrides };
  const src = overrideSource;
  const record = extractionFor(documentId);
  if (!record) return { count: 0, per_line: false, items: [assemble(documentId, { xdocType, overrides: base, corpus })] };

  const candidates = xdocs.classify({ document_type: record.document_type, fields: record.extraction.fields || {} });
  const type = xdocType || candidates[0] || null;
  const recipe = type ? RECIPES[type] : null;
  if (!recipe || !recipe.per_line) {
    return { count: 1, per_line: false, items: [assemble(documentId, { xdocType, overrides: base, corpus, overrideSource: src })] };
  }

  const lineItems = overrides.line_items || record.extraction.line_items || [];
  if (!lineItems.length) {
    return { count: 1, per_line: true, items: [assemble(documentId, { xdocType, overrides, corpus, overrideSource: src })] };
  }

  // One assembly per line, each told which line it is. The envelope is shared; the
  // line's own values are not overridable by a document-level override, because a
  // single quantity cannot stand for several movements.
  const items = lineItems.map((line, idx) => {
    const lineOverrides = { ...base };
    delete lineOverrides.line_items;
    // Each movement is its own document, so a shared base number becomes -1, -2 …
    // Two movements under one number would make one of them unfindable.
    if (docNumber) lineOverrides.doc_number = `${docNumber}-${idx + 1}`;
    return assemble(documentId, { xdocType, overrides: lineOverrides, corpus, line: { index: idx, item: line }, overrideSource: src });
  });
  return { count: items.length, per_line: true, items };
}

function assemble(documentId, opts = {}) {
  const { xdocType = null, overrides = {}, corpus = null, line = null } = opts;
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
  // Debug_1 H4: these values were labelled "supplied by the reviewer" even when the
  // assistant supplied them, so a reviewer saw a false provenance. The caller now says
  // where an override came from, and the label follows: a model correction must never be
  // presented as a human one.
  const overrideSource = opts?.overrideSource === "reviewer" ? "reviewer" : "model";
  const overrideNote =
    overrideSource === "reviewer"
      ? "supplied by the reviewer, not read from the document"
      : "supplied by the assistant during assembly — NOT read from the document and not yet reviewed by a person";
  for (const [field, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    payload[field] = value;
    provenance[field] = { source: `override(${overrideSource})`, note: overrideNote };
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
      if (spec.fallback === "invoice_date" && (fields.document_date?.value || fields.invoice_date?.value)) {
        const v = fields.document_date?.value || fields.invoice_date?.value;
        payload[field] = v;
        provenance[field] = { source: fields.document_date ? "fields.document_date" : "fields.invoice_date" };
        continue;
      }
      if (spec.fallback === "document_date" && fields.document_date?.value) {
        payload[field] = fields.document_date.value;
        provenance[field] = { source: "fields.document_date", note: `no ${spec.key} printed; the document date is taken as the receipt date` };
        warnings.push({ code: "DATE_FROM_DOCUMENT", field, message: `${field} was not printed; the document date ${fields.document_date.value} is used` });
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
      if (spec.optional) {
        provenance[field] = { source: "absent", note: `the document does not state ${spec.key}` };
        continue;
      }
      contentBlockers.push({ code: "FIELD_NOT_SOURCED", field, key: spec.key, message: `"${field}" is required but the document does not state ${spec.key}` });
      continue;
    }

    if (spec.from === "line") {
      // Only meaningful in a per-line recipe: the value comes from THIS line.
      const item = line?.item;
      if (!item) {
        contentBlockers.push({ code: "NO_LINE_CONTEXT", field, message: `"${field}" is read from a line, but this assembly has no line (use assembleBatch)` });
        continue;
      }
      let value;
      if (spec.key === "object_id") value = item.resolved?.object_id || null;
      else value = item[spec.key] ?? null;
      if (value === null || value === undefined || value === "") {
        if (spec.fallback === "each") {
          payload[field] = "EA";
          provenance[field] = { source: "constant", note: "the line prints no unit of measure" };
          continue;
        }
        contentBlockers.push({
          code: "LINE_FIELD_NOT_SOURCED",
          field,
          line_no: line.index + 1,
          message: `line ${line.index + 1} does not state ${spec.key}${spec.key === "object_id" ? " (the line did not resolve to an inventory object)" : ""}`,
        });
        continue;
      }
      payload[field] = String(value);
      provenance[field] = {
        source: `line_items[${line.index}].${spec.key}`,
        page: item.evidence?.[0]?.page ?? null,
        quote: item.description ? String(item.description).slice(0, 160) : null,
      };
      continue;
    }

    if (spec.from === "warehouse") {
      // A movement points at a warehouse row or it does not happen. The paper says
      // "D"; only the master can say which UUID that is. A transfer names TWO
      // locations, and taking the same one for both would move stock nowhere.
      const warehouses = require("./warehouses");
      const role = spec.role || "single";
      const stated =
        role === "from"
          ? fields.from_warehouse_code?.value || fields.warehouse_code?.value || null
          : role === "to"
            ? fields.to_warehouse_code?.value || fields.warehouse_code?.value || null
            : fields.warehouse_code?.value || null;
      const resolved = stated ? warehouses.resolve(stated) : null;
      if (resolved) {
        payload[field] = resolved.warehouse_id;
        provenance[field] = { source: `warehouses.${resolved.via}`, code: resolved.code, name: resolved.name };
      } else {
        contentBlockers.push({
          code: stated ? "WAREHOUSE_UNRESOLVED" : role === "single" ? "WAREHOUSE_NOT_STATED" : `WAREHOUSE_${role.toUpperCase()}_NOT_STATED`,
          field,
          message: stated
            ? `the document names warehouse "${stated}", which is not in the warehouse master (provisioned: ${warehouses.list().map((w) => w.code).join(", ") || "none"})`
            : `the document does not say which warehouse is the ${role === "single" ? "receiving" : role} location`,
        });
      }
      continue;
    }

    if (spec.from === "work_order") {
      // Same rule as the warehouse: the paper prints a key, the system has a row,
      // and a movement into a work order that does not exist is stock sent nowhere.
      const key = String(fields.production_order_ref?.value || "").trim();
      if (!key) {
        contentBlockers.push({ code: "WORK_ORDER_NOT_STATED", field, message: "the document does not name the production order the stock moved for" });
        continue;
      }
      const row = db().prepare("SELECT work_order_id, item_id, status FROM work_orders WHERE work_order_id = ?").get(key);
      if (!row) {
        contentBlockers.push({
          code: "WORK_ORDER_UNRESOLVED",
          field,
          message: `the document names work order ${key}, which is not open in the system`,
        });
        continue;
      }
      payload[field] = row.work_order_id;
      provenance[field] = { source: "work_orders", work_order_id: row.work_order_id, status: row.status };
      if (row.item_id && line?.item?.resolved?.object_id && row.item_id !== line.item.resolved.object_id) {
        warnings.push({
          code: "WORK_ORDER_ITEM_MISMATCH",
          field: "item_id",
          message: `the movement is for ${line.item.resolved.sku || line.item.resolved.object_id} but work order ${key} is for another item`,
        });
      }
      continue;
    }

    if (spec.from === "adjustment_amount") {
      // An adjustment's amount is |delta| × cost: a leg amount is a magnitude and
      // the direction is the side. Booking a negative debit would flip the entry
      // while still balancing, which no control downstream would notice.
      const delta = overridden.has("quantity_delta") ? overrides.quantity_delta : line?.item?.quantity;
      const cost = overridden.has("unit_cost") ? overrides.unit_cost : line?.item?.unit_price;
      const d = toMinor(delta);
      const c = toMinor(cost);
      if (d == null || c == null) {
        contentBlockers.push({
          code: "ADJUSTMENT_INCOMPLETE",
          field,
          line_no: line ? line.index + 1 : null,
          message: `the adjustment needs both a signed quantity and a unit cost to value it (quantity ${delta ?? "—"}, cost ${cost ?? "—"})`,
        });
        continue;
      }
      const magnitude = (d < 0n ? -d : d) * c / 100n;
      payload.extended_cost = fromMinor(magnitude);
      // The sign decides which entry is posted — see the type's legs.
      payload.overage = d > 0n ? 1 : 0;
      payload.no_overage = d > 0n ? 0 : 1;
      provenance[field] = {
        source: "computed(|quantity_delta| × unit_cost)",
        note: d > 0n ? "an overage: Dr 1200 / Cr 5100" : "a shrinkage: Dr 5100 / Cr 1200",
      };
      continue;
    }

    if (spec.from === "adjustment_reason") {
      // The catalog enumerates the reasons a stock adjustment may have. A free-text
      // reason is not accepted, because "other" makes the reason unexplainable.
      const ALLOWED = ["count_variance", "damage", "scrap", "expiry", "theft"];
      const raw = String(fields.adjustment_reason?.value || "").toLowerCase().replace(/[^a-z]+/g, "_").replace(/^_|_$/g, "");
      const matched =
        ALLOWED.find((r) => raw === r) ||
        (/count|variance|shortage|overage/.test(raw) ? "count_variance" : /damag|break/.test(raw) ? "damage" : /scrap|obsolete/.test(raw) ? "scrap" : /expir|perish/.test(raw) ? "expiry" : /theft|stolen|shrink/.test(raw) ? "theft" : null);
      if (matched) {
        payload.reason = matched;
        provenance[field] = { source: "derived(document text)", from: raw || null, note: `mapped to ${matched}` };
      } else {
        contentBlockers.push({
          code: "ADJUSTMENT_REASON_UNDETERMINED",
          field,
          message: `the document states no recognised adjustment reason (allowed: ${ALLOWED.join(", ")})`,
        });
      }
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

    if (spec.from === "condition") {
      // "Accepted"/"received" without a damage note is `ok`. A receipt that says
      // damaged or partial must not be booked as complete stock.
      const receiptText = String(text).toLowerCase();
      const damaged = /damaged|broken|crushed|short[ -]?delivered/.test(receiptText);
      const partial = /partial(?:ly)? (?:delivered|received)|short shipment/.test(receiptText);
      payload[field] = damaged ? "damaged" : partial ? "partial" : "ok";
      provenance[field] = { source: "derived(document text)", note: damaged ? "the receipt mentions damage" : partial ? "the receipt mentions a partial delivery" : "no damage or shortage is recorded" };
      if (payload[field] !== "ok") {
        warnings.push({ code: "RECEIPT_NOT_CLEAN", field, message: `condition recorded as ${payload[field]} — a followup is required before the invoice is matched` });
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

module.exports = { assemble, assembleBatch, assembleLines, reverseChargeFor, threeWayMatch, RECIPES, RECIPE_TYPES, extractionFor, countryOf, EU };
