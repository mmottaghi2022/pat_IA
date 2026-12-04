// ============================================================================
// Normalized finance/business extraction — application-owned model.
//
// Docling JSON is the canonical parsed representation and stays untouched on
// disk. This module derives the typed model Pat actually reasons over, and
// attaches EVIDENCE (page + snippet + Docling self_ref) to every field.
//
// Pluggable: register a different extractor (docling-graph, Ollama, ...) with
// registerExtractor(). Persistence, validation and approval do not care which
// one produced the model — only that it matches the same shape.
//
// Money is a decimal STRING here. No float ever touches an amount.
// ============================================================================

const { sanitizeText } = require("./intake");

const EXTRACTOR_VERSION = "1.0.0";
const DOC_TYPES = [
  "invoice", "supplier_invoice", "purchase_order", "goods_receipt",
  "proforma_invoice", "packing_list", "receipt", "bank_statement",
  "contract", "report", "unknown",
  // The rest of the warehouse movement family. Each is a movement, so each is read
  // per line; without a slot for them the classifier read a material issue note as
  // a "receipt" and a transfer note as nothing at all.
  "material_issue", "production_receipt", "shipping_note", "transfer_note",
  "stock_adjustment", "stock_count",
];

// --- money ------------------------------------------------------------------
/**
 * Normalize a human-written amount into a decimal string with 2 dp, using only
 * string operations (no IEEE-754 rounding errors).
 */
function normalizeAmount(raw) {
  if (raw == null) return null;
  let s = String(raw).trim();
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (/^-/.test(s)) {
    negative = true;
    s = s.slice(1);
  }
  s = s.replace(/[^\d.,]/g, "");
  if (!s) return null;

  // "8234.567.89" is a VAT registration number, not an amount. If the same
  // separator repeats, every group except the first must be exactly three digits
  // (thousands) or the final group must be the 1-2 digit decimal tail. Anything
  // else is an identifier that happened to look numeric (finding F1).
  const groups = s.split(/[.,]/);
  if (groups.length > 2) {
    // A thousands-grouped number never starts with a 4+ digit group, and every
    // middle group is exactly three digits. With one separator it is just a
    // decimal number ("1225.00"), so this only fires on grouping.
    if (groups[0].length > 3) return null;
    if (!groups.slice(1, -1).every((g) => g.length === 3)) return null;
  }

  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  let intPart, fracPart;

  if (lastComma > -1 && lastDot > -1) {
    const decimalSep = lastComma > lastDot ? "," : ".";
    const idx = Math.max(lastComma, lastDot);
    intPart = s.slice(0, idx).replace(/[.,]/g, "");
    fracPart = s.slice(idx + 1);
  } else if (lastComma > -1) {
    const after = s.slice(lastComma + 1);
    if (after.length === 3 && /^\d{3}$/.test(after)) {
      intPart = s.replace(/,/g, "");
      fracPart = "";
    } else {
      intPart = s.slice(0, lastComma);
      fracPart = s.slice(lastComma + 1);
    }
  } else if (lastDot > -1) {
    const after = s.slice(lastDot + 1);
    // A single dot with exactly 3 trailing digits is ambiguous ("1.234" EU
    // thousands vs "10.005" three-decimal price). Decimal wins: rounding to
    // 2dp is safer than silently multiplying an amount by 1000. Dot-grouped
    // thousands therefore need at least two separators ("1.234.567").
    const dots = (s.match(/\./g) || []).length;
    if (dots > 1) {
      intPart = s.replace(/\./g, "");
      fracPart = "";
    } else {
      intPart = s.slice(0, lastDot);
      fracPart = s.slice(lastDot + 1);
    }
  } else {
    intPart = s;
    fracPart = "";
  }

  intPart = intPart.replace(/\D/g, "") || "0";
  fracPart = fracPart.replace(/\D/g, "");

  // Round half-up on the digit string, never via Number().
  if (fracPart.length > 2) {
    const next = Number(fracPart[2]);
    fracPart = fracPart.slice(0, 2);
    if (next >= 5) {
      const bumped = (BigInt(intPart + fracPart) + 1n).toString().padStart(intPart.length + 2, "0");
      intPart = bumped.slice(0, bumped.length - 2);
      fracPart = bumped.slice(-2);
    }
  }
  fracPart = fracPart.padEnd(2, "0");
  intPart = intPart.replace(/^0+(?=\d)/, "");
  const sign = negative ? "-" : "";
  return `${sign}${intPart}.${fracPart}`;
}

/** Quantity: keep the digits, drop thousands separators, keep up to 4 decimals. */
function normalizeQuantity(raw) {
  // A sign is part of the quantity. "‑3" on a stock adjustment means stock left,
  // and dropping the sign turns a shrinkage into an overage — the same wrong entry
  // in the ledger that the adjustment's direction flags exist to prevent.
  const negative = /^\s*[-\u2212]/.test(String(raw || ""));
  const s = String(raw || "").replace(/[^\d.,]/g, "").replace(/,/g, "");
  if (!s) return null;
  const [i, f] = s.split(".");
  const int = (i || "0").replace(/^0+(?=\d)/, "");
  const magnitude = !f ? int : (() => {
    const frac = f.slice(0, 4).replace(/0+$/, "");
    return frac ? `${int}.${frac}` : int;
  })();
  return negative ? `-${magnitude}` : magnitude;
}

const CURRENCY_SYMBOL = { $: "USD", "€": "EUR", "£": "GBP", "¥": "JPY" };

function detectCurrency(text, fallback) {
  const codes = text.match(/\b(USD|EUR|GBP|JPY|CAD|AUD|CHF|CNY|INR|MXN)\b/);
  if (codes) return { currency: codes[1], evidenceText: text };
  const sym = text.match(/[$€£¥]/);
  if (sym) return { currency: CURRENCY_SYMBOL[sym[0]], evidenceText: text };
  return fallback ? { currency: fallback, evidenceText: text } : null;
}

// --- dates ------------------------------------------------------------------
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, "0");

function normalizeDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim().replace(/(\d)(st|nd|rd|th)\b/gi, "$1");

  let m = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;

  m = /(\d{1,2})[./-](\d{1,2})[./-](\d{4})/.exec(s);
  if (m) {
    let a = parseInt(m[1], 10);
    let b = parseInt(m[2], 10);
    // Ambiguous d/m vs m/d: assume day-first only when the first part cannot be a month.
    const day = a > 12 ? a : b > 12 ? b : a;
    const month = a > 12 ? b : b > 12 ? a : b;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return `${m[3]}-${pad(month)}-${pad(day)}`;
    return null;
  }

  m = /([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/.exec(s);
  if (m && MONTHS[m[1].slice(0, 3).toLowerCase()]) return `${m[3]}-${pad(MONTHS[m[1].slice(0, 3).toLowerCase()])}-${pad(m[2])}`;

  m = /(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})/.exec(s);
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) return `${m[3]}-${pad(MONTHS[m[2].slice(0, 3).toLowerCase()])}-${pad(m[1])}`;

  return null;
}

