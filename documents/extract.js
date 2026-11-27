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
  const s = String(raw || "").replace(/[^\d.,]/g, "").replace(/,/g, "");
  if (!s) return null;
  const [i, f] = s.split(".");
  const int = (i || "0").replace(/^0+(?=\d)/, "");
  if (!f) return int;
  const frac = f.slice(0, 4).replace(/0+$/, "");
  return frac ? `${int}.${frac}` : int;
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
  const declared = /document\s*type\s*[:=]\s*([a-z_]+)/i.exec(full);
  if (declared && DOC_TYPES.includes(declared[1].toLowerCase())) {
    return { type: declared[1].toLowerCase(), confidence: 0.99, scores: { declared: 1 } };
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
  };
  const has = (re) => re.test(t);

  // F6: a proforma is an OFFER, not a receivable; a packing list carries no money.
  // A purchase order is a commitment, never a payable; a goods receipt is a
  // movement, never an invoice. Both were previously read as invoices (or as a
  // packing list) because the vocabulary had no slot for them.
  if (has(/\bpurchase\s*order\b|\bcommitment to buy\b/)) score.purchase_order += 6;
  if (has(/\bgoods\s*receipt\b|\bgoods received\b|\bgrn\b/)) score.goods_receipt += 6;
  if (has(/\bsupplier\s*invoice\b/)) score.supplier_invoice += 5;

  if (has(/\bpro\s*-?\s*forma\b/)) score.proforma_invoice += 6;
  if (has(/\bnot an invoice\b|creates no receivable|must not be posted/)) score.proforma_invoice += 3;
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
  const CUR = "(?:[€$£¥]|EUR|USD|GBP|CHF|CAD|AUD|MXN|JPY|CNY|INR)";
  const INTRO = `(?:\\s*${CUR}\\s*|\\s*[:=]\\s*)`;
  const NUM = "(-?\\s?\\d[\\d,.'’]*(?:\\s?[€$£¥]|\\s?(?:EUR|USD|GBP|CHF|CAD|AUD|MXN|JPY|CNY|INR))?)";
  const amountRe = (label) => new RegExp(label + "\\s*" + INTRO + "\\s*" + NUM, "i");

  const amounts = [
    ["subtotal", amountRe("(?:sub\\s*-?\\s*total|subtotal|net\\s*amount|net\\s*value|taxable\\s*amount)")],
    ["tax", amountRe("(?:\\btax\\b|\\bvat\\b|\\bgst\\b|\\bsales\\s*tax)")],
    ["total", amountRe("(?:grand\\s*total|total\\s*due|amount\\s*payable|total\\s*amount|\\btotal\\b|amount\\s*due|balance\\s*due)")],
    ["opening_balance", amountRe("opening\\s*balance")],
    ["closing_balance", amountRe("closing\\s*balance")],
  ];
  for (const [key, re] of amounts) {
    const m = re.exec(markdown);
    if (!m) continue;
    const amount = normalizeAmount(m[1]);
    if (!amount) continue;
    const currency = detectCurrency(m[0])?.currency || null;
    found[key] = { value: amount, currency, evidenceText: m[0] };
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

/** Conservative line-item extraction: a row with a description and >=2 amounts. */
function scanLineItems(markdown, units) {
  const items = [];
  const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
  const SKU_RE = /\b[A-Z]{2,}(?:-[A-Z0-9]{1,10}){1,4}\b/g;
  const MONEY_RE = /[($€£¥]?\s?-?\d[\d,.'’]*\.\d{2}\b/g;
  const QTY_RE = /\b(\d[\d,]*)\s*(EA|PCS|PC|SET|BOX|KIT|KG|MTR|M|L)\b/i;

  // A line item's description and SKU usually sit on the 1–3 lines ABOVE its
  // numeric row, interleaved with HS codes and model notes. Keep a small rolling
  // buffer rather than a single "last line" (which is usually "HS 87116000").
  let pendingLines = [];

  for (const line of String(markdown || "").split(/\r?\n/)) {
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
      const bare = /\b(\d[\d,]*)\b(?!\.\d)/.exec(beforeMoney);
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
