// ============================================================================
// Deterministic finance validation.
//
// Runs BEFORE anything can reach `validated`, and before any proposal is even
// offered to Pat. No LLM, no heuristics that "fix" data: every failed check
// produces a review item for a human. Nothing here writes to the ERP.
//
// All money arithmetic is BigInt minor units (cents). A float never touches an
// amount, and a value that cannot be parsed as a decimal string is a failure —
// not something we coerce.
// ============================================================================

const { db, pg } = require("./config");

const REQUIRED_FIELDS = {
  invoice: ["invoice_number", "invoice_date", "vendor_name", "total", "currency"],
  // An offer needs a number and a value; it does not need an invoice date, and it
  // must never be mistaken for a receivable (finding F6).
  proforma_invoice: ["document_number", "total", "currency"],
  // A packing list carries quantities and weights, no money at all.
  packing_list: ["document_number"],
  // A purchase order is a commitment: it has a value and a supplier, but no
  // invoice date — requiring one is what made a PO look like a broken invoice.
  purchase_order: ["document_number", "total", "currency"],
  // A receipt must name the order it received against; that reference is the
  // whole point of the GRNI bridge.
  goods_receipt: ["document_number", "po_number"],
  supplier_invoice: ["invoice_number", "invoice_date", "vendor_name", "total", "currency"],
  receipt: ["vendor_name", "total", "currency"],
  bank_statement: ["account_number", "opening_balance", "closing_balance", "currency"],
  contract: ["vendor_name"],
  report: [],
  unknown: [],
};

const SUPPORTED_CURRENCIES = ["USD", "EUR", "GBP", "JPY", "CAD", "AUD", "CHF", "CNY", "INR", "MXN"];

/** "1234.56" -> 123456n. Returns null for anything that is not a decimal string. */
function toMinor(decimal) {
  if (typeof decimal !== "string" && typeof decimal !== "number") return null;
  const s = String(decimal).trim();
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) return null;
  const negative = s.startsWith("-");
  const [i, f = "0"] = s.replace("-", "").split(".");
  const value = BigInt(i) * 100n + BigInt((f + "00").slice(0, 2));
  return negative ? -value : value;
}

const fromMinor = (v) => `${v < 0n ? "-" : ""}${(v < 0n ? -v : v) / 100n}.${String((v < 0n ? -v : v) % 100n).padStart(2, "0")}`;

const val = (extraction, key) => extraction?.fields?.[key]?.value ?? null;

function isValidDate(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}

/**
 * @param {{document_id:string, doc_type:string, page_count:number|null}} doc
 * @param {object} extraction normalized extraction model
 * @returns {Promise<{passed:boolean, failures:object[], checks:object[]}>}
 */