// --- document text index (for evidence) -------------------------------------
/**
 * Flatten Docling JSON into page-attributed text units. Docling puts page
 * numbers on `prov[0].page_no` and a stable identifier in `self_ref`.
 */
function buildTextIndex(doclingJson) {
  const units = [];
  const texts = Array.isArray(doclingJson?.texts) ? doclingJson.texts : [];
  for (const t of texts) {
    const text = sanitizeText(t?.text || "", 5000).trim();
    if (!text) continue;
    const prov = Array.isArray(t.prov) ? t.prov[0] : null;
    units.push({ text, page: prov?.page_no ?? null, self_ref: t.self_ref || null, bbox: prov?.bbox || null, kind: t.label || "text" });
  }
  const tables = Array.isArray(doclingJson?.tables) ? doclingJson.tables : [];
  for (const tb of tables) {
    const cells = Array.isArray(tb?.data?.table_cells) ? tb.data.table_cells : [];
    const text = sanitizeText(cells.map((c) => c.text).filter(Boolean).join(" | "), 5000).trim();
    if (!text) continue;
    const prov = Array.isArray(tb.prov) ? tb.prov[0] : null;
    units.push({ text, page: prov?.page_no ?? null, self_ref: tb.self_ref || null, bbox: prov?.bbox || null, kind: "table" });
  }
  return units;
}

/** Find the best evidence unit for a matched value (exact, then normalized, then substring). */
function findEvidence(units, needle, fallbackText) {
  if (!needle) return [];
  const target = String(needle).toLowerCase();
  const hits = [];
  for (const u of units) {
    if (u.text.toLowerCase().includes(target)) hits.push(u);
  }
  if (!hits.length) {
    const compact = target.replace(/\s+/g, "");
    for (const u of units) {
      if (u.text.toLowerCase().replace(/\s+/g, "").includes(compact)) hits.push(u);
    }
  }
  if (!hits.length && fallbackText) {
    return [{ page: null, text: sanitizeText(fallbackText, 300), self_ref: null }];
  }
  return hits.slice(0, 3).map((u) => ({ page: u.page, text: u.text.slice(0, 300), self_ref: u.self_ref }));
}

