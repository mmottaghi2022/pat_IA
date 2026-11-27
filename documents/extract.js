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
const DOC_TYPES = ["invoice", "receipt", "bank_statement", "contract", "report", "unknown"];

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
  const t = `${ref} ${text}`.toLowerCase();
  const score = {
    invoice: 0,
    receipt: 0,
    bank_statement: 0,
    contract: 0,
    report: 0,
  };
  const has = (re) => re.test(t);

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

/** Extract "Label: value" pairs; the label regex decides what it means. */
function scanFields(markdown, units) {
  const found = {};
  const take = (key, re, transform) => {
    const m = re.exec(markdown);
    if (!m) return;
    const raw = m[1] ?? m[2];
    if (!raw) return;
    const value = transform ? transform(raw) : raw.trim();
    if (value != null && value !== "") found[key] = { value, evidenceText: m[0] };
    else if (value === undefined) found[key] = { value: raw.trim(), evidenceText: m[0] };
  };

  take("invoice_number", /(?:invoice|inv)\s*(?:no\.?|number|#)\s*[:#-]?\s*([A-Za-z0-9][A-Za-z0-9\-/_.]{2,32})/i);
  take("receipt_number", /receipt\s*(?:no\.?|number|#)\s*[:#-]?\s*([A-Za-z0-9][A-Za-z0-9\-/_.]{2,32})/i);
  take("account_number", /(?:account|acct)\s*(?:no\.?|number|#)?\s*[:#-]?\s*([A-Za-z0-9][A-Za-z0-9\-*.]{3,32})/i);
  take("invoice_date", /(?:invoice|issue|issued)\s*date\s*[:\-]?\s*([A-Za-z0-9][^\n]{4,30})/i, (v) => normalizeDate(v));
  take("due_date", /(?:due\s*date|payment\s*due)\s*[:\-]?\s*([A-Za-z0-9][^\n]{4,30})/i, (v) => normalizeDate(v));
  take("vendor_name", /(?:from|vendor|supplier|seller)\s*[:\-]\s*([^\n]{2,80})/i);
  take("customer_name", /(?:bill\s*to|customer|sold\s*to|client)\s*[:\-]\s*([^\n]{2,80})/i);
  take("statement_period", /(?:statement\s*period|period)\s*[:\-]\s*([^\n]{4,60})/i);
  take("po_number", /\b(?:po|purchase\s*order)\s*(?:no\.?|number|#)?\s*[:#-]?\s*([A-Za-z0-9][A-Za-z0-9\-/]{2,24})/i);

  const amounts = [
    ["subtotal", /(?:sub\s*-?\s*total|subtotal)\s*[:]?[^\n\d]{0,10}([($€£¥]?\s?-?[\d][\d,.'’\s]*)/i],
    ["tax", /(?:\btax\b|\bvat\b|\bgst\b|\bsales\s*tax)\s*(?:\([^)]*\))?\s*[:]?[^\n\d]{0,10}([($€£¥]?\s?-?[\d][\d,.'’\s]*)/i],
    ["total", /(?:grand\s*total|\btotal\b\s*(?:due|amount)?|amount\s*due|balance\s*due)\s*[:]?[^\n\d]{0,10}([($€£¥]?\s?-?[\d][\d,.'’\s]*)/i],
    ["opening_balance", /opening\s*balance\s*[:]?[^\n\d]{0,10}([($€£¥]?\s?-?[\d][\d,.'’\s]*)/i],
    ["closing_balance", /closing\s*balance\s*[:]?[^\n\d]{0,10}([($€£¥]?\s?-?[\d][\d,.'’\s]*)/i],
  ];
  for (const [key, re] of amounts) {
    const m = re.exec(markdown);
    if (!m) continue;
    const amount = normalizeAmount(m[1]);
    if (!amount) continue;
    const currency = detectCurrency(m[0])?.currency || null;
    found[key] = { value: amount, currency, evidenceText: m[0] };
  }

  const currencyHit = detectCurrency(markdown);
  if (currencyHit) found.currency = { value: currencyHit.currency, evidenceText: "" };

  // Attach page-linked evidence for every field found.
  const fields = {};
  for (const [key, v] of Object.entries(found)) {
    fields[key] = field(v.value, units, { currency: v.currency, evidenceText: v.evidenceText });
  }
  return fields;
}

/** Conservative line-item extraction: a row with a description and >=2 amounts. */
function scanLineItems(markdown, units) {
  const items = [];
  for (const line of String(markdown || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length < 8 || trimmed.length > 300) continue;
    if (/^\|?\s*-{2,}/.test(trimmed)) continue;
    const moneyTokens = trimmed.match(/[($€£¥]?\s?-?\d[\d,.'’]*\.\d{2}\b/g);
    if (!moneyTokens || moneyTokens.length < 2) continue;
    if (/sub\s*total|grand\s*total|\btax\b|\bvat\b|balance|total\s*due/i.test(trimmed)) continue;

    const amounts = moneyTokens.map((t) => normalizeAmount(t)).filter(Boolean);
    const description = trimmed
      .replace(/[($€£¥]?\s?-?\d[\d,.'’]*\.\d{2}\b/g, "")
      .replace(/\|/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
    if (!description || description.length < 3) continue;

    items.push({
      description: description.slice(0, 160),
      quantity: null,
      unit_price: amounts.length >= 3 ? amounts[amounts.length - 2] : null,
      amount: amounts[amounts.length - 1],
      evidence: findEvidence(units, trimmed.slice(0, 40), trimmed),
    });
  }
  return items.slice(0, 200);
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
  const text = sanitizeText(markdown || units.map((u) => u.text).join("\n"), 200000);
  const cls = classify(filename || "", text);
  const fields = scanFields(text, units);
  const line_items = scanLineItems(text, units);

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
  registerExtractor,
  heuristicV1,
  normalizeAmount,
  normalizeDate,
  classify,
  buildTextIndex,
  DOC_TYPES,
  EXTRACTOR_VERSION,
  _extractors: extractors,
};