async function validateDocument(doc, extraction) {
  const failures = [];
  const checks = [];
  const type = extraction?.document_type || doc.doc_type || "unknown";

  const fail = (code, message, { field = null, severity = "blocking", detail = null } = {}) => {
    failures.push({ code, message, field, severity, detail });
    checks.push({ code, status: "fail", detail: message });
  };
  const pass = (code, detail = null) => checks.push({ code, status: "pass", detail });
  const skip = (code, detail) => checks.push({ code, status: "skip", detail });

  // 1. Classification ---------------------------------------------------------
  if (type === "unknown") {
    fail("UNCLASSIFIED_DOCUMENT", "Document type could not be determined; a human must classify it");
  } else {
    pass("CLASSIFIED", `document_type=${type}`);
  }

  // 2. Non-empty parse --------------------------------------------------------
  if (!doc.page_count || doc.page_count < 1) {
    fail("NO_PAGES", "No pages were parsed from the document");
  } else {
    pass("PAGE_COUNT", `${doc.page_count} page(s)`);
  }

  // 3. Required fields by type -----------------------------------------------
  for (const key of REQUIRED_FIELDS[type] || []) {
    const v = val(extraction, key);
    if (v == null || v === "") {
      fail("MISSING_FIELD", `Required field "${key}" is missing for a ${type}`, { field: key });
    }
  }
  if ((REQUIRED_FIELDS[type] || []).every((k) => val(extraction, k) != null)) {
    pass("REQUIRED_FIELDS", `${(REQUIRED_FIELDS[type] || []).length} required field(s) present`);
  }

  // 4. Money must be a decimal string ---------------------------------------
  const MONEY_FIELDS = ["subtotal", "tax", "total", "opening_balance", "closing_balance"];
  const minor = {};
  for (const key of MONEY_FIELDS) {
    const raw = val(extraction, key);
    if (raw == null) continue;
    const m = toMinor(raw);
    if (m == null) {
      fail("BAD_MONEY_FORMAT", `Field "${key}" is not a valid decimal amount: ${JSON.stringify(raw)}`, { field: key });
    } else {
      minor[key] = m;
    }
  }
  if (Object.keys(minor).length) pass("MONEY_FORMAT", `${Object.keys(minor).length} amount(s) parsed as minor units`);

  // 5. subtotal + tax = total ------------------------------------------------
  if (minor.subtotal != null && minor.total != null) {
    const tax = minor.tax ?? 0n;
    if (minor.subtotal + tax === minor.total) {
      pass("SUBTOTAL_TAX_TOTAL", `${fromMinor(minor.subtotal)} + ${fromMinor(tax)} = ${fromMinor(minor.total)}`);
    } else {
      fail(
        "SUBTOTAL_TAX_MISMATCH",
        `subtotal(${fromMinor(minor.subtotal)}) + tax(${fromMinor(tax)}) != total(${fromMinor(minor.total)})`,
        { detail: { difference: fromMinor(minor.total - minor.subtotal - tax) } }
      );
    }
  } else if (minor.tax != null && minor.total != null && minor.subtotal == null) {
    skip("SUBTOTAL_TAX_TOTAL", "no subtotal extracted — cannot reconcile tax against total");
  }

  // 6. Line-item arithmetic --------------------------------------------------
  const items = Array.isArray(extraction?.line_items) ? extraction.line_items : [];
  if (items.length) {
    let sum = 0n;
    let unparsable = 0;
    for (const it of items) {
      const m = toMinor(it.amount);
      if (m == null) unparsable++;
      else sum += m;
    }
    if (unparsable) {
      fail("LINE_ITEM_BAD_AMOUNT", `${unparsable} line item(s) have an unparsable amount`);
    }
    // F2: line items are NET. Comparing them to the gross total fails every
    // correct VAT invoice, so the target is subtotal, else total minus tax.
    const netTotal = minor.subtotal ?? (minor.total != null && minor.tax != null ? minor.total - minor.tax : minor.total);
    const target = netTotal;
    if (target != null) {
      const label = minor.subtotal != null ? "subtotal" : minor.tax != null ? "total minus tax" : "total";
      if (sum === target) {
        pass("LINE_ITEM_SUM", `${items.length} item(s) sum to ${fromMinor(sum)} = ${label}`);
      } else {
        fail("LINE_ITEM_SUM_MISMATCH", `line items sum to ${fromMinor(sum)} but ${label} is ${fromMinor(target)}`, {
          detail: { difference: fromMinor(target - sum) },
        });
      }
    }
  } else {
    skip("LINE_ITEM_SUM", "no line items extracted");
  }

  // 7. Sanity on total / tax -------------------------------------------------
  if (minor.total != null) {
    if (minor.total === 0n) fail("ZERO_TOTAL", "Total is zero", { severity: "warning" });
    else if (minor.total < 0n) fail("NEGATIVE_TOTAL", `Total is negative (${fromMinor(minor.total)})`);
    if (minor.tax != null && minor.tax > minor.total) fail("TAX_EXCEEDS_TOTAL", "Tax is greater than the total");
  }

  // 7b. Tax rate on file ------------------------------------------------------
  // The regulator register says which filings exist; tax/rates.js holds the rates as versioned
  // data. A document whose tax is not a rate on file for this basis and date is worth a warning —
  // a mis-extraction or a rate that changed by orden — but it is evidence, not an error the
  // platform may refuse to read. With no rate on file the check says so instead of accusing.
  try {
    const jurisdictionSettings = require("../settings/jurisdiction");
    const taxRates = require("../tax/rates");
    const current = jurisdictionSettings.get({ pat: db() });
    const taxMinor = minor.tax;
    const netMinor =
      minor.subtotal != null ? minor.subtotal : minor.total != null && minor.tax != null ? minor.total - minor.tax : null;
    const invoiceDate = val(extraction, "invoice_date");
    if (current.configured && taxMinor != null && netMinor != null && taxMinor !== 0n && isValidDate(invoiceDate)) {
      const verdict = taxRates.check({ pat: db(), basis: current.basis, date: invoiceDate, netMinor, taxMinor });
      if (verdict.verdict === "matches") {
        pass("TAX_RATE_ON_FILE", `${verdict.rate.code} ${(verdict.rate.basisPoints / 100).toFixed(2)}% is on file for ${current.basis}`);
      } else if (verdict.verdict === "no_matching_rate") {
        fail("TAX_RATE_NOT_ON_FILE", verdict.message, { severity: "warning", detail: verdict });
      } else {
        skip("TAX_RATE_ON_FILE", verdict.message || verdict.reason || verdict.verdict);
      }
    } else {
      skip("TAX_RATE_ON_FILE", current.configured ? "no net/tax pair or no invoice date" : "no jurisdiction basis is set");
    }
  } catch (err) {
    // A tax check must never stop a document from being read.
    fail("TAX_RATE_CHECK_FAILED", `the tax rate check could not run: ${err.message}`, { severity: "warning" });
  }

  // 8. Dates -----------------------------------------------------------------
  for (const key of ["invoice_date", "due_date"]) {
    const v = val(extraction, key);
    if (v == null) continue;
    if (!isValidDate(v)) {
      fail("BAD_DATE", `"${key}" is not a valid ISO date: ${JSON.stringify(v)}`, { field: key });
      continue;
    }
    const year = parseInt(v.slice(0, 4), 10);
    const now = new Date();
    if (year < 2000) fail("DATE_TOO_OLD", `"${key}" (${v}) is implausibly old`, { field: key, severity: "warning" });
    if (new Date(`${v}T00:00:00Z`) > new Date(now.getTime() + 366 * 86400000)) {
      fail("DATE_IN_FUTURE", `"${key}" (${v}) is more than a year in the future`, { field: key });
    }
  }
  const inv = val(extraction, "invoice_date");
  const due = val(extraction, "due_date");
  if (isValidDate(inv) && isValidDate(due)) {
    if (due < inv) fail("DUE_BEFORE_INVOICE", `due_date ${due} is before invoice_date ${inv}`);
    else pass("DATE_ORDER", `invoice ${inv} -> due ${due}`);
  }

  // 9. Currency --------------------------------------------------------------
  const currency = val(extraction, "currency");
  if (currency == null) {
    if (type !== "unknown") skip("CURRENCY", "no currency extracted");
  } else if (!SUPPORTED_CURRENCIES.includes(String(currency).toUpperCase())) {
    fail("UNSUPPORTED_CURRENCY", `Currency "${currency}" is not in the supported list`, { field: "currency" });
  } else {
    pass("CURRENCY", String(currency).toUpperCase());
  }

  // 10. Duplicate invoice ----------------------------------------------------
  if (type === "invoice") {
    const number = val(extraction, "invoice_number");
    const vendor = val(extraction, "vendor_name");
    if (number) {
      try {
        const rows = db()
          .prepare(
            `SELECT d.document_id, d.original_filename, d.status, e.payload
               FROM document_extractions e
               JOIN documents d ON d.document_id = e.document_id
              WHERE d.document_id != ? AND d.status != 'failed'
              ORDER BY e.created_at DESC LIMIT 500`
          )
          .all(doc.document_id);
        const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
        const dup = rows.find((r) => {
          const p = JSON.parse(r.payload);
          const sameNumber = norm(p?.fields?.invoice_number?.value) === norm(number);
          const sameVendor = !vendor || !p?.fields?.vendor_name?.value || norm(p.fields.vendor_name.value) === norm(vendor);
          return sameNumber && sameVendor;
        });
        if (dup) {
          fail("DUPLICATE_INVOICE", `Invoice ${number} was already ingested as ${dup.document_id} (${dup.original_filename})`, {
            detail: { duplicate_of: dup.document_id },
          });
        } else {
          pass("DUPLICATE_INVOICE", "no earlier document with the same invoice number");
        }
      } catch (err) {
        skip("DUPLICATE_INVOICE", "duplicate scan unavailable: " + err.message);
      }
    }
  }

  // 11. Approved-vendor match (only where the core DB is available) ----------
  const vendor = val(extraction, "vendor_name");
  if (vendor && (type === "invoice" || type === "receipt" || type === "contract")) {
    const pool = pg();
    if (!pool) {
      skip("VENDOR_MATCH", "core DB unavailable — vendor match not performed");
    } else {
      try {
        const { rows } = await pool.query(
          `SELECT party_id, name FROM core.parties
            WHERE party_type = 'vendor' AND lower(name) % lower($1)
            ORDER BY similarity(lower(name), lower($1)) DESC LIMIT 1`,
          [vendor]
        );
        const loose = rows[0] || (await pool.query(
          `SELECT party_id, name FROM core.parties WHERE party_type = 'vendor' AND lower(name) LIKE '%' || lower($1) || '%' LIMIT 1`,
          [String(vendor).trim()]
        )).rows[0];
        if (loose) pass("VENDOR_MATCH", `${vendor} → ${loose.name}`);
        else fail("VENDOR_NOT_APPROVED", `Vendor "${vendor}" does not match any approved vendor in core.parties`);
      } catch (err) {
        // pg_trgm may be unavailable; fall back to a plain LIKE match.
        try {
          const { rows } = await pool.query(
            `SELECT party_id, name FROM core.parties WHERE party_type = 'vendor' AND lower(name) LIKE '%' || lower($1) || '%' LIMIT 1`,
            [String(vendor).trim()]
          );
          if (rows[0]) pass("VENDOR_MATCH", `${vendor} → ${rows[0].name}`);
          else fail("VENDOR_NOT_APPROVED", `Vendor "${vendor}" does not match any approved vendor in core.parties`);
        } catch (err2) {
          skip("VENDOR_MATCH", "vendor lookup failed: " + err2.message);
        }
      }
    }
  }

  // 12. Bank-statement reconciliation ---------------------------------------
  if (type === "bank_statement") {
    if (minor.opening_balance != null && minor.closing_balance != null) {
      let movement = 0n;
      for (const it of items) {
        const m = toMinor(it.amount);
        if (m != null) movement += m < 0n ? -m : m;
      }
      const delta = minor.closing_balance - minor.opening_balance;
      if (movement === 0n) {
        skip("BANK_RECONCILIATION", "no dated movement rows extracted to reconcile");
      } else if ((delta < 0n ? -delta : delta) === movement) {
        pass("BANK_RECONCILIATION", `opening ${fromMinor(minor.opening_balance)} ± ${fromMinor(movement)} = closing ${fromMinor(minor.closing_balance)}`);
      } else {
        fail(
          "BANK_RECONCILIATION_MISMATCH",
          `opening ${fromMinor(minor.opening_balance)} → closing ${fromMinor(minor.closing_balance)} (Δ ${fromMinor(delta)}) does not match extracted movement ${fromMinor(movement)}`,
          { severity: "warning" }
        );
      }
    } else {
      fail("BANK_BALANCES_MISSING", "Opening and/or closing balance missing — statement cannot be reconciled");
    }
  }

  const passed = !failures.some((f) => f.severity === "blocking");
  return { passed, failures, checks };
}

module.exports = { validateDocument, toMinor, fromMinor, REQUIRED_FIELDS, SUPPORTED_CURRENCIES };