// --- classification ---------------------------------------------------------
function classify(ref, text) {
  const full = `${ref} ${text}`;

  // A document that declares its own type wins. The machine-readable block at the
  // foot of a document is the most reliable signal there is, and guessing against
  // it is how a proforma becomes a receivable (finding F6).
  // Markdown-escaped and emphasised forms both occur in Docling's output:
  // "Document type: supplier\_invoice", "**Document type:** invoice".
  const declared = /document\s*type\s*[:=]?\s*[*_`]*\s*([a-z_\\*`]+)/i.exec(full);
  const declaredType = declared ? declared[1].toLowerCase().replace(/[\\*`]/g, "") : null;
  if (declaredType && DOC_TYPES.includes(declaredType)) {
    return { type: declaredType, confidence: 0.99, scores: { declared: 1 } };
  }

  const t = `${ref} ${text}`.toLowerCase();
  const score = {
    invoice: 0,
    supplier_invoice: 0,
    purchase_order: 0,
    goods_receipt: 0,
    proforma_invoice: 0,
    packing_list: 0,
    receipt: 0,
    bank_statement: 0,
    contract: 0,
    report: 0,
    material_issue: 0,
    production_receipt: 0,
    shipping_note: 0,
    transfer_note: 0,
    stock_adjustment: 0,
    stock_count: 0,
  };
  const has = (re) => re.test(t);

  // F6: a proforma is an OFFER, not a receivable; a packing list carries no money.
  // A purchase order is a commitment, never a payable; a goods receipt is a
  // movement, never an invoice. Both were previously read as invoices (or as a
  // packing list) because the vocabulary had no slot for them.
  if (has(/(^|\n)\s*#*\s*purchase\s*order\s*($|\n)/i) || has(/\bcommitment to buy\b/)) score.purchase_order += 5;
  // "Purchase Order PO-2026-0151" appears in a GRN and in an invoice as a
  // REFERENCE. It is a tie-breaker, never a decider.
  if (has(/\bpurchase\s*order\b/)) score.purchase_order += 1;
  if (has(/\bgoods\s*receipt\b|\bgoods received\b|\bgrn\b/)) score.goods_receipt += 6;
  if (has(/\bsupplier\s*invoice\b/)) score.supplier_invoice += 5;

  if (has(/\bpro\s*-?\s*forma\b/)) score.proforma_invoice += 6;
  if (has(/\bnot an invoice\b|creates no receivable|must not be posted/)) score.proforma_invoice += 3;
  // Movement vocabulary. A movement note names its own direction, and getting the
  // direction wrong books stock in the opposite account — so these are weighted
  // above the generic "receipt"/"issue" words they share.
  if (has(/\bmaterial\s*(issue|requisition)\b|\bissue\s*(note|to production)\b|\bpicking\s*(list|slip)\b/)) score.material_issue += 6;
  if (has(/\bproduction\s*(receipt|receipts|completion)\b|\bfinished\s*goods?\s*(receipt|into stock)\b|\bbackflush\b/)) score.production_receipt += 6;
  if (has(/\bshipping\s*(note|document)\b|\bdelivery\s*note\b|\bconsignment\s*note\b/)) score.shipping_note += 6;
  if (has(/\b(stock\s*)?transfer\s*(note|order|document)\b|\binter-?warehouse\b/)) score.transfer_note += 6;
  if (has(/\bstock\s*adjustment\b|\binventory\s*adjustment\b|\bwrite[- ]?off\s*note\b/)) score.stock_adjustment += 6;
  if (has(/\bstock\s*count\b|\bcount\s*sheet\b|\bphysical\s*(count|inventory)\b/)) score.stock_count += 6;

  if (has(/\bpacking\s*(list|slip)\b|\bdispatch documents\b/)) score.packing_list += 6;
  if (has(/\bgross weight\b|\bnet weight\b/)) score.packing_list += 2;
  if (has(/\bpackages?\b/) && !has(/\btotal due\b|\bamount payable\b/)) score.packing_list += 2;

  if (has(/\binvoice\b|\btax invoice\b|\binv[- #]/)) score.invoice += 3;
  if (has(/invoice\s*(no|number|#)/)) score.invoice += 2;
  if (has(/\bbill to\b|\bship to\b/)) score.invoice += 1;
  if (has(/\breceipt\b|\bcash sale\b/)) score.receipt += 3;
  if (has(/\bthank you for your (payment|purchase)\b/)) score.receipt += 1;
  if (has(/\bbank statement\b|\baccount statement\b|\bstatement of account\b/)) score.bank_statement += 3;
  if (has(/\bopening balance\b|\bclosing balance\b/)) score.bank_statement += 2;
  if (has(/\biban\b|\bbic\b|\baccount number\b/)) score.bank_statement += 1;
  if (has(/\bcontract\b|\bagreement\b|\bterms and conditions\b/)) score.contract += 2;
  if (has(/\bhereby\b|\bparty of the first part\b|\beffective date\b/)) score.contract += 1;
  if (has(/\breport\b|\bsummary of\b|\bquarterly\b|\bannual\b/)) score.report += 1;
  if (has(/\btotal\b/) && score.invoice > 0) score.invoice += 1;
  if (has(/\btotal\b/) && score.receipt > 0) score.receipt += 1;

  // "PROFORMA INVOICE" and "PACKING LIST ... invoice reference" both contain the
  // word invoice; the distinguishing signal has to outweigh it.
  if (score.proforma_invoice > 0) score.invoice = Math.max(0, score.invoice - 4);
  if (score.purchase_order > 0) score.invoice = Math.max(0, score.invoice - 4);
  if (score.goods_receipt > 0) score.invoice = Math.max(0, score.invoice - 4);
  if (score.packing_list > 0) score.invoice = Math.max(0, score.invoice - 4);

  const ranked = Object.entries(score).sort((a, b) => b[1] - a[1]);
  if (!ranked[0][1]) return { type: "unknown", confidence: 0, scores: score };
  const total = ranked.reduce((s, [, v]) => s + v, 0) || 1;
  return { type: ranked[0][0], confidence: Math.round((ranked[0][1] / total) * 100) / 100, scores: score };
}

// --- field helpers ----------------------------------------------------------
function field(value, units, { currency, evidenceText, self_ref } = {}) {
  const ev = findEvidence(units, value, evidenceText);
  const out = { value };
  if (currency) out.currency = currency;
  out.evidence = ev.length ? ev : [];
  if (self_ref) out.self_ref = self_ref;
  return out;
}

// A reference is not a label. Docling collapses a column-header row into one
// paragraph ("Goods Receipt No · Receipt date · Purchase Order · Delivery note …"),
// so `Purchase Order` is followed by the next LABEL, not by a number: the old
// single-shot match captured "Delivery" as the PO number and the three-way match
// then compared an invoice against a purchase order called "Delivery".
const LABEL_WORDS = new Set([
  "delivery", "note", "date", "no", "number", "num", "nr", "warehouse", "order",
  "receipt", "invoice", "inv", "total", "amount", "due", "supplier", "vendor",
  "customer", "reference", "ref", "page", "item", "description", "quantity", "qty",
]);

/** Does this look like a reference rather than a label word? */
function looksLikeReference(value, key) {
  const v = String(value || "").trim().toLowerCase();
  if (!v) return false;
  if (LABEL_WORDS.has(v)) return false;
  // A number or an identifier contains a digit: "PO-2026-0151", "GRN-2026-0088".
  if (/_number$|_ref$|_reference$|^po_number$|^receipt_number$/.test(key) && !/\d/.test(v)) return false;
  return true;
}

/** Extract "Label: value" pairs; the label regex decides what it means. */
function scanFields(markdown, units) {
  const found = {};
  const take = (key, re, transform) => {
    // Walk every occurrence, skipping captures that are themselves labels. A
    // header row is followed by more labels; the value lives further on.
    const flags = re.flags.includes("g") ? re.flags : re.flags + "g";
    const scan = new RegExp(re.source, flags);
    let m;
    while ((m = scan.exec(markdown))) {
      const raw = m[1] ?? m[2];
      if (!raw) continue;
      const value = transform ? transform(raw) : raw.trim();
      if (!looksLikeReference(value, key)) continue;
      found[key] = { value, evidenceText: m[0] };
      return;
    }
  };

  take("invoice_number", /(?:invoice|inv)\s*(?:no\.?|number|#)\s*[:#-]?\s*([A-Za-z0-9][A-Za-z0-9\-/_.]{2,32})/i);
  take("receipt_number", /receipt\s*(?:no\.?|number|#)\s*[:#-]?\s*([A-Za-z0-9][A-Za-z0-9\-/_.]{2,32})/i);
  take("account_number", /(?:account|acct)\s*(?:no\.?|number|#)?\s*[:#-]?\s*([A-Za-z0-9][A-Za-z0-9\-*.]{3,32})/i);
  take("invoice_date", /(?:invoice|issue|issued)\s*date\s*[:\-]?\s*([A-Za-z0-9][^\n]{4,30})/i, (v) => normalizeDate(v));
  take("due_date", /(?:due\s*date|payment\s*due)\s*[:\-]?\s*([A-Za-z0-9][^\n]{4,30})/i, (v) => normalizeDate(v));
  take("vendor_name", /(?:from|vendor|supplier|seller)\s*[:\-]\s*([^\n]{2,80})/i);
  take("customer_name", /(?:bill\s*to|customer|sold\s*to|client)\s*[:\-]\s*([^\n]{2,80})/i);
  take("statement_period", /(?:statement\s*period|period)\s*[:\-]\s*([^\n]{4,60})/i);
  // NOTE: the separator class must NOT contain "-": it would consume the hyphen
  // of "PO number PO-2026-0142" and capture "2026-0142" (finding F5).
  take("po_number", /\b(?:po\b|purchase\s*order)\s*(?:no\.?|number|#)?\s*[:#]?\s*([A-Za-z0-9][A-Za-z0-9\-/]{2,24})/i);
  take("document_number", /document\s*number\s*[:#]\s*([A-Za-z0-9][A-Za-z0-9\-/_.]{2,32})/i);
  take("document_date", /(?:document|doc)\s*date\s*[:\-]?\s*([A-Za-z0-9][^\n]{4,30})/i, (v) => normalizeDate(v));
  take("packing_list_reference", /packing\s*list\s*[:#]?\s*([A-Za-z0-9][A-Za-z0-9\-/]{2,24})/i);

  // F1: an amount is only an amount if it is INTRODUCED by a currency token or a
  // colon. Without this, "VAT NL8234.567.89.B01" reads 823456789.00 as the tax and
  // every real VAT invoice fails TAX_EXCEEDS_TOTAL. The label, then a currency
  // marker (symbol or ISO code) *or* a colon, then the number.
  // Amounts live on ONE visual line. Docling emits a totals block as
  // "Net Amount" / "VAT" / "Total Due" label blocks followed by their value
  // blocks, so allowing \s across the match paired the VAT label with the NET
  // value (145,000.00 read as tax). Horizontal whitespace only.
  const CUR = "(?:[€$£¥]|EUR|USD|GBP|CHF|CAD|AUD|MXN|JPY|CNY|INR)";
  const H = "[ \\t]*";
  const INTRO = `(?:${H}${CUR}${H}|${H}[:=]${H})`;
  const NUM = "(-?[ \\t]?\\d[\\d,.'’]*(?:[ \\t]?[€$£¥]|[ \\t]?(?:EUR|USD|GBP|CHF|CAD|AUD|MXN|JPY|CNY|INR))?)";
  // "VAT amount", "Tax value" and "Net amount" are the labels invoices actually
  // print; without the qualifier they never match a colon form.
  const LABEL_Q = "(?:[ \\t]+(?:amount|value|total))?";
  const amountRe = (label) => new RegExp(label + LABEL_Q + H + INTRO + H + NUM, "i");

  const amounts = [
    ["subtotal", amountRe("(?:sub\\s*-?\\s*total|subtotal|net[ \\t]+amount|net[ \\t]+value|taxable[ \\t]+amount)")],
    ["tax", amountRe("(?:\\btax\\b|\\bvat\\b|\\bgst\\b|sales[ \\t]+tax)")],
    ["total", amountRe("(?:grand[ \\t]+total|total[ \\t]+due|amount[ \\t]+payable|total[ \\t]+amount|\\btotal\\b|amount[ \\t]+due|balance[ \\t]+due)")],
    ["opening_balance", amountRe("opening[ \\t]+balance")],
    ["closing_balance", amountRe("closing[ \\t]+balance")],
  ];
  for (const [key, re] of amounts) {
    const m = re.exec(markdown);
    if (!m) continue;
    const amount = normalizeAmount(m[1]);
    if (!amount) continue;
    const currency = detectCurrency(m[0])?.currency || null;
    found[key] = { value: amount, currency, evidenceText: m[0] };
  }

  // --- production order, dispatch and the adjustment vocabulary ------------
  take("production_order_ref", /(?:production\s*order|works?\s*order|mo|job)\s*(?:no\.?|number|#)?\s*[:#]?\s*([A-Za-z0-9][A-Za-z0-9\-/]{2,24})/i);
  take("dispatch_date", /(?:dispatch|ship|shipped|despatch)\s*(?:date)?\s*[:\-]?\s*([A-Za-z0-9][^\n]{4,30})/i, (v) => normalizeDate(v));
  take("moved_date", /(?:moved|transfer|movement)\s*(?:date)?\s*[:\-]?\s*([A-Za-z0-9][^\n]{4,30})/i, (v) => normalizeDate(v));
  take("issued_date", /(?:issue|issued|released)\s*(?:date)?\s*[:\-]?\s*([A-Za-z0-9][^\n]{4,30})/i, (v) => normalizeDate(v));
  take("adjustment_reason", /(?:reason|adjustment\s*reason|cause)\s*[:\-]\s*([^\n]{3,60})/i);
  take(
    "to_warehouse_code",
    /(?:(?:\bto\b|destination|into)[ \t]+warehouse[ \t]*[:#-]?[ \t]*|(?:\bto\b|destination)[ \t]*[:#][ \t]*)([A-Z0-9][A-Z0-9._-]{0,5})\b/i,
    (v) => v.toUpperCase()
  );
  take("from_warehouse_code", /(?:\bfrom\b|source)[ \t]*(?:warehouse)?[ \t]*[:#-]?[ \t]*([A-Z0-9][A-Z0-9._-]{0,5})\b/i, (v) => v.toUpperCase());

  // --- where the goods went ------------------------------------------------
  // A movement has to name a warehouse, and the paper prints a CODE, not a UUID.
  // Two layouts in the wild: "Warehouse D" on one line, and Docling splitting the
  // label and the value into separate blocks ("Warehouse" / "D"). Both are read,
  // and both keep their evidence so a reviewer can see which one was used.
  {
    // The value after "Warehouse" must look like a location code, not like the
    // next column header. A Docling header row reads "… Delivery note Warehouse
    // GRN-2026-0088" — taking the next token blindly gave "GRN-2026-" as the
    // warehouse. Codes are short and alphanumeric: D, WH-1, D12.
    // A location code is SHORT: D, D12, WH-1. Anything carrying a four-digit run
    // is a reference that happened to follow the word "Warehouse" in a header row.
    const validCode = (v) => /^[A-Z0-9][A-Z0-9._-]*$/.test(v) && v.length <= 6 && !/\d{4}/.test(v);
    // The code class is CASE-SENSITIVE on purpose: "Warehouse copy · accounting
    // copy" (a distribution note on a receipt) must not read as warehouse "COPY".
    const candidates = [
      { re: /warehouse\s*(?:no\.?|code)?\s*[:#-]\s*([A-Z0-9][A-Z0-9._-]{0,9})\b/i, label: (m) => m[0].trim() },
      { re: /[Ww]arehouse[ \t]+([A-Z0-9][A-Z0-9._-]{0,9})\b/, label: (m) => m[0].trim() },
      { re: /^[ \t]*[Ww]arehouse[ \t]*\r?\n[ \t]*([A-Z0-9][A-Z0-9._-]{0,9})[ \t]*$/m, label: (m) => `Warehouse\n${m[1]}` },
    ];
    // Every occurrence of every candidate, in order: the header row's false hit
    // must not shadow the real "Warehouse D" three lines further down.
    const hit = (() => {
      for (const { re, label } of candidates) {
        const scan = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
        let m;
        while ((m = scan.exec(markdown))) {
          if (validCode(m[1])) return { value: m[1].toUpperCase(), evidenceText: label(m) };
        }
      }
      return null;
    })();
    if (hit) found.warehouse_code = hit;
  }

  // --- VAT identity (M9) ---------------------------------------------------
  // The parties' registration numbers decide the VAT treatment: same country is
  // domestic, two EU states is an intra-community acquisition the RECIPIENT
  // self-assesses, a third country is an import. Without them the reverse-charge
  // position of a 0% invoice can only be guessed, and a guessed VAT position is a
  // wrong ledger entry.
  //
  // The number itself is never an amount: "VAT NL8234.567.89.B01" must not read
  // 823456789.00 as tax (F1). Requiring the two-letter country prefix is what
  // separates an identifier from a figure.
  // Hyphen first inside the class: ".- " is a range and throws at compile time.
  const VAT_ID = "([A-Z]{2}[0-9A-Z][0-9A-Z.\-]{4,17}[0-9A-Z])";
  const vatId = (label) => new RegExp(label + "\\s*(?:id|no\\.?|number|reg\\.?)?\\s*[:#]?\\s*" + VAT_ID, "i");
  const vatHits = [
    ["supplier_tax_id", vatId("(?:supplier|vendor|seller)[ \\t]+vat")],
    ["recipient_tax_id", vatId("(?:recipient|customer|buyer|bill[ \\t]+to)[ \\t]+vat")],
  ];
  for (const [key, re] of vatHits) {
    const m = re.exec(markdown);
    if (m) found[key] = { value: m[1].replace(/[\s.\-]/g, "").toUpperCase(), evidenceText: m[0].trim() };
  }
  // An unlabelled pair ("Supplier VAT ID X · recipient VAT ID Y") is the far more
  // common layout, so fall back to document order: the first standalone VAT id is
  // the issuer's, the second the recipient's.
  if (!found.supplier_tax_id || !found.recipient_tax_id) {
    // Document order is NOT evidence: a goods receipt prints our own letterhead
    // first, so "first VAT id = supplier" would name us as the supplier of our own
    // delivery. The only sound signal without an explicit label is proximity to the
    // vendor's name. With the supplier's number known and exactly two numbers on the
    // page, the other one is ours.
    const normText = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const vendor = normText(found.vendor_name?.value);
    const re = new RegExp("\\bVAT\\s+" + VAT_ID, "gi");
    const ids = new Map(); // id -> first index
    for (const m of markdown.matchAll(re)) {
      const id = m[1].replace(/[\s.\-]/g, "").toUpperCase();
      if (!ids.has(id)) ids.set(id, m.index);
      if (!found.supplier_tax_id && vendor) {
        const window = normText(markdown.slice(Math.max(0, m.index - 300), m.index + 300));
        if (window.includes(vendor)) found.supplier_tax_id = { value: id, evidenceText: `${m[0].trim()} (near the supplier's name)` };
      }
    }
    if (!found.recipient_tax_id && found.supplier_tax_id && ids.size === 2) {
      const other = [...ids.keys()].find((id) => id !== found.supplier_tax_id.value);
      if (other) found.recipient_tax_id = { value: other, evidenceText: `VAT ${other} (the only other registration number on the document)` };
    }
  }

  // A proforma or packing list declares a "Document date" rather than an invoice
  // date; without this they fail the date requirement for no good reason.
  if (!found.invoice_date && found.document_date) found.invoice_date = { ...found.document_date };

  const currencyHit = detectCurrency(markdown);
  if (currencyHit) found.currency = { value: currencyHit.currency, evidenceText: "" };

  // Attach page-linked evidence for every field found.
  const fields = {};
  for (const [key, v] of Object.entries(found)) {
    fields[key] = field(v.value, units, { currency: v.currency, evidenceText: v.evidenceText });
  }
  return fields;
}

