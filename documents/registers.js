// ============================================================================
// Registers (registry Layer 2, BE-01/02/09/10).
//
// A register is not a transaction: it is a DERIVED LISTING of a population for a
// period, and it exists to be reconciled. That is the whole point — the registry's
// cardinal rule is that a tax figure must be traceable to a BE/GL record, and
// until now there was no BE record to trace to.
//
//   BE-01  VAT output register  (sales daybook)   → reconciles to 2300
//   BE-02  VAT input register   (purchase daybook) → reconciles to 2200
//   BE-09  AR sub-ledger + aging                   → reconciles to 1100
//   BE-10  AP sub-ledger + aging                   → reconciles to 2000
//
// All arithmetic is integer minor units. A register never plugs a difference: it
// reports it and refuses to be filed.
// ============================================================================

const { toMinor, fromMinor } = require("./validate");

const MINOR = (v) => toMinor(v) ?? 0n;

/**
 * Per-line VAT arithmetic: tax must equal base × rate, rounded half-up at the
 * minor unit. This catches the most common register defect — a rate typed into a
 * line whose tax figure came from somewhere else.
 */
function expectedTax(baseMinor, ratePercent) {
  const bp = toMinor(ratePercent); // "20.00" -> 2000 basis points
  if (bp == null) return null;
  return (baseMinor * bp + 5000n) / 10000n;
}

/**
 * Build a VAT register from invoice/payment lines.
 * @param {Array<{reference,tax_point_date,party,vat_category_code,rate,base_amount,tax_amount,reverse_charge?}>} lines
 */
function renderVatRegister(lines) {
  const rows = [];
  const byCategory = {};
  let base = 0n;
  let tax = 0n;

  lines.forEach((l, i) => {
    const baseMinor = MINOR(l.base_amount);
    const taxMinor = MINOR(l.tax_amount);
    const category = String(l.vat_category_code || "").toUpperCase();
    const expected = l.rate != null ? expectedTax(baseMinor, l.rate) : null;

    rows.push({
      line_no: i + 1,
      reference: l.reference || null,
      tax_point_date: l.tax_point_date || null,
      party: l.party || null,
      vat_category_code: category || null,
      rate: l.rate != null ? String(l.rate) : null,
      base_amount: fromMinor(baseMinor),
      tax_amount: fromMinor(taxMinor),
      tax_arithmetic_ok: expected == null ? null : expected === taxMinor,
    });

    base += baseMinor;
    tax += taxMinor;
    const bucket = (byCategory[category] = byCategory[category] || { base: 0n, tax: 0n, lines: 0 });
    bucket.base += baseMinor;
    bucket.tax += taxMinor;
    bucket.lines += 1;
  });

  const categories = Object.entries(byCategory)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, v]) => ({ code, lines: v.lines, base_amount: fromMinor(v.base), tax_amount: fromMinor(v.tax) }));

  return {
    register: "VAT",
    rows,
    categories,
    totals: { base_amount: fromMinor(base), tax_amount: fromMinor(tax), gross_amount: fromMinor(base + tax), line_count: rows.length },
    checks: [
      {
        code: "VAT_LINE_ARITHMETIC",
        ok: rows.every((r) => r.tax_arithmetic_ok !== false),
        detail: `${rows.filter((r) => r.tax_arithmetic_ok === false).length} line(s) where tax != base x rate`,
      },
    ],
  };
}

const BUCKETS = [
  { key: "current", label: "Not yet due", min: null, max: 0 },
  { key: "d1_30", label: "1-30 days", min: 1, max: 30 },
  { key: "d31_60", label: "31-60 days", min: 31, max: 60 },
  { key: "d61_90", label: "61-90 days", min: 61, max: 90 },
  { key: "d90_plus", label: "Over 90 days", min: 91, max: null },
];

/** Whole days from due_date to asOf; negative before the due date. */
function daysOverdue(dueDate, asOf) {
  const a = Date.parse(`${dueDate}T00:00:00Z`);
  const b = Date.parse(`${asOf}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.floor((b - a) / 86400000);
}

function bucketFor(days) {
  if (days == null) return null;
  for (const b of BUCKETS) {
    if (b.min == null && days <= 0) return b.key;
    if (b.min != null && days >= b.min && (b.max == null || days <= b.max)) return b.key;
  }
  return "d90_plus";
}

/**
 * Build an aging schedule from outstanding items.
 * @param {Array<{party,due_date,amount,reference?}>} items
 * @param {{asOf:string, controlBalance?:string}} opts
 */
function renderAging(items, { asOf, controlBalance = null } = {}) {
  const byParty = new Map();
  const unbucketed = [];

  for (const item of items) {
    const days = item.due_date ? daysOverdue(item.due_date, asOf) : null;
    const key = bucketFor(days);
    if (!key) {
      unbucketed.push({ party: item.party, due_date: item.due_date || null, reason: "no due date" });
      continue;
    }
    const party = String(item.party || "(unnamed)");
    if (!byParty.has(party)) byParty.set(party, { party, buckets: Object.fromEntries(BUCKETS.map((b) => [b.key, 0n])) });
    byParty.get(party).buckets[key] += MINOR(item.amount);
  }

  const parties = [...byParty.values()]
    .map((p) => {
      const total = Object.values(p.buckets).reduce((s, v) => s + v, 0n);
      const row = { party: p.party, total: fromMinor(total) };
      for (const b of BUCKETS) row[b.key] = fromMinor(p.buckets[b.key]);
      return row;
    })
    .sort((a, b) => a.party.localeCompare(b.party));

  const totals = {};
  let grand = 0n;
  for (const b of BUCKETS) {
    const v = [...byParty.values()].reduce((s, p) => s + p.buckets[b.key], 0n);
    totals[b.key] = fromMinor(v);
    grand += v;
  }
  totals.total = fromMinor(grand);

  const control = controlBalance == null ? null : MINOR(controlBalance);
  return {
    register: "AGING",
    as_of: asOf,
    buckets: BUCKETS.map((b) => ({ key: b.key, label: b.label })),
    parties,
    totals: { ...totals, party_count: parties.length, control_balance: control == null ? null : fromMinor(control) },
    unbucketed,
    checks: [
      {
        code: "AGING_BUCKETS_SUM",
        ok: parties.every((p) => BUCKETS.reduce((s, b) => s + MINOR(p[b.key]), 0n) === MINOR(p.total)),
        detail: "every party's buckets must sum to its total",
      },
      {
        code: "AGING_CONTROL_RECONCILIATION",
        ok: control == null || control === grand,
        detail: control == null ? "no control balance supplied" : `aging total ${fromMinor(grand)} vs control ${fromMinor(control)}${grand === control ? "" : ` (difference ${fromMinor(control - grand)})`}`,
      },
    ],
  };
}

function render(register, input) {
  switch (register) {
    case "VAT.SALES":
    case "VAT.PURCHASE":
      return renderVatRegister(input.lines || []);
    case "AR.AGING":
    case "AP.AGING":
      return renderAging(input.items || [], { asOf: input.as_of, controlBalance: input.control_balance });
    default:
      throw new Error(`unknown register ${register}`);
  }
}

module.exports = { render, renderVatRegister, renderAging, expectedTax, daysOverdue, bucketFor, BUCKETS };