/**
 * Docling collapses paragraphs: a text file's table arrives as ONE line carrying
 * several rows ("SC-S1-100 … 40 EA 1100.00 44000.00 SC-CHG-54 … 40 EA 61.00
 * 2440.00"). Line-based scanning then reads one row and silently loses the rest —
 * on a material issue note that is two items issued and one booked.
 *
 * A merged row has a signature: several SKU tokens AND at least two money tokens
 * per SKU. Only then is the line split, before each SKU occurrence, so a single
 * line that merely mentions two parts is left alone.
 */
function splitMergedRows(lines) {
  const SKU_RE = /\b[A-Z]{2,}(?:-[A-Z0-9]{1,10}){1,4}\b/g;
  const MONEY_RE = /[($€£¥]?\s?-?\d[\d,.'’]*\.\d{2}\b/g;
  const out = [];
  for (const line of lines) {
    const skus = [...String(line).matchAll(SKU_RE)].map((m) => ({ text: m[0], index: m.index }));
    const moneyCount = (String(line).match(MONEY_RE) || []).length;
    // A SKU token that is really a document reference (DNOTE-88421) should not
    // trigger a split; requiring two money columns per candidate does that.
    const cuts = [...new Set(skus.map((s) => s.index))].filter((i) => i > 0);
    if (skus.length < 2 || moneyCount < skus.length * 2 || cuts.length < 1) {
      out.push(line);
      continue;
    }
    let start = 0;
    for (const cut of cuts) {
      const segment = line.slice(start, cut).trim();
      if (segment) out.push(segment);
      start = cut;
    }
    const tail = line.slice(start).trim();
    if (tail) out.push(tail);
  }
  return out;
}

/** Conservative line-item extraction: a row with a description and >=2 amounts. */
function scanLineItems(markdown, units) {
  const items = [];
  const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
  const SKU_RE = /\b[A-Z]{2,}(?:-[A-Z0-9]{1,10}){1,4}\b/g;
  const MONEY_RE = /[($€£¥]?\s?-?\d[\d,.'’]*\.\d{2}\b/g;
  const QTY_RE = /([-\u2212]?\d[\d,]*)\s*(EA|PCS|PC|SET|BOX|KIT|KG|MTR|M|L)\b/i;

  // A line item's description and SKU usually sit on the 1–3 lines ABOVE its
  // numeric row, interleaved with HS codes and model notes. Keep a small rolling
  // buffer rather than a single "last line" (which is usually "HS 87116000").
  let pendingLines = [];

  for (const line of splitMergedRows(String(markdown || "").split(/\r?\n/))) {
    const trimmed = line.trim();
    if (trimmed.length < 8 || trimmed.length > 400) continue;
    if (/^\|?\s*-{2,}/.test(trimmed)) continue;
    if (/sub\s*total|grand\s*total|net amount|\btax\b|\bvat\b|amount payable|total due|balance due/i.test(trimmed)) continue;

    // Positions matter: the LAST money token is the line amount, the one before it
    // is the unit price. A row needs at least two to be a line item.
    const money = [];
    let m;
    MONEY_RE.lastIndex = 0;
    while ((m = MONEY_RE.exec(trimmed))) money.push({ raw: m[0], value: normalizeAmount(m[0]), index: m.index, end: m.index + m[0].length });
    const amounts = money.filter((x) => x.value);
    if (amounts.length < 2) {
      // Not a line item — but it may describe the next one.
      const isCaption = /^(sub\s*total|grand\s*total|net amount|total|tax|vat|amount payable|balance due)\b/i.test(trimmed);
      // "vendor part MM-S1/EU-2026" is the SUPPLIER's part number, printed between
      // the item's SKU and its description. Treating it as the description is how
      // a line ends up called "vendor /EU-".
      if (/^vendor(\s*part)?\b/i.test(trimmed)) continue;

      // Column headers ("ID ORDERED RECEIVED ACCEPTED UNIT COST AMOUNT") and
      // part-number fragments ("S1/EU-2026", "CHG54-EU") are structure, not
      // description. An all-caps line with no lowercase letters is a header.
      // …but an all-caps line carrying a SKU is the item line, not a header.
      const carriesSku = /\b[A-Z]{2,}(?:-[A-Z0-9]{1,10}){1,4}\b/.test(trimmed);
      if (!/[a-z]/.test(trimmed) && !carriesSku) continue;
      if (/^[A-Z0-9]+[-\/.][A-Z0-9\/.-]*$/.test(trimmed)) continue;
      if (!isCaption && /[A-Za-z]/.test(trimmed) && !/^HS\s*\d{4,10}$/i.test(trimmed)) {
        pendingLines.push(trimmed);
        if (pendingLines.length > 6) pendingLines.shift();
      }
      continue;
    }

    const qtyMatch = QTY_RE.exec(trimmed);
    let quantity = qtyMatch ? normalizeQuantity(qtyMatch[1]) : null;
    let uom = qtyMatch ? qtyMatch[2].toUpperCase() : null;

    // GRN/warehouse layouts often print bare counts ("ORDERED RECEIVED ACCEPTED"
    // -> "200 200 200 1100.00") with no UOM token. Take the first integer token
    // before the first money column as the quantity — it is a count, and a line
    // item without one is unusable for a receipt.
    if (quantity == null) {
      // Strip UUIDs, SKUs and HS codes first: their digit groups look like counts
      // (a UUID segment "4785" became a quantity of 4785 on a GRN).
      const beforeMoney = trimmed
        .slice(0, amounts[0].index)
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, " ")
        .replace(/\b[A-Z]{2,}(?:-[A-Z0-9]{1,10}){1,4}\b/g, " ")
        .replace(/\bHS\s*\d{4,10}\b/gi, " ");
      const bare = /([-\u2212]?\d[\d,]*)\b(?!\.\d)/.exec(beforeMoney);
      if (bare) quantity = normalizeQuantity(bare[1]);
    }

    const uuids = trimmed.match(UUID_RE) || [];
    const skuSource = `${trimmed} ${pendingLines.filter((l) => !/^vendor\s*part\b/i.test(l)).join(" ")}`;
    const skus = (skuSource.match(SKU_RE) || []).filter((c) => !/^[A-Z]{2,}-\d{6}$/.test(c));

    // Anchor the description to the SKU line. A rolling window of arbitrary lines
    // is a weak heuristic: it drifts into addresses and delivery notes. The block
    // that describes an item starts at the line carrying its SKU and ends at the
    // numeric row.
    const uuidsForAnchor = trimmed.match(UUID_RE) || [];
    const skuSourceForAnchor = `${trimmed} ${pendingLines.filter((l) => !/^vendor(\s*part)?\b/i.test(l)).join(" ")}`;
    const skusForAnchor = [...new Set(skuSourceForAnchor.match(SKU_RE) || [])];

    // Anchor on the LAST SKU-bearing line before the row, not the first: a
    // document number like "DNOTE-88421" earlier in the buffer looks like a SKU
    // and would drag the delivery-note header into the description.
    let anchor = -1;
    for (let i = 0; i < pendingLines.length; i++) {
      if (skusForAnchor.some((sku) => pendingLines[i].includes(sku))) anchor = i;
    }
    const block = anchor >= 0 ? pendingLines.slice(anchor) : pendingLines.slice(-2);
    const source = (block.length ? block : [pendingLines[pendingLines.length - 1] || trimmed])
      .map((l) => l.replace(/^\d+\s+/, ""))
      .join(" ");
    let description = source;
    if (qtyMatch) description = description.replace(qtyMatch[0], " ");
    for (const a of amounts) description = description.replace(a.raw, " ");
    for (const u of uuids) description = description.replace(u, " ");
    for (const sku of skus) description = description.replace(sku, " ");
    description = description
      .replace(/\bvendor\s*part\s+\S+/gi, " ")
      .replace(/\bHS\s*\d{6,10}\b/gi, " ")
      .replace(/[|·]/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim();

    pendingLines = [];
    const last = amounts[amounts.length - 1];
    const prev = amounts[amounts.length - 2];

    items.push({
      description: description.replace(/\s{2,}/g, " ").trim().slice(0, 160) || null,
      quantity: quantity || null,
      uom,
      unit_price: amounts.length >= 2 ? prev.value : null,
      amount: last.value,
      identifiers: {
        object_ids: uuids,
        skus: [...new Set(skus)],
      },
      evidence: findEvidence(units, trimmed.slice(0, 40), trimmed),
    });
  }
  return items.slice(0, 200);
}


// --- Docling table scanner ---------------------------------------------------
// Docling gives real cells with row/column indices. Reading them is strictly
// better than scanning markdown lines: column meaning comes from the header, not
// from guessing which number is a unit price. This is the reason to depend on a
// layout-aware converter at all.
const COLUMN_PATTERNS = [
  ["pos", /^(pos|#|no\.?|line)$/i],
  ["item", /^(item|sku|part(\s*no)?)$/i],
  ["description", /^(description|item description|goods)$/i],
  ["object_id", /^(buyer\s*object\s*id|object\s*id)$/i],
  ["qty_received", /^(received|accepted)$/i],
  ["qty_ordered", /^(ordered|qty|quantity)$/i],
  ["uom", /^(uom|unit)$/i],
  ["unit_price", /^(unit\s*price|price|unit\s*cost|rate)$/i],
  ["amount", /^(amount|value|total|line\s*total)$/i],
];

const TOTALS_LABEL = /^(net\s*amount|subtotal|sub\s*total|total(\s*due)?|vat|tax|receipt\s*value|amount\s*payable|balance\s*due)\b/i;

function classifyHeader(cellText) {
  const t = String(cellText || "").trim();
  for (const [key, re] of COLUMN_PATTERNS) if (re.test(t)) return key;
  return null;
}

/** Money out of a cell that may carry a currency or a percentage. */
function cellMoney(text) {
  const m = /(-?\d[\d,.'’]*\.\d{2})/.exec(String(text || ""));
  return m ? normalizeAmount(m[1]) : null;
}

/**
 * Build line items and totals from Docling's table structure.
 * @returns {{items:object[], totals:object}}
 */
function scanDoclingTables(doclingJson) {
  const tables = Array.isArray(doclingJson?.tables) ? doclingJson.tables : [];
  const items = [];
  const totals = {};

  for (const table of tables) {
    const cells = table?.data?.table_cells || [];
    if (!cells.length) continue;
    const page = table?.prov?.[0]?.page_no ?? null;

    // grid[row][col] with merged cells filled across their span
    const grid = [];
    for (const c of cells) {
      const r0 = c.start_row_offset_idx ?? 0;
      const c0 = c.start_col_offset_idx ?? 0;
      const rs = Math.max(1, c.row_span || 1);
      const cs = Math.max(1, c.col_span || 1);
      for (let r = r0; r < r0 + rs; r++) {
        grid[r] = grid[r] || [];
        for (let col = c0; col < c0 + cs; col++) grid[r][col] = r === r0 && col === c0 ? String(c.text ?? "") : "";
      }
    }
    const rows = grid.filter((r) => Array.isArray(r) && r.some((x) => String(x || "").trim()));

    // header row: the first row that maps at least three known columns
    let headerIdx = -1;
    let columns = {};
    for (let i = 0; i < rows.length; i++) {
      const mapping = {};
      rows[i].forEach((text, idx) => {
        const key = classifyHeader(text);
        if (key && mapping[key] === undefined) mapping[key] = idx;
      });
      if (Object.keys(mapping).length >= 3) {
        headerIdx = i;
        columns = mapping;
        break;
      }
    }
    if (headerIdx === -1) continue;

    for (let i = headerIdx + 1; i < rows.length; i++) {
      const row = rows[i];
      const cellAt = (key) => (columns[key] === undefined ? "" : String(row[columns[key]] || "").trim());

      // A totals row is not a line item: it labels a column with a word.
      const labelled = row.find((text) => TOTALS_LABEL.test(String(text || "").trim()));
      if (labelled) {
        const label = String(labelled).trim();
        const value = row.map(cellMoney).find((v) => v != null);
        if (value) {
          if (/^(net\s*amount|subtotal|sub\s*total|receipt\s*value)/i.test(label)) totals.subtotal = totals.subtotal ?? value;
          else if (/^(vat|tax)/i.test(label)) totals.tax = totals.tax ?? value;
          else if (/total|amount\s*payable|balance\s*due/i.test(label)) totals.total = totals.total ?? value;
        }
        continue;
      }

      const amount = cellMoney(cellAt("amount"));
      if (amount == null) continue;

      const qtyRaw = cellAt("qty_received") || cellAt("qty_ordered");
      const objectId = (cellAt("object_id").match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i) || [])[0] || null;
      const itemCell = cellAt("item");
      const sku = (itemCell.match(/\b[A-Z]{2,}(?:-[A-Z0-9]{1,10}){1,4}\b/) || [])[0] || null;

      items.push({
        description:
          (cellAt("description") || itemCell || "")
            .replace(/\bHS\s*\d{4,10}\b/gi, " ")
            .replace(/\bvendor(\s*part)?\s+\S+/gi, " ")
            .replace(/\s+/g, " ")
            .trim() || null,
        quantity: qtyRaw ? normalizeQuantity(qtyRaw) : null,
        uom: cellAt("uom") || null,
        unit_price: cellMoney(cellAt("unit_price")),
        amount,
        identifiers: { object_ids: objectId ? [objectId] : [], skus: sku ? [sku] : [] },
        evidence: page == null ? [] : [{ page, text: row.filter(Boolean).join(" | ").slice(0, 300), self_ref: table.self_ref || null }],
        source: "docling_table",
      });
    }
  }

  return { items, totals };
}

// --- registry ---------------------------------------------------------------
const extractors = new Map();

function registerExtractor(name, fn) {
  if (typeof fn !== "function") throw new Error("extractor must be a function");
  extractors.set(name, fn);
}

/** Built-in deterministic extractor. */
function heuristicV1({ markdown, doclingJson, filename, pageCount }) {
  const units = buildTextIndex(doclingJson);

  // Prefer Docling's BLOCKS over its markdown. Markdown collapses consecutive
  // text blocks into one paragraph — the machine-readable footer became a single
  // 400-character line, which destroys every line-anchored pattern. `texts[]`
  // keeps one block per line, which is what the scanners were written for.
  const blockText = units.length ? units.map((u) => u.text).join("\n") : "";
  const text = sanitizeText(blockText || markdown || "", 200000);
  const cls = classify(filename || "", text);
  const fields = scanFields(text, units);

  // Structure beats regex: if the converter gave us tables, read the columns.
  const fromTables = scanDoclingTables(doclingJson);
  const line_items = fromTables.items.length ? fromTables.items : scanLineItems(text, units);

  // Table totals are column-aligned, so they win over a regex hit — but only for
  // the keys the table actually carries.
  for (const key of ["subtotal", "tax", "total"]) {
    if (fromTables.totals[key]) {
      const tablePage = (doclingJson?.tables || []).find((t) => (t?.prov?.[0]?.page_no ?? null) != null)?.prov?.[0]?.page_no ?? null;
      fields[key] = field(fromTables.totals[key], units, { currency: fields.currency?.value || null, evidenceText: `${key} row of the source table` });
      if (tablePage != null) fields[key].evidence = [{ page: tablePage, text: `${key}: ${fromTables.totals[key]}`, self_ref: null }];
    }
  }

  // Cross-check: page count from Docling wins over the intake estimate.
  const docPages = pageCount || (Array.isArray(doclingJson?.pages) ? doclingJson.pages.length : null);

  return {
    document_type: cls.type,
    classification: { type: cls.type, confidence: cls.confidence, scores: cls.scores },
    fields,
    line_items,
    page_count: docPages,
    extractor: "heuristic-v1",
    extractor_version: EXTRACTOR_VERSION,
    warnings: [],
  };
}

registerExtractor("heuristic-v1", heuristicV1);

// ============================================================================
// heuristic-v2 — the two audit defects, corrected in a NEW extractor version.
//
// v1 stays registered and remains the default: a rule change becomes the default only after an independent
// evaluation says it is better, and the caller selects it explicitly (`{ extractor: "heuristic-v2" }`).
//
// Defect 1 (vendor): the v1 rule captured to end-of-line, so when Docling merged "Vendor: Acme Metals Bill To:
// Pat Industries" into one block the value absorbed the next label. v2 stops at the next known field boundary.
// Defect 2 (line items): Docling emitted the whole item table as ONE text block on ONE line, so a per-line
// parser could only ever see one row. v2 segments a merged row by arithmetic: a row is <description> <qty>
// <unit price> <line amount> where qty × unit ≈ amount in exact cents. Nothing is inferred: a candidate row
// that fails the arithmetic check is reported as ambiguous rather than emitted.
// ============================================================================

const FIELD_BOUNDARY = /\b(?:bill\s*to|sold\s*to|ship\s*to|deliver\s*to|customer|client|invoice\s*(?:no\.?|number|date)|due\s*date|document\s*date|vat\s*(?:no\.?|number|amount|rate)|total|subtotal|net\s*amount|po\s*(?:no\.?|number)|order\s*(?:no\.?|number)|payment\s*terms|iban|bank|currency|date)\b/i;

function cutAtBoundary(value) {
  const raw = String(value || "").trim();
  const m = FIELD_BOUNDARY.exec(raw);
  const cut = m && m.index > 0 ? raw.slice(0, m.index) : raw;
  return cut.replace(/[\s,;:\-–—]+$/, "").trim();
}

function cents(str) {
  const m = String(str || "").replace(/[,\s]/g, "").match(/^-?\d+(?:\.(\d{1,2}))?$/);
  if (!m) return null;
  const [whole, frac = ""] = m[0].split(".");
  return Number(whole) * 100 + Number((frac + "00").slice(0, 2));
}

/**
 * Segment Docling's merged item block into rows by exact arithmetic.
 * Returns { items, ambiguous } — ambiguous candidates are reported, never invented into rows.
 */
function segmentMergedRows(rawText, units) {
  const text = String(rawText || "");
  // Locate the item block: from a Description/Qty/Unit/Amount header to the totals block.
  const headerRe = /description[\s\S]{0,40}?(?:qty|quantity)[\s\S]{0,20}?(?:unit|price)[\s\S]{0,20}?(?:amount|total)/i;
  const h = headerRe.exec(text);
  if (!h) return { items: [], ambiguous: [] };
  const after = text.slice(h.index + h[0].length);
  const stop = /(?:^|\n)\s*(?:sub\s*total|total|tax|vat|amount\s*due|payment\s*terms)\b/i.exec(after);
  const block = (stop ? after.slice(0, stop.index) : after).replace(/\s+/g, " ").trim();

  const tokens = block.split(" ").filter(Boolean);
  const items = [];
  const ambiguous = [];
  let desc = [];
  let i = 0;
  while (i < tokens.length) {
    const qtyRaw = tokens[i];
    const unit = tokens[i + 1], amount = tokens[i + 2];
    const qty = /^\d{1,6}$/.test(qtyRaw) ? Number(qtyRaw) : null;
    const u = cents(unit), a = cents(amount);
    if (qty != null && u != null && a != null && Math.abs(qty * u - a) <= 1) {
      const description = desc.join(" ").trim();
      if (!description) { i += 3; continue; }
      const page = (() => {
        const unitHit = (units || []).find((x) => (x.text || "").includes(description));
        return unitHit ? unitHit.page : (units && units[0] ? units[0].page : null);
      })();
      items.push({
        description, quantity: qty, unit_price: (u / 100).toFixed(2), line_total: (a / 100).toFixed(2),
        currency: null, page, evidenceText: `${description} ${qtyRaw} ${unit} ${amount}`,
      });
      desc = [];
      i += 3;
      continue;
    }
    // Three numeric-ish tokens that do not satisfy qty × unit = amount: a broken row, not a description.
    if (/^\d{1,6}$/.test(qtyRaw) && cents(unit) != null && cents(amount) != null) {
      ambiguous.push({ tokens: tokens.slice(i, i + 3), reason: "qty x unit_price != line_total (exact cents)", page: null });
      i += 3;
      continue;
    }
    desc.push(qtyRaw);
    i += 1;
  }
  return { items, ambiguous };
}

/** v2: v1's field scanning, with the vendor boundary corrected and merged rows segmented. */
function heuristicV2(input) {
  const base = heuristicV1(input);
  const units = buildTextIndex(input.doclingJson);
  const blockText = units.length ? units.map((u) => u.text).join("\n") : "";
  const text = sanitizeText(blockText || input.markdown || "", 200000);

  const baseVendor = base.fields.vendor_name;
  if (baseVendor) {
    const cut = cutAtBoundary(baseVendor.value);
    if (cut && cut !== baseVendor.value) {
      base.fields.vendor_name = { ...baseVendor, value: cut,
        evidence: (baseVendor.evidence || []).map((e) => ({ ...e, text: e.text })) };
      base.fields.vendor_name.trimmed_from = baseVendor.value;
    } else if (!cut) {
      delete base.fields.vendor_name;
    }
  }

  const segmented = segmentMergedRows(text, units);
  if (segmented.items.length) base.line_items = segmented.items;
  base.ambiguous_line_items = segmented.ambiguous;
  base.extractor = "heuristic-v2";
  return base;
}

registerExtractor("heuristic-v2", heuristicV2);


/**
 * Run the configured extractor. A future local model (docling-graph / Ollama)
 * registers itself here and returns the same shape — persistence, validation
 * and approval never change.
 */
async function extract(input, { extractor = process.env.DOC_EXTRACTOR || "heuristic-v1" } = {}) {
  const fn = extractors.get(extractor);
  if (!fn) throw new Error(`Unknown extractor "${extractor}" — available: ${Array.from(extractors.keys()).join(", ")}`);
  return fn(input);
}

module.exports = {
  extract,
  scanDoclingTables,
  scanLineItems,
  registerExtractor,
  heuristicV1,
  heuristicV2,
  segmentMergedRows,
  cutAtBoundary,
  normalizeAmount,
  normalizeDate,
  classify,
  buildTextIndex,
  DOC_TYPES,
  EXTRACTOR_VERSION,
  _extractors: extractors,
};
