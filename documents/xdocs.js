// ============================================================================
// Xdocs — internal documents.
//
//   Adoc  · accounting · PROVES a transaction (invoice, payment, credit note, JE)
//   wrdoc · warehouse  · DESCRIBES a movement (receipt, issue, transfer, adjust)
//   Xdoc  · operations · COMMITS or approves (PO, object approval, contract)
//
// Three jobs, all deterministic:
//
//   1. seed()      — install the system-default catalog (idempotent, versioned)
//   2. validate()  — required data + types + double-entry balance
//   3. classify()  — which Xdoc type(s) a source document could become
//
// The workflow is a property of the type (workflow_skill_id + workflow_step), not
// a choice the model makes. The legs come from the type's template and the chart
// of accounts — never from an LLM.
// ============================================================================

const crypto = require("crypto");
const { db, getConfig } = require("./config");
const { CATALOG, CATALOG_VERSION, ACCOUNT_CODES } = require("./xdoc-catalog");
const { toMinor, fromMinor, SUPPORTED_CURRENCIES } = require("./validate");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// M2: which envelope fields each family must carry. A warehouse movement has no
// VAT tax point; a VAT declaration has no tax point of its own (its period_key
// does that job). Everything carries a sequential number and a posting period.
// A tax point (Art 226(7)) only exists where there is a SUPPLY. These types are
// not supplies — a payroll run, a depreciation charge, a revaluation or a
// reconciliation has no VAT moment, and requiring one would make operators
// invent a date. The list is deliberately an EXCEPTION list: a type added later
// defaults to requiring a tax point, so the mistake is "asks for one" rather
// than "silently accepts a document with no tax moment at all".
const NON_SUPPLY_DOCUMENTS = new Set([
  "ADOC.JRNL.ADJ",
  "ADOC.FX.REVAL",
  "ADOC.RECON.BANK",
  "ADOC.RECON.SUBLEDGER",
  "ADOC.RECON.VAT",
  "ADOC.PAY.ROLL",
  "ADOC.FA.DEPRECIATION",
  "ADOC.LEASE.RECOGNITION",
  "ADOC.WHT",
  "ADOC.STOCK.VALUATION",
  "ADOC.ECL.PROVISION",
  "ADOC.PROVISION",
  "ADOC.IMPAIRMENT",
  // M7: absorption and variance are internal cost movements, not supplies
  "ADOC.WIP.ABSORB",
  "ADOC.COST.VARIANCE",
  "TAXDOC.PAYEE.STATUS",
  "XDOC.TAX.RESIDENCY",
]);

const FAMILY_ENVELOPE = {
  accounting: ["posting_period", "doc_number", "tax_point_date"],
  warehouse: ["posting_period", "doc_number"],
  operations: ["doc_number"],
  tax: ["posting_period", "doc_number"],
  reporting: ["posting_period", "doc_number"],
};
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const FAMILIES = ["accounting", "warehouse", "operations", "tax", "reporting"];

// --- decimal helpers (no floats anywhere) -----------------------------------
const DEC_RE = /^-?\d+(\.\d{1,4})?$/;

function toScaled(value, scale) {
  if (typeof value === "number") return null; // a JS number is never acceptable money
  const s = String(value ?? "").trim();
  if (!DEC_RE.test(s)) return null;
  const negative = s.startsWith("-");
  const [i, f = ""] = s.replace("-", "").split(".");
  const digits = f.padEnd(scale, "0").slice(0, scale);
  const n = BigInt(i) * 10n ** BigInt(scale) + BigInt(digits || "0");
  return negative ? -n : n;
}

/** quantity (4dp) × unit cost (2dp) → amount (2dp), integer math throughout. */
function multiply(a, b) {
  const qa = toScaled(a, 4);
  const qb = toScaled(b, 2);
  if (qa == null || qb == null) return null;
  const product = qa * qb; // scale 4 (qty) + 2 (cost) = 6 decimal places
  // Target is money minor units (2dp): divide by 10^4, rounding half-up.
  const divisor = 10000n;
  const rounded = (product + divisor / 2n) / divisor;
  return fromMinor(rounded);
}

// --- catalog seeding --------------------------------------------------------
/**
 * Install/refresh the system defaults. Rows that a human has touched
 * (is_system_default = 0, or status != 'approved') are left alone — the catalog
 * seeds defaults, it does not overwrite decisions.
 */
function seed(pat = db(), { families = null } = {}) {
  const exists = pat.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='xdoc_types'").get();
  if (!exists) throw new Error("xdoc_types missing — run migrations first");

  const insertType = pat.prepare(`
    INSERT INTO xdoc_types (type_code, family, short_name, purpose, proves_transaction, requires_ledger,
      numbering, movement_type, movement_context, next_move_type, next_move_trigger, approval_gate,
      workflow_skill_id, workflow_step, standard_ref, catalog_version, is_system_default, status)
    VALUES (@type_code, @family, @short_name, @purpose, @proves_transaction, @requires_ledger,
      @numbering, @movement_type, @movement_context, @next_move_type, @next_move_trigger, @approval_gate,
      @workflow_skill_id, @workflow_step, @standard_ref, @catalog_version, @is_system_default, @status)`);

  const updateType = pat.prepare(`
    UPDATE xdoc_types SET family=@family, short_name=@short_name, purpose=@purpose,
      proves_transaction=@proves_transaction, requires_ledger=@requires_ledger, numbering=@numbering,
      movement_type=@movement_type, movement_context=@movement_context, next_move_type=@next_move_type,
      next_move_trigger=@next_move_trigger, approval_gate=@approval_gate, workflow_skill_id=@workflow_skill_id,
      workflow_step=@workflow_step, standard_ref=@standard_ref, catalog_version=@catalog_version,
      updated_at=datetime('now')
    WHERE type_code=@type_code AND is_system_default=1 AND status='approved'`);

  const insertField = pat.prepare(`
    INSERT OR REPLACE INTO xdoc_fields (type_code, field, data_type, required, enum_values, notes, standard_ref)
    VALUES (?,?,?,?,?,?,?)`);
  const insertLeg = pat.prepare(`
    INSERT OR REPLACE INTO xdoc_legs (type_code, leg_no, side, account_code, amount_expr, condition)
    VALUES (?,?,?,?,?,?)`);
  const clearFields = pat.prepare("DELETE FROM xdoc_fields WHERE type_code = ?");
  const clearLegs = pat.prepare("DELETE FROM xdoc_legs WHERE type_code = ?");

  let created = 0;
  let updated = 0;
  let skipped = 0;

  const wanted = families ? CATALOG.filter((t) => families.includes(t.family)) : CATALOG;

  const run = pat.transaction(() => {
    for (const t of wanted) {
      const row = {
        type_code: t.type_code,
        family: t.family,
        short_name: t.short_name,
        purpose: t.purpose,
        proves_transaction: t.proves_transaction ? 1 : 0,
        requires_ledger: t.requires_ledger ? 1 : 0,
        numbering: t.numbering || null,
        movement_type: t.movement_type || null,
        movement_context: t.movement_context || null,
        next_move_type: t.next_move_type || null,
        next_move_trigger: t.next_move_trigger || "none",
        approval_gate: t.approval_gate || "accounting",
        workflow_skill_id: t.workflow_skill_id || null,
        workflow_step: t.workflow_step || null,
        standard_ref: t.standard_ref || null,
        catalog_version: t.catalog_version || CATALOG_VERSION,
        is_system_default: t.is_system_default ? 1 : 0,
        status: t.status || "approved",
      };

      const existing = pat.prepare("SELECT is_system_default, status FROM xdoc_types WHERE type_code = ?").get(t.type_code);
      if (!existing) {
        insertType.run(row);
        created++;
      } else if (existing.is_system_default === 1 && existing.status === "approved") {
        updateType.run(row);
        updated++;
      } else {
        skipped++; // a human edited or deprecated it — never clobber
        continue;
      }

      clearFields.run(t.type_code);
      for (const f of t.fields || []) {
        insertField.run(t.type_code, f.field, f.data_type, f.required ? 1 : 0, f.enum_values ? JSON.stringify(f.enum_values) : null, f.notes || null, f.standard_ref || null);
      }
      clearLegs.run(t.type_code);
      for (const l of t.legs || []) {
        insertLeg.run(t.type_code, l.leg_no, l.side, l.account_code, l.amount_expr, l.condition || null);
      }
    }
  });
  run();

  return { created, updated, skipped, catalog_version: CATALOG_VERSION };
}

// --- reads ------------------------------------------------------------------
function list({ family = null, status = "approved" } = {}) {
  const where = [];
  const params = [];
  if (family) {
    where.push("family = ?");
    params.push(family);
  }
  if (status) {
    where.push("status = ?");
    params.push(status);
  }
  return db()
    .prepare(`SELECT * FROM xdoc_types ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY family, type_code`)
    .all(...params);
}

function get(typeCode) {
  const pat = db();
  const type = pat.prepare("SELECT * FROM xdoc_types WHERE type_code = ?").get(typeCode);
  if (!type) return null;
  const fields = pat
    .prepare("SELECT field, data_type, required, enum_values, notes, standard_ref FROM xdoc_fields WHERE type_code = ? ORDER BY required DESC, field")
    .all(typeCode)
    .map((f) => ({ ...f, required: !!f.required, enum_values: f.enum_values ? JSON.parse(f.enum_values) : null }));
  const legs = pat
    .prepare("SELECT leg_no, side, account_code, amount_expr, condition FROM xdoc_legs WHERE type_code = ? ORDER BY leg_no, side DESC")
    .all(typeCode);
  return { ...type, proves_transaction: !!type.proves_transaction, requires_ledger: !!type.requires_ledger, is_system_default: !!type.is_system_default, fields, legs };
}

/** The workflow this Xdoc type fulfils, resolved against `skills`. */
function workflow(typeCode) {
  const type = db().prepare("SELECT workflow_skill_id, workflow_step FROM xdoc_types WHERE type_code = ?").get(typeCode);
  if (!type || !type.workflow_skill_id) return null;
  let skill = null;
  try {
    skill = db()
      .prepare("SELECT skill_id, name, version, status FROM skills WHERE skill_id = ? OR lower(name) = lower(?) ORDER BY version DESC LIMIT 1")
      .get(type.workflow_skill_id, type.workflow_skill_id);
  } catch (_) {
    // skills table absent (bare/brand-new DB): report the binding as unavailable
    // rather than crashing validation.
    return { skill_id: null, skill_name: type.workflow_skill_id, version: null, status: "unavailable", step: type.workflow_step };
  }
  return {
    skill_id: skill ? skill.skill_id : null,
    skill_name: skill ? skill.name : type.workflow_skill_id,
    version: skill ? skill.version : null,
    status: skill ? skill.status : "missing",
    step: type.workflow_step,
  };
}

// --- validation -------------------------------------------------------------
// Fields where an empty array is economically meaningless (an invoice with no
// lines, an ESL with no lines, a payment that settles nothing). Distinct from
// arrays where empty is a legitimate value: open_gaps, unmatched_lines, movements.
const NON_EMPTY_ARRAYS = new Set(["line_items", "lines", "settles", "policies", "disclosures"]);

function checkField(def, value) {
  if (value === undefined || value === null || value === "") return `${def.field} is required`;
  switch (def.data_type) {
    case "decimal": {
      if (typeof value === "number") return `${def.field} must be a decimal STRING (got a JS number — floats are not accepted)`;
      if (toMinor(value) == null && toScaled(value, 4) == null) return `${def.field} must be a decimal string like "1250.00"`;
      return null;
    }
    case "integer": {
      if (typeof value === "number" && Number.isInteger(value)) return null;
      if (/^-?\d+$/.test(String(value))) return null;
      return `${def.field} must be an integer`;
    }
    case "date":
      return DATE_RE.test(String(value)) ? null : `${def.field} must be an ISO date (YYYY-MM-DD)`;
    case "currency":
      return SUPPORTED_CURRENCIES.includes(String(value).toUpperCase()) ? null : `${def.field} must be an ISO 4217 code`;
    case "uuid":
      return UUID_RE.test(String(value)) ? null : `${def.field} must be a UUID`;
    case "enum":
      return (def.enum_values || []).includes(String(value)) ? null : `${def.field} must be one of: ${(def.enum_values || []).join(", ")}`;
    case "array":
      // An empty array is present — "no open gaps", "every line matched".
      // Whether emptiness is meaningful is decided per field below.
      return Array.isArray(value) ? null : `${def.field} must be an array`;
    case "object":
      return typeof value === "object" ? null : `${def.field} must be an object`;
    default:
      return String(value).length ? null : `${def.field} must be a non-empty string`;
  }
}



/**
 * Financial statements (Layer 4). These are claims about a period, so the checks
 * are articulation checks: the statement must agree with itself and with the
 * books. A statutory-basis statement with open registry gaps is refused — the
 * whole point of M4 was to make that knowable.
 */
const STATEMENT_GAPS = new Set(["FS-01", "FS-02", "FS-03", "FS-04", "FS-05"]);

function checkStatement(data, add) {
  if (!STATEMENT_GAPS.has(data.__type__)) return;
}

/**
 * Per-type arithmetic that the double-entry balance check cannot express: a
 * balanced entry can still be economically wrong (payroll that does not add up,
 * a disposal whose gain disagrees with its proceeds, a reconciliation claiming
 * a difference that is not the difference).
 */
/** An asset's depreciation charge, tolerating either key. */
const charge0 = (a) => scaled(a.depreciation_charge) ?? 0n;

const TYPE_RULES = {
  "ADOC.PAY.ROLL"(data, add) {
    const gross = scaled(data.gross_wages);
    const employer = scaled(data.employer_contributions) ?? 0n;
    const net = scaled(data.net_pay);
    const tax = scaled(data.income_tax_withheld) ?? 0n;
    const social = scaled(data.social_total) ?? 0n;
    if (gross == null || net == null) return;
    if (gross + employer !== net + tax + social) {
      add("PAYROLL_DOES_NOT_BALANCE", `gross ${fromMinor(gross)} + employer ${fromMinor(employer)} != net ${fromMinor(net)} + tax ${fromMinor(tax)} + social ${fromMinor(social)}`);
    }
  },

  "WRDOC.ADJUST"(data, add) {
    // The direction lives in the sign of quantity_delta, and the amount is its
    // absolute value: a leg amount is a magnitude, the entry's direction is the
    // side. A negative debit is a credit wearing a disguise.
    const delta = scaled(data.quantity_delta);
    const cost = scaled(data.unit_cost);
    const extended = scaled(data.extended_cost);
    if (delta != null && cost != null && extended != null) {
      const expected = (delta < 0n ? -delta : delta) * cost / 100n;
      if (expected !== extended) {
        add("ADJUSTMENT_AMOUNT_MISSTATED", `extended_cost ${fromMinor(extended)} != |quantity_delta ${fromMinor(delta)}| × unit_cost ${fromMinor(cost)} = ${fromMinor(expected)}`);
      }
    }
    // Exactly one direction, never both and never neither.
    if (Number(data.overage) === 1 && Number(data.no_overage) === 1) {
      add("ADJUSTMENT_DIRECTION_AMBIGUOUS", "an adjustment is either an overage or a shrinkage — both flags are set");
    }
    if (delta != null) {
      const shouldBeOverage = delta > 0n;
      if (shouldBeOverage && Number(data.overage) !== 1) {
        add("ADJUSTMENT_DIRECTION_MISSING", "a positive quantity_delta is an overage, but the overage flag is not set — it would post as shrinkage");
      }
      if (!shouldBeOverage && delta < 0n && Number(data.no_overage) !== 1) {
        add("ADJUSTMENT_DIRECTION_MISSING", "a negative quantity_delta is a shrinkage, but the shrinkage flag is not set");
      }
      if (delta === 0n) add("ADJUSTMENT_IS_A_NO_OP", "quantity_delta is zero: nothing moved, so there is nothing to adjust");
    }
  },

  "ADOC.PUR.SELF_BILLED"(data, add) {
    // The whole point of Art 224 is that the authority exists before the invoice.
    if (!data.supplier_agreement_ref) {
      add("SELF_BILLING_WITHOUT_AGREEMENT", "a self-billed invoice requires the supplier's agreement reference (VAT Dir. Art 224)");
    }
    if (data.doc_date && data.agreement_valid_to && String(data.doc_date) > String(data.agreement_valid_to)) {
      add("SELF_BILLING_AGREEMENT_EXPIRED", `invoice dated ${data.doc_date} but the agreement expired ${data.agreement_valid_to}`);
    }
    if (data.doc_date && data.agreement_valid_from && String(data.doc_date) < String(data.agreement_valid_from)) {
      add("SELF_BILLING_AGREEMENT_NOT_YET_VALID", `invoice dated ${data.doc_date} precedes the agreement ${data.agreement_valid_from}`);
    }
  },

  "ADOC.SAL.SUMMARY_INVOICE"(data, add) {
    const net = scaled(data.net_amount);
    const tax = scaled(data.tax_amount);
    const covered = Array.isArray(data.covered_invoices) ? data.covered_invoices : [];
    const count = Number(data.supply_count);
    if (covered.length && Number.isFinite(count) && count !== covered.length) {
      add("SUMMARY_SUPPLY_COUNT_MISMATCH", `supply_count ${count} != ${covered.length} covered references`);
    }
    if (covered.length) {
      const cNet = covered.reduce((s, c) => s + (scaled(c.net_amount) ?? 0n), 0n);
      const cTax = covered.reduce((s, c) => s + (scaled(c.tax_amount) ?? 0n), 0n);
      if (net != null && cNet !== net) {
        add("SUMMARY_NET_DOES_NOT_SUM", `covered supplies total ${fromMinor(cNet)} != net_amount ${fromMinor(net)} — the summary cannot be re-derived`);
      }
      if (tax != null && cTax !== tax) {
        add("SUMMARY_TAX_DOES_NOT_SUM", `covered tax totals ${fromMinor(cTax)} != tax_amount ${fromMinor(tax)}`);
      }
      // Each supply has its own tax point; a reference outside the stated period
      // means the summary is claiming a period it does not cover.
      const outOfPeriod = covered.filter((c) => c.tax_point_date && data.period_start && data.period_end && (String(c.tax_point_date) < String(data.period_start) || String(c.tax_point_date) > String(data.period_end)));
      if (outOfPeriod.length) {
        add("SUMMARY_TAX_POINT_OUTSIDE_PERIOD", `${outOfPeriod.length} covered supply/supplies have a tax point outside ${data.period_start}..${data.period_end}`);
      }
    }
  },

  "ADOC.SAL.SIMPLIFIED"(data, add) {
    const gross = scaled(data.gross_amount);
    const threshold = scaled(data.simplified_threshold);
    if (gross != null && threshold != null && gross > threshold) {
      add("SIMPLIFIED_THRESHOLD_EXCEEDED", `gross ${fromMinor(gross)} exceeds the simplified-invoicing threshold ${fromMinor(threshold)} (Art 220a) — a full invoice is required`);
    }
    if (data.vat_category_code && !["S", "Z", "E"].includes(String(data.vat_category_code))) {
      add("SIMPLIFIED_CATEGORY_NOT_ALLOWED", `category ${data.vat_category_code} needs the full invoice content (Art 226), not the simplified form`);
    }
  },

  // --- Layer 2 registers: a listing whose closing balance is a sum ---------
  "REG.STOCK.LEDGER"(data, add) {
    const lines = Array.isArray(data.lines) ? data.lines : [];
    const openingQty = scaled(data.opening_quantity);
    const openingVal = scaled(data.opening_value);
    const closingQty = scaled(data.closing_quantity);
    const closingVal = scaled(data.closing_value);
    if (!lines.length) return;
    const dQty = lines.reduce((s, l) => s + (scaled(l.quantity_change) ?? 0n), 0n);
    const dVal = lines.reduce((s, l) => s + (scaled(l.value_change) ?? 0n), 0n);
    if (openingQty != null && closingQty != null && openingQty + dQty !== closingQty) {
      add("STOCK_LEDGER_QUANTITY_DOES_NOT_ROLL", `opening ${fromMinor(openingQty)} + movements ${fromMinor(dQty)} != closing ${fromMinor(closingQty)}`);
    }
    if (openingVal != null && closingVal != null && openingVal + dVal !== closingVal) {
      add("STOCK_LEDGER_VALUE_DOES_NOT_ROLL", `opening value ${fromMinor(openingVal)} + movements ${fromMinor(dVal)} != closing ${fromMinor(closingVal)}`);
    }
    const glMovement = scaled(data.gl_movement);
    if (glMovement != null && dVal !== glMovement) {
      add("STOCK_LEDGER_DOES_NOT_RECONCILE", `movement value ${fromMinor(dVal)} != the ${data.gl_account_code} movement ${fromMinor(glMovement)}`);
    }
    // A running balance that does not run is a transcription error, and it is the
    // one error a totals check cannot see.
    let running = openingQty;
    for (const [i, l] of lines.entries()) {
      if (running == null) break;
      running += scaled(l.quantity_change) ?? 0n;
      const stated = scaled(l.running_quantity);
      if (stated != null && stated !== running) {
        add("STOCK_LEDGER_RUNNING_BALANCE_WRONG", `line ${i + 1} states a running quantity of ${fromMinor(stated)}; the movements give ${fromMinor(running)}`);
        break;
      }
    }
  },

  "REG.FIXED_ASSETS"(data, add) {
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const t = data.totals || {};
    if (!assets.length) return;
    let cost = 0n;
    let accumulated = 0n;
    let charge = 0n;
    for (const a of assets) {
      cost += scaled(a.cost) ?? 0n;
      charge += scaled(a.depreciation_charge) ?? 0n;
      const opening = scaled(a.opening_accumulated_depreciation) ?? 0n;
      const additions = scaled(a.additions) ?? 0n;
      const disposals = scaled(a.disposals) ?? 0n;
      const closing = scaled(a.closing_accumulated_depreciation) ?? 0n;
      accumulated += closing;
      if (opening + additions + charge0(a) - disposals !== closing) {
        // per-asset roll-forward: opening + additions + charge − disposals
        add("ASSET_DEPRECIATION_DOES_NOT_ROLL", `${a.description || a.asset_id || "?"}: opening ${fromMinor(opening)} + additions ${fromMinor(additions)} + charge ${fromMinor(charge0(a))} - disposals ${fromMinor(disposals)} != closing ${fromMinor(closing)}`);
      }
      const netBook = (scaled(a.cost) ?? 0n) - closing;
      if (netBook < 0n) add("ASSET_OVER_DEPRECIATED", `${a.description || a.asset_id || "?"}: accumulated depreciation exceeds cost — net book value would be negative`);
    }
    const statedCost = scaled(t.cost);
    if (statedCost != null && statedCost !== cost) {
      add("ASSET_REGISTER_COST_MISSTATED", `totals.cost ${fromMinor(statedCost)} != the sum of the assets ${fromMinor(cost)}`);
    }
    const glMovement = scaled(data.gl_movement);
    if (glMovement != null && charge !== glMovement) {
      add("ASSET_REGISTER_CHARGE_DISAGREES", `depreciation charge ${fromMinor(charge)} != the ${data.gl_depreciation_expense_account} movement ${fromMinor(glMovement)}`);
    }
    const statedAcc = scaled(t.accumulated_depreciation);
    if (statedAcc != null && statedAcc !== accumulated) {
      add("ASSET_ACCUMULATED_MISSTATED", `totals.accumulated_depreciation ${fromMinor(statedAcc)} != the sum of the assets ${fromMinor(accumulated)}`);
    }
  },

  "REG.GRNI"(data, add) {
    const lines = Array.isArray(data.lines) ? data.lines : [];
    const t = data.totals || {};
    if (!lines.length) return;
    let open = 0n;
    for (const l of lines) {
      const value = scaled(l.value) ?? 0n;
      const invoiced = scaled(l.invoiced_value) ?? 0n;
      if (invoiced > value) {
        add("GRNI_OVER_INVOICED", `${l.po_reference || "?"}: invoiced ${fromMinor(invoiced)} exceeds received value ${fromMinor(value)} — the invoice is for goods that were not received`);
      }
      open += value - invoiced;
    }
    const statedOpen = scaled(t.open_value);
    if (statedOpen != null && statedOpen !== open) {
      add("GRNI_OPEN_VALUE_MISSTATED", `totals.open_value ${fromMinor(statedOpen)} != the sum of the lines ${fromMinor(open)}`);
    }
    const glBalance = scaled(data.gl_balance);
    if (glBalance != null && glBalance !== open) {
      add("GRNI_DOES_NOT_RECONCILE", `the ${data.gl_account_code} balance ${fromMinor(glBalance)} != the open received-not-invoiced value ${fromMinor(open)}`);
    }
    // An old open line is the completeness risk this register exists to expose.
    const aged = lines.filter((l) => Number(l.age_days) > 90);
    const disclosed = new Set((Array.isArray(data.aged_lines) ? data.aged_lines : []).map((a) => a.po_reference));
    const undisclosed = aged.filter((l) => !disclosed.has(l.po_reference));
    if (undisclosed.length) {
      add("GRNI_AGED_AND_UNDISCLOSED", `${undisclosed.length} line(s) are open beyond 90 days and are not in aged_lines — an ageing accrual nobody explains is an accrual nobody tests`);
    }
  },

  "REG.REVENUE.CONTRACTS"(data, add) {
    const contracts = Array.isArray(data.contracts) ? data.contracts : [];
    const t = data.totals || {};
    if (!contracts.length) return;
    let price = 0n;
    let recognised = 0n;
    let deferred = 0n;
    let asset = 0n;
    let liability = 0n;
    for (const c of contracts) {
      const p = scaled(c.transaction_price) ?? 0n;
      const r = scaled(c.recognised_to_date) ?? 0n;
      const d = scaled(c.deferred) ?? 0n;
      price += p; recognised += r; deferred += d;
      if (r + d !== p) {
        add("CONTRACT_DOES_NOT_RECONCILE", `${c.contract_ref || "?"}: recognised ${fromMinor(r)} + deferred ${fromMinor(d)} != transaction price ${fromMinor(p)}`);
      }
      if (r > p) add("CONTRACT_OVER_RECOGNISED", `${c.contract_ref || "?"}: recognised ${fromMinor(r)} exceeds the transaction price ${fromMinor(p)} (IFRS 15.120)`);
      // Deferred revenue on a contract with nothing left to deliver is a liability
      // that will never be earned.
      if (Number(c.obligations_complete) === 1 && d > 0n) {
        add("CONTRACT_COMPLETE_BUT_DEFERRED", `${c.contract_ref || "?"}: all performance obligations are complete yet ${fromMinor(d)} remains deferred — revenue that should have been recognised`);
      }
      // IFRS 15.105: a contract is EITHER a contract asset (we performed first) or a
      // contract liability (they paid first). A row claiming both is a netting that
      // has not been done. Recognised > 0 with deferred > 0 is normal — that is a
      // contract partly performed and partly prepaid, and it nets to one of these.
      const cAsset = scaled(c.contract_asset) ?? 0n;
      const cLiability = scaled(c.contract_liability) ?? 0n;
      if (cAsset > 0n && cLiability > 0n) {
        add("CONTRACT_ASSET_AND_LIABILITY", `${c.contract_ref || "?"}: both a contract asset ${fromMinor(cAsset)} and a contract liability ${fromMinor(cLiability)} — present the net position (IFRS 15.105)`);
      }
      asset += cAsset;
      liability += cLiability;
    }
    const checks = [["transaction_price", price], ["recognised", recognised], ["deferred", deferred]];
    for (const [key, value] of checks) {
      const stated = scaled(t[key]);
      if (stated != null && stated !== value) add("CONTRACT_TOTAL_MISSTATED", `totals.${key} ${fromMinor(stated)} != the sum of the contracts ${fromMinor(value)}`);
    }
    const statedAsset = scaled(t.contract_asset);
    if (statedAsset != null && statedAsset !== asset) {
      add("CONTRACT_ASSET_DISAGREES", `totals.contract_asset ${fromMinor(statedAsset)} != the contracts' contract assets ${fromMinor(asset)}`);
    }
    const statedLiability = scaled(t.contract_liability);
    if (statedLiability != null && statedLiability !== liability) {
      add("CONTRACT_LIABILITY_DISAGREES", `totals.contract_liability ${fromMinor(statedLiability)} != the contracts' contract liabilities ${fromMinor(liability)}`);
    }
  },

  "REG.LEASES"(data, add) {
    const leases = Array.isArray(data.leases) ? data.leases : [];
    const t = data.totals || {};
    if (!leases.length) return;
    let rou = 0n;
    let liability = 0n;
    let interest = 0n;
    for (const l of leases) {
      const r = scaled(l.rou_asset) ?? 0n;
      const liab = scaled(l.lease_liability) ?? 0n;
      const current = scaled(l.current_portion) ?? 0n;
      const nonCurrent = scaled(l.non_current_portion) ?? 0n;
      rou += r; liability += liab; interest += scaled(l.interest_expense) ?? 0n;
      if (current + nonCurrent !== liab) {
        add("LEASE_SPLIT_DOES_NOT_ADD_UP", `${l.lease_ref || "?"}: current ${fromMinor(current)} + non-current ${fromMinor(nonCurrent)} != liability ${fromMinor(liab)}`);
      }
      // A right-of-use asset and its liability start equal (IFRS 16.24); they only
      // diverge through initial direct costs and incentives.
      const drift = r - liab;
      if (drift > 5000n || drift < -5000n) {
        add("LEASE_ROU_VS_LIABILITY", `${l.lease_ref || "?"}: right-of-use ${fromMinor(r)} and liability ${fromMinor(liab)} differ by ${fromMinor(drift)} — explain the initial direct costs or correct the figure`);
      }
      if (l.start_date && l.end_date && Number(l.term_months)) {
        const months = (new Date(l.end_date) - new Date(l.start_date)) / (86400000 * 30.44);
        if (Math.abs(months - Number(l.term_months)) > 1.5) {
          add("LEASE_TERM_DISAGREES_WITH_DATES", `${l.lease_ref || "?"}: term ${l.term_months} months but the dates give ${Math.round(months)}`);
        }
      }
    }
    const statedLiability = scaled(t.lease_liability);
    if (statedLiability != null && statedLiability !== liability) {
      add("LEASE_TOTAL_MISSTATED", `totals.lease_liability ${fromMinor(statedLiability)} != the sum of the leases ${fromMinor(liability)}`);
    }
    if (Number(data.short_term_exemption_applied) === 1 && !data.exemption_policy) {
      add("LEASE_EXEMPTION_WITHOUT_POLICY", "the short-term/low-value exemption is applied without stating the policy (IFRS 16.6) — the choice is an accounting policy, not a bookkeeping convenience");
    }
    void rou; void interest;
  },

  // --- Layer 5 filings: the amount remitted must be explained by its parts --
  "TAXDOC.VAT.REFUND"(data, add) {
    const claimed = scaled(data.input_tax_claimed);
    const lines = Array.isArray(data.claim_lines) ? data.claim_lines : [];
    if (claimed != null && lines.length) {
      const eligible = lines.filter((l) => Number(l.eligible) !== 0);
      const sum = eligible.reduce((s, l) => s + (scaled(l.tax_amount) ?? 0n), 0n);
      if (sum !== claimed) {
        add("REFUND_CLAIM_DOES_NOT_SUM", `eligible invoice tax totals ${fromMinor(sum)} != input_tax_claimed ${fromMinor(claimed)}`);
      }
      const ineligibleLeak = lines.filter((l) => Number(l.eligible) === 0 && (scaled(l.tax_amount) ?? 0n) > 0n);
      if (ineligibleLeak.length) {
        add("INELIGIBLE_TAX_IN_CLAIM", `${ineligibleLeak.length} line(s) marked ineligible carry tax and would be claimed — Art 4 exclusions must be removed, not merely flagged`);
      }
    }
    if (data.claim_period_start && data.claim_period_end) {
      const days = (Date.parse(data.claim_period_end) - Date.parse(data.claim_period_start)) / 86400000;
      if (days > 366) add("REFUND_PERIOD_TOO_LONG", `claim period spans ${Math.round(days)} days; the maximum is one calendar year (Dir. 2008/9/EC Art 16)`);
    }
    if (data.filed_date && data.filing_deadline && String(data.filed_date) > String(data.filing_deadline)) {
      add("REFUND_CLAIM_LATE", `filed ${data.filed_date}, after the ${data.filing_deadline} deadline — the claim is time-barred`);
    }
    if (Number(data.minimum_threshold_met) === 0) {
      add("REFUND_BELOW_THRESHOLD", "the claim is below the minimum (€50/quarter, €400/year) and may be refused (Dir. 2008/9/EC Art 5)");
    }
    if (data.refund_decision === "approved" && data.amount_refunded === undefined) {
      add("REFUND_WITHOUT_AMOUNT", "a decision of approved/partially_approved must state the amount refunded");
    }
  },

  "TAXDOC.DAC7.REPORT"(data, add) {
    const sellers = Array.isArray(data.sellers) ? data.sellers : [];
    const count = Number(data.seller_count);
    if (sellers.length && Number.isFinite(count) && count !== sellers.length) {
      add("DAC7_COUNT_MISMATCH", `seller_count ${count} != ${sellers.length} seller records — the reportable population is wrong`);
    }
    const missingTin = sellers.filter((s) => !s.tin && !s.address_only_member_state);
    if (missingTin.length) {
      add("DAC7_SELLER_WITHOUT_TIN", `${missingTin.length} seller(s) have neither a TIN nor a member state of address — Art 8ac(2) requires one of them`);
    }
    const total = scaled(data.total_consideration);
    const sum = sellers.reduce((s, x) => s + (scaled(x.consideration) ?? 0n), 0n);
    if (total != null && sellers.length && sum !== total) {
      add("DAC7_CONSIDERATION_MISSTATED", `seller considerations total ${fromMinor(sum)} != total_consideration ${fromMinor(total)}`);
    }
    const fees = scaled(data.total_fees);
    const feeSum = sellers.reduce((s, x) => s + (scaled(x.fees) ?? 0n), 0n);
    if (fees != null && sellers.length && feeSum !== fees) {
      add("DAC7_FEES_MISSTATED", `seller fees total ${fromMinor(feeSum)} != total_fees ${fromMinor(fees)}`);
    }
    // A fee larger than the consideration it is taken from is a data error, not a
    // loss-making sale.
    const impossible = sellers.filter((x) => (scaled(x.fees) ?? 0n) > (scaled(x.consideration) ?? 0n));
    if (impossible.length) add("DAC7_FEES_EXCEED_CONSIDERATION", `${impossible.length} seller(s) have fees greater than consideration`);
    for (const e of Array.isArray(data.excluded_sellers) ? data.excluded_sellers : []) {
      if (!e.exclusion_reason) add("DAC7_EXCLUSION_WITHOUT_REASON", `seller ${e.seller_id || "?"} is excluded with no reason recorded`);
    }
  },

  "TAXDOC.US.W2"(data, add) {
    const stmts = Array.isArray(data.employee_statements) ? data.employee_statements : [];
    const count = Number(data.employee_count);
    if (stmts.length && Number.isFinite(count) && count !== stmts.length) {
      add("W2_COUNT_MISMATCH", `employee_count ${count} != ${stmts.length} statements — the W-3 population disagrees with the statements`);
    }
    const t = data.transmittal_totals || {};
    const sumOf = (key) => stmts.reduce((s, e) => s + (scaled(e[key]) ?? 0n), 0n);
    for (const [box, key] of [["box1", "box1_wages"], ["box2", "box2_federal_tax"], ["box3", "box3_ss_wages"], ["box4", "box4_ss_tax"], ["box5", "box5_medicare_wages"], ["box6", "box6_medicare_tax"]]) {
      const stated = scaled(t[box]);
      if (stated == null || !stmts.length) continue;
      const sum = sumOf(key);
      if (sum !== stated) add("W3_DOES_NOT_AGREE", `transmittal ${box} ${fromMinor(stated)} != the sum of the statements ${fromMinor(sum)}`);
    }
    const base = scaled(data.ss_wage_base);
    if (base != null) {
      const over = stmts.filter((e) => (scaled(e.box3_ss_wages) ?? 0n) > base);
      if (over.length) add("SS_WAGE_BASE_EXCEEDED", `${over.length} employee(s) report Social Security wages above the ${fromMinor(base)} wage base`);
    }
    // Medicare wages below Social Security wages is legitimate only when the base
    // cap bites; otherwise one of the two boxes is wrong.
    if (base != null) {
      const odd = stmts.filter((e) => {
        const ss = scaled(e.box3_ss_wages) ?? 0n;
        const med = scaled(e.box5_medicare_wages) ?? 0n;
        return med < ss && ss < base;
      });
      if (odd.length) add("W2_BOX3_EXCEEDS_BOX5", `${odd.length} statement(s) report Social Security wages above Medicare wages below the wage base — one box is wrong`);
    }
  },

  "TAXDOC.US.1095C"(data, add) {
    const stmts = Array.isArray(data.employee_statements) ? data.employee_statements : [];
    const count = Number(data.employee_count);
    if (stmts.length && Number.isFinite(count) && count !== stmts.length) {
      add("ACA_COUNT_MISMATCH", `employee_count ${count} != ${stmts.length} statements`);
    }
    const t = data.transmittal || {};
    if (t.total_1095c_count !== undefined && stmts.length && Number(t.total_1095c_count) !== stmts.length) {
      add("ACA_TRANSMITTAL_DISAGREES", `1094-C reports ${t.total_1095c_count} statements, ${stmts.length} are present`);
    }
    if (Number(data.is_applicable_large_employer) === 1 && !stmts.length) {
      add("ALE_WITHOUT_STATEMENTS", "an applicable large employer must file a statement for every full-time employee");
    }
    const badCode = stmts.filter((e) => e.offer_code && !/^1[A-I]$/.test(String(e.offer_code)));
    if (badCode.length) add("ACA_OFFER_CODE_INVALID", `${badCode.length} statement(s) carry an offer code outside 1A-1I`);
    const missingPremium = stmts.filter((e) => String(e.offer_code || "").startsWith("1") && e.offer_code !== "1A" && (scaled(e.lowest_cost_premium) ?? 0n) === 0n);
    if (missingPremium.length) {
      add("ACA_PREMIUM_MISSING", `${missingPremium.length} offer(s) that are not 1A must state the lowest-cost self-only premium`);
    }
  },

  "TAXDOC.US.CASH_REPORT"(data, add) {
    const total = scaled(data.total_cash_received);
    const lines = Array.isArray(data.transaction_lines) ? data.transaction_lines : [];
    if (total != null && total <= 1000000n) {
      add("BELOW_8300_THRESHOLD", `total cash ${fromMinor(total)} does not exceed $10,000 — no Form 8300 is due`);
    }
    if (total != null && lines.length) {
      const sum = lines.reduce((s, l) => s + (scaled(l.amount) ?? 0n), 0n);
      if (sum !== total) add("8300_LINES_DO_NOT_SUM", `transaction lines total ${fromMinor(sum)} != total_cash_received ${fromMinor(total)}`);
    }
    if (data.transaction_date && data.filed_date) {
      const days = (Date.parse(data.filed_date) - Date.parse(data.transaction_date)) / 86400000;
      if (days > 15) add("8300_FILED_LATE", `filed ${Math.round(days)} days after the transaction; Form 8300 is due within 15 days`);
    }
    if (!data.payer_tin && Number(data.payer_identification_refused) !== 1) {
      add("PAYER_TIN_MISSING_UNDISCLOSED", "no payer TIN and no recorded refusal — the refusal itself must be reported");
    }
  },

  "TAXDOC.US.FOREIGN.ASSET"(data, add) {
    const accounts = Array.isArray(data.accounts) ? data.accounts : [];
    const aggregate = scaled(data.maximum_aggregate_value);
    if (aggregate != null && accounts.length) {
      const sum = accounts.reduce((s, a) => s + (scaled(a.max_value_usd) ?? 0n), 0n);
      if (sum !== aggregate) {
        add("FOREIGN_ASSETS_DO_NOT_SUM", `account maxima total ${fromMinor(sum)} != maximum_aggregate_value ${fromMinor(aggregate)}`);
      }
    }
    const threshold = scaled(data.threshold_applicable);
    if (aggregate != null && threshold != null && aggregate <= threshold) {
      add("BELOW_FOREIGN_ASSET_THRESHOLD", `maximum aggregate ${fromMinor(aggregate)} does not exceed the ${fromMinor(threshold)} threshold for ${data.regime}`);
    }
    const noRate = accounts.filter((a) => a.max_value_local && !a.fx_rate_used);
    if (noRate.length) add("FOREIGN_ACCOUNT_WITHOUT_RATE", `${noRate.length} account(s) report a local-currency maximum with no rate used to translate it`);
    if (String(data.regime) === "FORM_5472" && !(Array.isArray(data.related_party_transactions) && data.related_party_transactions.length)) {
      add("5472_WITHOUT_REPORTABLE_TRANSACTIONS", "Form 5472 reports related-party transactions; an empty schedule is a filing that says nothing");
    }
  },

  "TAXDOC.US.WHT.RETURN"(data, add) {
    const recipients = Array.isArray(data.recipients) ? data.recipients : [];
    const total = scaled(data.total_withheld);
    if (total != null && recipients.length) {
      const sum = recipients.reduce((s, r) => s + (scaled(r.amount_withheld) ?? 0n), 0n);
      if (sum !== total) add("WHT_TOTAL_MISSTATED", `recipient withholding totals ${fromMinor(sum)} != total_withheld ${fromMinor(total)}`);
    }
    for (const r of recipients) {
      const gross = scaled(r.gross_amount);
      const rate = scaled(r.withholding_rate);
      const withheld = scaled(r.amount_withheld);
      if (gross != null && rate != null && withheld != null) {
        // rate is a percentage with 2dp, gross is money with 2dp → /10000
        const expected = (gross * rate) / 10000n;
        const drift = expected - withheld;
        if (drift > 1n || drift < -1n) {
          add("WHT_DOES_NOT_EQUAL_BASE_TIMES_RATE", `${r.name || "recipient"}: withheld ${fromMinor(withheld)} != gross ${fromMinor(gross)} × ${(Number(rate) / 100).toFixed(2)}% (${fromMinor(expected)})`);
        }
      }
    }
    if (Number(data.treaty_claimed) === 1 && Number(data.w8_on_file) !== 1) {
      add("TREATY_RATE_WITHOUT_W8", "a treaty rate is claimed but no W-8/W-9 is on file (IRC 1441; reg. 1.1441-6) — the reduced rate is unsupported");
    }
    const missingForeignId = recipients.filter((r) => !r.tin_or_foreign_id);
    if (missingForeignId.length) add("WHT_RECIPIENT_WITHOUT_ID", `${missingForeignId.length} recipient(s) have neither a TIN nor a foreign identifying number`);
  },

  "TAXDOC.US.STATE"(data, add) {
    const lines = Array.isArray(data.jurisdiction_lines) ? data.jurisdiction_lines : [];
    const due = scaled(data.tax_due);
    if (due != null && lines.length) {
      const sum = lines.reduce((s, l) => s + (scaled(l.tax_due) ?? 0n), 0n);
      if (sum !== due) add("STATE_TAX_DOES_NOT_SUM", `jurisdiction lines total ${fromMinor(sum)} != tax_due ${fromMinor(due)}`);
      for (const l of lines) {
        const base = scaled(l.taxable_base);
        const rate = scaled(l.rate);
        const tax = scaled(l.tax_due);
        if (base != null && rate != null && tax != null) {
          const expected = (base * rate) / 10000n;
          const drift = expected - tax;
          if (drift > 1n || drift < -1n) add("STATE_LINE_RATE_MISMATCH", `${l.jurisdiction || "?"}: tax ${fromMinor(tax)} != base ${fromMinor(base)} × ${(Number(rate) / 100).toFixed(2)}%`);
        }
      }
    }
    const prepayments = scaled(data.prepayments) ?? 0n;
    const balance = scaled(data.balance_due);
    if (due != null && balance != null && due - prepayments !== balance) {
      add("STATE_BALANCE_MISSTATED", `tax_due ${fromMinor(due)} - prepayments ${fromMinor(prepayments)} != balance_due ${fromMinor(balance)}`);
    }
    if (String(data.nexus_basis) === "none" && (scaled(data.tax_due) ?? 0n) > 0n) {
      add("NEXUS_NONE_BUT_TAX_DUE", "no nexus is claimed yet tax is due — either the nexus basis or the amount is wrong");
    }
  },

  // --- Layer 4 reporting: a group figure has to be re-derivable -----------
  "GL-12"(data, add) {
    const members = Array.isArray(data.members) ? data.members : [];
    const elims = Array.isArray(data.eliminations) ? data.eliminations : [];
    const cons = data.consolidated || {};

    const dr = elims.reduce((s, e) => s + (scaled(e.debit_amount) ?? 0n), 0n);
    const cr = elims.reduce((s, e) => s + (scaled(e.credit_amount) ?? 0n), 0n);
    if (elims.length && dr !== cr) {
      add("ELIMINATIONS_DO_NOT_BALANCE", `elimination debits ${fromMinor(dr)} != credits ${fromMinor(cr)} — an elimination is a journal entry, not a subtraction`);
    }

    const sumOf = (key) => members.reduce((s, m) => s + (scaled(m[key]) ?? 0n), 0n);
    const check = (key, lessElim) => {
      const stated = scaled(cons[key]);
      if (stated == null) return;
      const expected = sumOf(key) - lessElim;
      if (expected !== stated) {
        add("CONSOLIDATION_DOES_NOT_ADD_UP", `${key}: members total ${fromMinor(sumOf(key))} less eliminations ${fromMinor(lessElim)} = ${fromMinor(expected)}, but consolidated says ${fromMinor(stated)}`);
      }
    };
    // Only assets and revenue are reduced by eliminations in this model; the
    // others must at least equal the sum of the members when nothing eliminates.
    check("total_assets", dr);
    check("revenue", dr);

    // NCI is the share of subsidiary equity the group does not own. A group
    // balance sheet that omits it overstates the parent's claim.
    const nciStated = scaled(data.non_controlling_interest);
    if (nciStated != null && members.length) {
      const equity = members.reduce((s, m) => s + (scaled(m.equity) ?? 0n), 0n);
      const owned = members.reduce((s, m) => {
        const pct = scaled(m.ownership_pct);
        return s + ((scaled(m.equity) ?? 0n) * (pct ?? 0n)) / 10000n;
      }, 0n);
      const nciExpected = equity - owned;
      if (nciExpected !== nciStated) {
        add("NCI_MISSTATED", `non-controlling interest ${fromMinor(nciStated)} != the ${fromMinor(nciExpected)} the ownership percentages imply`);
      }
    }

    // A subsidiary left out of a consolidation is a judgement, and judgements in a
    // group report are disclosable.
    for (const e of Array.isArray(data.excluded_subsidiaries) ? data.excluded_subsidiaries : []) {
      if (!e.reason) add("EXCLUSION_WITHOUT_REASON", `subsidiary ${e.entity || "?"} is excluded from the consolidation with no reason given (IFRS 10.4)`);
    }
  },

  "FS-06"(data, add) {
    const k = data.key_figures || {};
    const num = (key) => scaled(k[key]);
    const revenue = num("revenue");
    const cogs = num("cost_of_sales");
    const gross = num("gross_profit");
    if (revenue != null && cogs != null && gross != null && revenue - cogs !== gross) {
      add("MDA_GROSS_PROFIT_MISSTATED", `revenue ${fromMinor(revenue)} - cost of sales ${fromMinor(cogs)} != gross profit ${fromMinor(gross)}`);
    }
    const opex = num("operating_expenses");
    const operating = num("operating_result");
    if (gross != null && opex != null && operating != null && gross - opex !== operating) {
      add("MDA_OPERATING_RESULT_MISSTATED", `gross profit ${fromMinor(gross)} - operating expenses ${fromMinor(opex)} != operating result ${fromMinor(operating)}`);
    }
    const assets = num("total_assets");
    const liab = num("total_liabilities");
    const equity = num("total_equity");
    if (assets != null && liab != null && equity != null && assets !== liab + equity) {
      add("MDA_BALANCE_SHEET_MISSTATED", `total assets ${fromMinor(assets)} != liabilities ${fromMinor(liab)} + equity ${fromMinor(equity)}`);
    }
    if (!data.extract_hash) {
      add("MDA_WITHOUT_EXTRACT", "a management report quoting figures must cite the ledger extract they came from (TAX-2)");
    }
    // A forecast is allowed; an unexplained forecast is not.
    for (const f of Array.isArray(data.forward_looking) ? data.forward_looking : []) {
      if (!f.basis) add("FORECAST_WITHOUT_BASIS", `forward-looking statement "${String(f.statement || "?").slice(0, 60)}" has no stated basis`);
    }
  },

  "FS-07"(data, add) {
    const assessment = data.materiality_assessment || {};
    const assessed = new Set((assessment.topics_assessed || []).map(String));
    const REQUIRED_TOPICS = ["E1", "E2", "E3", "E4", "E5", "S1", "S2", "S3", "S4", "G1"];
    const notAssessed = REQUIRED_TOPICS.filter((t) => !assessed.has(t));
    if (Array.isArray(assessment.topics_assessed) && notAssessed.length) {
      add("MATERIALITY_TOPIC_MISSING", `no materiality conclusion for ${notAssessed.join(", ")} (ESRS 2 IRO-1 requires all ten)`);
    }

    const points = Array.isArray(data.datapoints) ? data.datapoints : [];
    const silent = points.filter((p) => (p.value_or_text === undefined || p.value_or_text === null || p.value_or_text === "") && !Number(p.not_material));
    if (silent.length) {
      add("DATAPOINT_SILENTLY_EMPTY", `${silent.length} datapoint(s) are empty without a not-material judgement: ${silent.map((p) => p.code || "?").slice(0, 8).join(", ")}`);
    }
    const unjustified = points.filter((p) => Number(p.not_material) && !p.justification);
    if (unjustified.length) {
      add("NOT_MATERIAL_WITHOUT_JUSTIFICATION", `${unjustified.length} datapoint(s) are judged not material with no justification recorded`);
    }
    const topicPrefixes = new Set(points.map((p) => String(p.code || "").split("-")[0]));
    const unreported = REQUIRED_TOPICS.filter((t) => assessed.has(t) && !topicPrefixes.has(t));
    if (points.length && unreported.length) {
      add("MATERIAL_TOPIC_NOT_REPORTED", `${unreported.join(", ")} judged material but carries no datapoint`);
    }
  },

  "FS-08"(data, add) {
    if (data.period_end && data.report_date && String(data.report_date) < String(data.period_end)) {
      add("AUDIT_REPORT_BEFORE_PERIOD_END", `report dated ${data.report_date}, before the period it reports on ends ${data.period_end} (ISA 700.49)`);
    }
    const opinion = String(data.opinion || "");
    if (opinion && opinion !== "unmodified" && !data.basis_for_modification) {
      // ISA 705 wants a Basis for Modification section, not merely the ordinary
      // "we audited per ISAs" paragraph — the latter explains the work, not the
      // qualification.
      add("MODIFIED_OPINION_WITHOUT_BASIS", `a ${opinion} opinion requires a basis for modification (ISA 705.20), not only the basis for opinion`);
    }
    if (Number(data.is_listed) === 1 && !(Array.isArray(data.key_audit_matters) && data.key_audit_matters.length)) {
      add("KAM_MISSING_FOR_LISTED_ENTITY", "a listed entity's audit report must communicate Key Audit Matters (ISA 701.2)");
    }
    if (Number(data.going_concern_material_uncertainty) === 1 && !data.going_concern_section) {
      add("GOING_CONCERN_SECTION_MISSING", "a material uncertainty requires its own section under ISA 570.22");
    }
    const letter = data.representation_letter || {};
    if (letter.date && data.report_date && String(letter.date) > String(data.report_date)) {
      add("REPRESENTATION_LETTER_AFTER_REPORT", `representations dated ${letter.date} follow the audit report ${data.report_date} — they must exist before it is signed (ISA 580.20)`);
    }
    if (Array.isArray(data.statements_audited) && data.statements_audited.length) {
      const expected = ["FS-01", "FS-02", "FS-03", "FS-04", "FS-05"];
      const missing = expected.filter((s) => !data.statements_audited.includes(s));
      if (missing.length) add("OPINION_COVERS_PART_OF_A_SET", `the opinion omits ${missing.join(", ")} — an opinion on part of a set is misleading`);
    }
  },

  "FS-09"(data, add) {
    const covered = Array.isArray(data.statements_covered) ? data.statements_covered : [];
    const expected = ["FS-01", "FS-02", "FS-03", "FS-04", "FS-05"];
    const missing = expected.filter((s) => !covered.includes(s));
    if (covered.length && missing.length) {
      add("ESEF_PACKAGE_INCOMPLETE", `the package omits ${missing.join(", ")} — a partial package is a partial filing (ESEF RTS)`);
    }
    if (!Number(data.tagged_facts)) {
      add("NO_TAGGED_FACTS", "a structured report with no tagged fact is not machine-readable");
    }
    if (data.format && data.taxonomy_version) {
      const isEsef = String(data.format).startsWith("esef");
      if (isEsef && !/^ifrs/i.test(String(data.taxonomy_version)) && !/^\d{4}-\d{2}-\d{2}$/.test(String(data.taxonomy_version))) {
        add("TAXONOMY_VERSION_UNRECOGNISED", `taxonomy "${data.taxonomy_version}" is neither an IFRS taxonomy nor a dated ESEF release`);
      }
    }
    if (!data.report_package_hash || !/^[0-9a-f]{64}$/i.test(String(data.report_package_hash))) {
      add("PACKAGE_HASH_MISSING", "the report package must be identified by the SHA-256 of its bytes, not a file name");
    }
    if (!data.extract_hash) {
      add("ESEF_WITHOUT_EXTRACT", "the tagged figures must cite the ledger extract they came from (TAX-2)");
    }
  },

  "FS-10"(data, add) {
    const contents = Array.isArray(data.contents) ? data.contents : [];
    const required = ["FS-01", "FS-02", "FS-03", "FS-04", "FS-05", "FS-06", "FS-08"];
    const present = new Set(contents.map((c) => String(c.document_type || "")));
    const missing = required.filter((d) => !present.has(d));
    if (contents.length && missing.length) {
      add("ANNUAL_REPORT_INCOMPLETE", `the filed package omits ${missing.join(", ")} — a published annual report contains the statements, the management report and the audit report`);
    }
    const badDates = contents.filter((c) => c.filed_date && data.period_end && String(c.filed_date) < String(data.period_end));
    if (badDates.length) {
      add("FILED_BEFORE_PERIOD_END", `${badDates.length} item(s) filed before the period they report on ended`);
    }
    for (const c of contents) {
      if (c.sha256 && !/^[0-9a-f]{64}$/i.test(String(c.sha256))) {
        add("CONTENT_HASH_INVALID", `${c.document_type || "?"}: sha256 is not a 64-character digest — "published" means the exact bytes are recoverable`);
      }
    }
    if (Number(data.is_consolidated) === 1 && !contents.some((c) => String(c.document_type) === "GL-12")) {
      add("CONSOLIDATED_WITHOUT_WORKSHEET", "the report claims to be consolidated but the GL-12 worksheet is not part of the file");
    }
    if (data.amends_reference && Number(data.is_final) !== 1) {
      add("AMENDMENT_NOT_FINAL", "a filing that amends another must be marked final (is_final = 1)");
    }
  },

  // --- Layer 1 evidence: a document that records a claim must reconcile to
  // --- itself, even when it posts nothing. -------------------------------
  "XDOC.SALES_ORDER"(data, add) {
    const net = scaled(data.net_amount);
    const lines = Array.isArray(data.line_items) ? data.line_items : [];
    if (net != null && lines.length) {
      const sum = lines.reduce((s, l) => s + (scaled(l.amount) ?? (scaled(l.quantity) ?? 0n) * (scaled(l.unit_price) ?? 0n) / 100n), 0n);
      if (sum !== net) add("SALES_ORDER_LINES_DO_NOT_SUM", `line items total ${fromMinor(sum)} != net_amount ${fromMinor(net)}`);
    }
    if (data.order_date && data.requested_delivery_date && String(data.requested_delivery_date) < String(data.order_date)) {
      add("DELIVERY_BEFORE_ORDER", `requested delivery ${data.requested_delivery_date} precedes the order date ${data.order_date}`);
    }
  },

  "XDOC.STOCK_COUNT"(data, add) {
    const lines = Array.isArray(data.lines) ? data.lines : [];
    const stated = scaled(data.variance_value);
    if (!lines.length) return;
    let expected = 0n;
    for (const l of lines) {
      const book = scaled(l.book_quantity);
      const counted = scaled(l.counted_quantity);
      const cost = scaled(l.unit_cost) ?? 0n;
      if (book == null || counted == null) continue;
      expected += ((counted - book) * cost) / 100n; // quantity × cost, both scaled
    }
    if (stated != null && expected !== stated) {
      add("COUNT_VARIANCE_MISSTATED", `variance_value ${fromMinor(stated)} != the sum the lines imply ${fromMinor(expected)}`);
    }
    if (data.count_date && data.frozen_at && String(data.frozen_at).slice(0, 10) !== String(data.count_date)) {
      add("COUNT_FROZEN_ON_ANOTHER_DAY", `stock was frozen at ${data.frozen_at} but counted on ${data.count_date} — movements in between are unaccounted for`);
    }
  },

  "XDOC.ORIGIN.DECL"(data, add) {
    // A preference claim without a criterion is an unsupported claim; an expired
    // certificate supports nothing.
    if (Number(data.preferential) === 1 && !data.origin_criterion) {
      add("PREFERENCE_WITHOUT_CRITERION", "a preferential origin claim requires the origin criterion it rests on (UCC Art 59-62)");
    }
    if (data.valid_to && data.valid_from && String(data.valid_to) < String(data.valid_from)) {
      add("ORIGIN_VALIDITY_INVERTED", `valid_to ${data.valid_to} precedes valid_from ${data.valid_from}`);
    }
    if (data.hs_code && !/^\d{6,10}$/.test(String(data.hs_code).replace(/[.\s]/g, ""))) {
      add("HS_CODE_NOT_CLASSIFIABLE", `hs_code "${data.hs_code}" is not a 6-10 digit heading — the origin rule is per heading`);
    }
    if (Number(data.preferential) === 1 && String(data.origin_country || "") === String(data.exporter_country || "") && data.origin_criterion === "cumulation") {
      add("CUMULATION_WITHOUT_PARTNER", "cumulation needs a partner country; origin and exporter country are identical");
    }
  },

  "XDOC.PAY.INPUT"(data, add) {
    const lines = Array.isArray(data.lines) ? data.lines : [];
    const count = Number(data.employee_count);
    if (lines.length && Number.isFinite(count) && count !== lines.length) {
      add("PAYROLL_INPUT_COUNT_MISMATCH", `employee_count ${count} != ${lines.length} lines — a leaver or a joiner was missed`);
    }
    const hours = scaled(data.total_hours);
    const gross = scaled(data.total_gross);
    if (lines.length) {
      const hSum = lines.reduce((s, l) => s + (scaled(l.hours) ?? 0n), 0n);
      const gSum = lines.reduce((s, l) => s + (scaled(l.gross_pay) ?? 0n), 0n);
      if (hours != null && hSum !== hours) add("PAYROLL_INPUT_HOURS_MISSTATED", `total_hours ${fromMinor(hours)} != the sum of the lines ${fromMinor(hSum)}`);
      if (gross != null && gSum !== gross) add("PAYROLL_INPUT_GROSS_MISSTATED", `total_gross ${fromMinor(gross)} != the sum of the lines ${fromMinor(gSum)}`);
    }
  },

  "XDOC.BOARD.RESOLUTION"(data, add) {
    const present = Number(data.directors_present);
    const entitled = Number(data.directors_entitled);
    const required = Number(data.quorum_required);
    const forVotes = Number(data.votes_for);
    const against = Number(data.votes_against);
    if ([present, entitled, required, forVotes, against].every((n) => Number.isFinite(n))) {
      if (present > entitled) add("MORE_DIRECTORS_THAN_ENTITLED", `${present} present but only ${entitled} entitled — the register does not reconcile`);
      if (present < required) add("NO_QUORUM", `${present} directors present, ${required} required: a resolution passed without quorum is not a resolution`);
      if (forVotes + against > present) add("VOTES_EXCEED_ATTENDEES", `${forVotes} for + ${against} against exceeds the ${present} present`);
      if (forVotes <= against) add("RESOLUTION_NOT_CARRIED", `${forVotes} for ≤ ${against} against — the decision was not passed`);
    }
    if (data.meeting_date && data.effective_date && String(data.effective_date) < String(data.meeting_date)) {
      add("EFFECTIVE_BEFORE_MEETING", `effective ${data.effective_date} precedes the meeting ${data.meeting_date}`);
    }
  },

  "XDOC.SOA"(data, add) {
    const opening = scaled(data.opening_balance);
    const closing = scaled(data.closing_balance);
    const charges = (Array.isArray(data.charges) ? data.charges : []).reduce((s, c) => s + (scaled(c.amount) ?? 0n), 0n);
    const payments = (Array.isArray(data.payments) ? data.payments : []).reduce((s, p) => s + (scaled(p.amount) ?? 0n), 0n);
    if (opening != null && closing != null) {
      const expected = opening + charges - payments;
      if (expected !== closing) {
        add("SOA_DOES_NOT_RECONCILE", `opening ${fromMinor(opening)} + charges ${fromMinor(charges)} - payments ${fromMinor(payments)} = ${fromMinor(expected)}, but the statement closes at ${fromMinor(closing)}`);
      }
    }
    const aging = data.aging || {};
    const buckets = ["current", "days_1_30", "days_31_60", "days_61_90", "over_90"].map((k) => scaled(aging[k]));
    if (closing != null && buckets.every((b) => b != null)) {
      const sum = buckets.reduce((s, b) => s + b, 0n);
      if (sum !== closing) add("AGING_DOES_NOT_SUM", `aging buckets total ${fromMinor(sum)} != closing balance ${fromMinor(closing)}`);
    }
    if (data.period_start && data.period_end && String(data.period_end) < String(data.period_start)) {
      add("SOA_PERIOD_INVERTED", `period_end ${data.period_end} precedes period_start ${data.period_start}`);
    }
  },

  "XDOC.AUDIT.PACKAGE"(data, add) {
    const papers = Array.isArray(data.workpapers) ? data.workpapers : [];
    const uncovered = papers.filter((p) => !p.reviewed_by);
    if (uncovered.length) {
      add("WORKPAPER_UNREVIEWED", `${uncovered.length} workpaper(s) have no reviewer: ${uncovered.map((p) => p.reference || "?").join(", ")} (ISA 230.9)`);
    }
    const assertions = ["existence", "completeness", "valuation", "rights", "presentation"];
    const covered = new Set((data.assertions_covered || []).map(String));
    const missing = assertions.filter((a) => !covered.has(a));
    if (Array.isArray(data.assertions_covered) && missing.length) {
      add("ASSERTION_UNCOVERED", `no evidence for: ${missing.join(", ")} (ISA 315)`);
    }
    const exceptions = Array.isArray(data.unresolved_exceptions) ? data.unresolved_exceptions : [];
    const open = exceptions.filter((e) => !e.resolution);
    if (open.length) add("EXCEPTION_UNRESOLVED", `${open.length} exception(s) have no resolution recorded`);
  },

  "ADOC.FA.DISPOSAL"(data, add) {
    const cost = scaled(data.cost);
    const acc = scaled(data.accumulated_depreciation) ?? 0n;
    const proceeds = scaled(data.proceeds) ?? 0n;
    const result = scaled(data.result_amount) ?? 0n;
    if (cost == null) return;
    const expected = data.result === "gain" ? proceeds - result : data.result === "loss" ? proceeds + result : proceeds;
    if (cost - acc !== expected) {
      add("FA_DISPOSAL_DOES_NOT_BALANCE", `net book value ${fromMinor(cost - acc)} != proceeds ${fromMinor(proceeds)} adjusted by ${data.result} ${fromMinor(result)}`);
    }
  },

  "ADOC.LEASE.RECOGNITION"(data, add) {
    const rou = scaled(data.rou_asset_value);
    const liability = scaled(data.lease_liability_value);
    if (rou != null && liability != null && rou !== liability) {
      add("LEASE_DOES_NOT_BALANCE", `right-of-use asset ${fromMinor(rou)} != lease liability ${fromMinor(liability)} (initial direct costs must be added to both, not one)`);
    }
  },

  "ADOC.LEASE.PAYMENT"(data, add) {
    const payment = scaled(data.payment_amount);
    const interest = scaled(data.interest_component) ?? 0n;
    const principal = scaled(data.principal_component) ?? 0n;
    if (payment != null && interest + principal !== payment) {
      add("LEASE_PAYMENT_DOES_NOT_SPLIT", `interest ${fromMinor(interest)} + principal ${fromMinor(principal)} != payment ${fromMinor(payment)}`);
    }
  },

  "ADOC.RECON.SUBLEDGER"(data, add) {
    const sub = scaled(data.subledger_balance);
    const control = scaled(data.control_balance);
    const diff = scaled(data.difference);
    if (sub == null || control == null || diff == null) return;
    if (sub - control !== diff) {
      add("SUBLEDGER_DIFFERENCE_MISSTATED", `difference ${fromMinor(diff)} != sub-ledger ${fromMinor(sub)} - control ${fromMinor(control)}`);
    }
    if (diff !== 0n) {
      add("SUBLEDGER_NOT_RECONCILED", `sub-ledger and control account differ by ${fromMinor(diff)} — reconciliation failed${data.explanation ? "" : "; an explanation is required"}`);
    }
  },

  "FS-01"(data, add) {
    const t = data.totals || {};
    const assets = scaled(t.total_assets);
    const liab = scaled(t.total_liabilities);
    const eq = scaled(t.total_equity);
    if (assets != null && liab != null && eq != null && assets !== liab + eq) {
      add("BALANCE_SHEET_DOES_NOT_BALANCE", `assets ${fromMinor(assets)} != liabilities ${fromMinor(liab)} + equity ${fromMinor(eq)} (difference ${fromMinor(assets - liab - eq)})`);
    }
    statutoryGaps(data, add);
    statutoryComparatives(data, add);
  },

  "FS-02"(data, add) {
    const t = data.totals || {};
    const rev = scaled(t.revenue);
    const cogs = scaled(t.cost_of_sales) ?? 0n;
    const gross = scaled(t.gross_profit);
    if (rev != null && gross != null && rev - cogs !== gross) {
      add("INCOME_STATEMENT_DOES_NOT_ARTICULATE", `revenue ${fromMinor(rev)} - cost of sales ${fromMinor(cogs)} != gross profit ${fromMinor(gross)}`);
    }
    statutoryGaps(data, add);
    statutoryComparatives(data, add);
  },

  "FS-03"(data, add) {
    const opening = scaled(data.opening_equity);
    const profit = scaled(data.profit_for_period);
    const closing = scaled(data.closing_equity);
    const movements = (Array.isArray(data.movements) ? data.movements : []).reduce((s, m) => s + (scaled(m.amount) ?? 0n), 0n);
    if (opening != null && profit != null && closing != null && opening + profit + movements !== closing) {
      add("EQUITY_DOES_NOT_ARTICULATE", `opening ${fromMinor(opening)} + profit ${fromMinor(profit)} + movements ${fromMinor(movements)} != closing ${fromMinor(closing)}`);
    }
    statutoryGaps(data, add);
  },

  "FS-04"(data, add) {
    const t = data.totals || {};
    const opening = scaled(data.opening_cash);
    const closing = scaled(data.closing_cash);
    const net = scaled(t.net_change);
    if (opening != null && closing != null && net != null && opening + net !== closing) {
      add("CASH_FLOW_DOES_NOT_ARTICULATE", `opening ${fromMinor(opening)} + net change ${fromMinor(net)} != closing ${fromMinor(closing)}`);
    }
    statutoryGaps(data, add);
  },

  "FS-05"(data, add) {
    statutoryGaps(data, add);
  },

  "REG.VAT.SALES"(data, add) {
    vatRegister(data, add);
  },

  "REG.VAT.PURCHASE"(data, add) {
    vatRegister(data, add);
  },

  "REG.AR.AGING"(data, add) {
    agingRegister(data, add);
  },

  "REG.SALES.RETURNS"(data, add) {
    vatRegister(data, add);
    // A return must say what it returns. Without the original the credit note is
    // an assertion, and netting it against sales is unfalsifiable.
    const lines = Array.isArray(data.lines) ? data.lines : [];
    const orphans = lines.filter((l) => !l || !l.original_invoice_ref).length;
    if (orphans) add("RETURNS_WITHOUT_ORIGINAL", `${orphans} credit note line(s) do not name the invoice they return (Art 219)`);
  },

  "REG.TAX"(data, add) {
    const profit = scaled(data.profit_before_tax);
    const taxable = scaled(data.taxable_profit);
    const rate = scaled(data.statutory_rate);
    const current = scaled(data.current_tax_expense);
    const deferred = scaled(data.deferred_tax_expense) ?? 0n;
    const total = scaled(data.total_tax_expense);
    const etr = scaled(data.effective_tax_rate);

    // current tax must be the taxable profit at the statutory rate (basis points)
    if (taxable != null && rate != null && current != null) {
      const expected = (taxable * rate + 5000n) / 10000n;
      if (expected !== current) {
        add("CURRENT_TAX_MISMATCH", `taxable profit ${fromMinor(taxable)} x ${data.statutory_rate}% = ${fromMinor(expected)} != current tax ${fromMinor(current)}`);
      }
    }
    if (current != null && total != null && current + deferred !== total) {
      add("TOTAL_TAX_MISMATCH", `current ${fromMinor(current)} + deferred ${fromMinor(deferred)} != total ${fromMinor(total)}`);
    }
    // ETR = total tax / profit before tax. A zero or negative PBT is a loss year:
    // the ratio is meaningless, so it is not asserted.
    if (profit != null && profit > 0n && total != null && etr != null) {
      const computed = (total * 10000n + profit / 2n) / profit;
      if (computed !== etr) {
        add("ETR_MISMATCH", `total tax ${fromMinor(total)} / profit ${fromMinor(profit)} = ${fromMinor(computed)}% != stated effective rate ${data.effective_tax_rate}%`);
      }
    }
  },

  "ADOC.ECL.PROVISION"(data, add) {
    const opening = scaled(data.allowance_opening);
    const amount = scaled(data.amount) ?? 0n;
    const closing = scaled(data.allowance_closing);
    if (opening == null || closing == null) return;
    const expected = data.direction === "release" ? opening - amount : opening + amount;
    if (expected !== closing) {
      add("ECL_ALLOWANCE_DOES_NOT_ROLL", `opening ${fromMinor(opening)} ${data.direction === "release" ? "-" : "+"} ${fromMinor(amount)} != closing ${fromMinor(closing)}`);
    }
  },

  "ADOC.WIP.ABSORB"(data, add) {
    // The legs are built from the components, so an incorrect total would post a
    // balanced entry that disagrees with its own parts — and the inventory value
    // would be wrong by the difference.
    const labor = scaled(data.labor_cost) ?? 0n;
    const machine = scaled(data.machine_cost) ?? 0n;
    const overhead = scaled(data.overhead_cost) ?? 0n;
    const total = scaled(data.total_absorbed);
    if (total != null && labor + machine + overhead !== total) {
      add(
        "ABSORPTION_DOES_NOT_TOTAL",
        `labour ${fromMinor(labor)} + machine ${fromMinor(machine)} + overhead ${fromMinor(overhead)} = ${fromMinor(labor + machine + overhead)} != stated total ${fromMinor(total)}`
      );
    }
  },

  "ADOC.IMPAIRMENT"(data, add) {
    const carrying = scaled(data.carrying_amount);
    const recoverable = scaled(data.recoverable_amount);
    const loss = scaled(data.impairment_loss) ?? 0n;
    const prior = scaled(data.prior_impairment) ?? 0n;

    if (data.direction === "impairment") {
      if (carrying != null && recoverable != null) {
        const headroom = carrying - recoverable;
        if (headroom <= 0n) {
          add("IMPAIRMENT_DOES_NOT_ARISE", `carrying ${fromMinor(carrying)} is not above recoverable ${fromMinor(recoverable)} — there is nothing to impair`);
        } else if (headroom !== loss) {
          add("IMPAIRMENT_DOES_NOT_ARISE", `carrying ${fromMinor(carrying)} - recoverable ${fromMinor(recoverable)} = ${fromMinor(headroom)} != stated loss ${fromMinor(loss)}`);
        }
      }
    } else {
      // IAS 36.124: goodwill impairment is never reversed. This is the one rule in
      // the catalog that is a legal prohibition, not a consistency check.
      if (data.asset_class === "goodwill") {
        add("GOODWILL_REVERSAL_PROHIBITED", "impairment of goodwill may not be reversed (IAS 36.124)");
      }
      if (prior === 0n) {
        add("REVERSAL_WITHOUT_PRIOR_IMPAIRMENT", "a reversal needs prior_impairment: there is nothing to reverse");
      } else if (loss > prior) {
        add("REVERSAL_EXCEEDS_PRIOR_IMPAIRMENT", `reversal ${fromMinor(loss)} exceeds cumulative prior impairment ${fromMinor(prior)} (IAS 36.116)`);
      }
    }
  },

  "TAXDOC.PAYEE.STATUS"(data, add) {
    // A W-9 with no TIN is not invalid — it is a payee who must suffer backup
    // withholding. Silently accepting it as "no withholding" is the defect.
    const isW9 = data.form_code === "W9";
    if (isW9 && !data.tin && data.backup_withholding !== "yes") {
      add("BACKUP_WITHHOLDING_NOT_FLAGGED", "a W-9 without a TIN requires backup withholding, but backup_withholding is not \"yes\"");
    }
    if (!isW9 && data.chapter === "na") {
      add("CHAPTER_NOT_DETERMINED", `${data.form_code} must determine chapter 3 or chapter 4 status (or neither, explicitly) — "na" is not a decision`);
    }
    if (data.treaty_rate != null && toMinor(data.treaty_rate) > 0n && !data.treaty_country) {
      add("TREATY_RATE_WITHOUT_COUNTRY", "a treaty rate cannot be claimed without naming the treaty country");
    }
    // 30% is the US statutory default when no treaty applies (IRC 1441/1442).
    if (data.treaty_rate != null && toMinor(data.treaty_rate) > 3000n) {
      add("TREATY_RATE_ABOVE_STATUTORY", `treaty rate ${data.treaty_rate}% exceeds the 30% statutory rate`);
    }
    if (data.certified_at && data.expires_at && data.expires_at <= data.certified_at) {
      add("CERTIFICATE_EXPIRES_BEFORE_ISSUE", `expires_at ${data.expires_at} is not after certified_at ${data.certified_at}`);
    }
  },

  "XDOC.TAX.RESIDENCY"(data, add) {
    if (data.valid_from && data.valid_to && data.valid_to <= data.valid_from) {
      add("RESIDENCY_WINDOW_INVALID", `valid_to ${data.valid_to} is not after valid_from ${data.valid_from}`);
    }
    // Issuing during the certified year is normal (a 6166 for 2026 is issued in
    // 2026). Issuing after the window has CLOSED is not.
    if (data.issued_date && data.valid_to && data.issued_date > data.valid_to) {
      add("RESIDENCY_ISSUED_AFTER_VALIDITY", `issued ${data.issued_date} after the validity window closed (${data.valid_to})`);
    }
  },

  "XDOC.PERIOD.CLOSE"(data, add) {
    const items = Array.isArray(data.checklist) ? data.checklist : [];
    const openFromRows = items.filter((i) => i && (i.status === "open" || !i.status)).length;
    const waivedFromRows = items.filter((i) => i && i.status === "waived");
    const statedOpen = Number(data.open_items ?? 0);

    if (statedOpen > 0 || openFromRows > 0) {
      add("CLOSE_WITH_OPEN_ITEMS", `cannot close: ${statedOpen || openFromRows} checklist item(s) are still open`);
    }
    if (!data.trial_balance_hash) {
      add("CLOSE_WITHOUT_TRIAL_BALANCE", "a close must name the trial balance extract it was performed against (ISA 230)");
    }
    if (waivedFromRows.length && !data.approved_by) {
      add("CLOSE_WAIVED_WITHOUT_APPROVAL", `${waivedFromRows.length} item(s) waived without a named approver`);
    }
    if (Number(data.open_items ?? 0) !== openFromRows) {
      add("CLOSE_ITEM_COUNT_MISMATCH", `open_items says ${statedOpen} but ${openFromRows} checklist row(s) are open`);
    }
  },

  "ADOC.PROVISION"(data, add) {
    const opening = scaled(data.opening_balance);
    const closing = scaled(data.closing_balance);
    const charge = scaled(data.charge_for_period) ?? 0n;
    const unwind = scaled(data.unwinding_of_discount) ?? 0n;
    const used = scaled(data.utilised) ?? 0n;
    const released = scaled(data.released) ?? 0n;
    if (opening == null || closing == null) return;
    const expected = opening + charge + unwind - used - released;
    if (expected !== closing) {
      add(
        "PROVISION_DOES_NOT_ROLL",
        `opening ${fromMinor(opening)} + charge ${fromMinor(charge)} + unwind ${fromMinor(unwind)} - utilised ${fromMinor(used)} - released ${fromMinor(released)} != closing ${fromMinor(closing)}`
      );
    }
  },

  "REG.AP.AGING"(data, add) {
    agingRegister(data, add);
  },

  "ADOC.RECON.VAT"(data, add) {
    const ret = scaled(data.vat_return_amount);
    const out = scaled(data.gl_2300_movement) ?? 0n;
    const inp = scaled(data.gl_2200_movement) ?? 0n;
    const diff = scaled(data.difference);
    if (ret == null || diff == null) return;
    if (ret - (out - inp) !== diff) {
      add("VAT_RECON_DIFFERENCE_MISSTATED", `difference ${fromMinor(diff)} != return ${fromMinor(ret)} - (2300 ${fromMinor(out)} - 2200 ${fromMinor(inp)})`);
    }
    if (diff !== 0n) {
      add("VAT_RECON_MISMATCH", `return and GL differ by ${fromMinor(diff)} — the return cannot be filed against these books`);
    }
  },
};

/** Tolerant decimal → scaled integer for rule arithmetic inside validate(). */
function scaled(value) {
  if (value === undefined || value === null || value === "") return null;
  return toScaled(value, 2);
}
/** A statutory statement may not be issued while the books have known gaps. */
function statutoryGaps(data, add) {
  const gaps = Array.isArray(data.open_gaps) ? data.open_gaps : [];
  if (gaps.length && data.presentation_basis && data.presentation_basis !== "management") {
    add(
      "STATUTORY_STATEMENT_WITH_GAPS",
      `${gaps.length} registry document(s) are missing (${gaps.slice(0, 6).join(", ")}${gaps.length > 6 ? ", …" : ""}) — this statement cannot claim ${data.presentation_basis} completeness`
    );
  }
}

/** IAS 1.38: a statutory statement needs a comparative period. */
function statutoryComparatives(data, add) {
  if (data.presentation_basis && data.presentation_basis !== "management" && !data.comparative_period) {
    add("COMPARATIVE_MISSING", `a ${data.presentation_basis} statement requires comparative_period (IAS 1.38)`);
  }
}


/**
 * A VAT register is only useful if the lines are individually defensible and the
 * total meets the GL movement it claims to represent. All three checks are
 * deterministic; a failure means the register cannot back a return.
 */
function vatRegister(data, add) {
  const lines = Array.isArray(data.lines) ? data.lines : [];
  let bad = 0;
  let noTaxPoint = 0;
  let noCategory = 0;

  for (const l of lines) {
    if (!l) continue;
    if (!l.tax_point_date) noTaxPoint++;
    if (!l.vat_category_code) noCategory++;
    const base = toMinor(l.base_amount);
    const tax = toMinor(l.tax_amount);
    if (base == null || tax == null) {
      bad++;
      continue;
    }
    if (l.rate != null) {
      const bp = toMinor(l.rate);
      if (bp != null) {
        const expected = (base * bp + 5000n) / 10000n;
        if (expected !== tax) bad++;
      }
    }
  }

  if (noTaxPoint) add("VAT_LINE_MISSING_TAX_POINT", `${noTaxPoint} register line(s) have no tax_point_date (Art 226(7))`);
  if (noCategory) add("VAT_LINE_MISSING_CATEGORY", `${noCategory} register line(s) have no vat_category_code (Art 226(16))`);
  if (bad) add("VAT_LINE_TAX_MISMATCH", `${bad} register line(s) where tax != base x rate, or an amount is not a decimal string`);

  const declared = toMinor(data.totals?.tax_amount);
  const movement = toMinor(data.gl_tax_movement);
  if (declared != null && movement != null && declared !== movement) {
    add(
      "VAT_REGISTER_DOES_NOT_RECONCILE",
      `register tax ${fromMinor(declared)} != GL movement ${fromMinor(movement)} (difference ${fromMinor(declared - movement)}) — the return cannot rest on this register`
    );
  }
}

/**
 * An aging is a claim that the sub-ledger equals its control account, by bucket.
 * Both halves are checked: the buckets must add to the total per party, and the
 * total must equal the control balance.
 */
function agingRegister(data, add) {
  const parties = Array.isArray(data.parties) ? data.parties : [];
  const bucketKeys = ["current", "d1_30", "d31_60", "d61_90", "d90_plus"];

  let mismatched = 0;
  let computed = 0n;
  for (const p of parties) {
    if (!p) continue;
    const sum = bucketKeys.reduce((s, k) => s + (toMinor(p[k]) ?? 0n), 0n);
    const stated = toMinor(p.total);
    if (stated != null && sum !== stated) mismatched++;
    computed += sum;
  }
  if (mismatched) add("AGING_BUCKETS_MISMATCH", `${mismatched} party row(s) whose buckets do not sum to the stated total`);

  const control = toMinor(data.control_balance);
  const declaredTotal = toMinor(data.totals?.total);
  if (control != null && declaredTotal != null && control !== declaredTotal) {
    add(
      "AGING_CONTROL_MISMATCH",
      `aging total ${fromMinor(declaredTotal)} != control account ${data.control_account_code || "?"} ${fromMinor(control)} (difference ${fromMinor(declaredTotal - control)})`
    );
  }
  if (declaredTotal != null && computed !== declaredTotal && !mismatched) {
    add("AGING_TOTAL_MISMATCH", `sum of buckets ${fromMinor(computed)} != stated total ${fromMinor(declaredTotal)}`);
  }
}

const scoped = (data) => scaled(data.output_tax_declared) != null && scaled(data.input_tax_deductible) != null;

/**
 * Evaluate a leg condition against the payload.
 * Supports "field=value", "field>0", "field", and conjunctions with "&".
 */
function conditionHolds(condition, payload) {
  if (!condition) return true;
  if (condition.includes("&")) {
    return condition.split("&").every((part) => conditionHolds(part.trim(), payload));
  }
  let m = /^(\w+)\s*>\s*(\d+(?:\.\d+)?)$/.exec(condition);
  if (m) {
    const v = toScaled(payload[m[1]], 4);
    return v != null && v > BigInt(Math.round(parseFloat(m[2]) * 10000));
  }
  m = /^(\w+)\s*=\s*(.+)$/.exec(condition);
  if (m) {
    const actual = payload[m[1]];
    if (actual === undefined || actual === null) return false;
    return String(actual).toLowerCase() === m[2].trim().toLowerCase();
  }
  return Boolean(payload[condition]);
}

/** Resolve an amount expression against the payload (decimal string or null). */
function resolveAmount(expr, payload) {
  if (!expr) return null;
  if (expr.startsWith("payload.")) return payload[expr.slice(8)] ?? null;
  const direct = payload[expr];
  if (direct !== undefined) return direct;
  return null;
}

/** Derive extended_cost (quantity × unit_cost) when a type needs it. */
function derive(payload) {
  const out = { ...payload };
  if (out.extended_cost === undefined && out.quantity !== undefined && out.unit_cost !== undefined) {
    const computed = multiply(out.quantity, out.unit_cost);
    if (computed) out.extended_cost = computed;
  }
  // Customs paid at import settles duty and VAT together with the broker.
  if (out.duty_and_vat === undefined && toMinor(out.duty_amount) != null && toMinor(out.import_vat_amount) != null) {
    out.duty_and_vat = fromMinor(toMinor(out.duty_amount) + toMinor(out.import_vat_amount));
  }
  return out;
}

/**
 * Validate a payload against an Xdoc type.
 * @returns {{ok:boolean, type:string, failures:object[], legs:object[]|null, workflow:object|null}}
 */
function validate(typeCode, payload = {}) {
  const type = get(typeCode);
  if (!type) {
    return { ok: false, type: typeCode, failures: [{ code: "UNKNOWN_XDOC_TYPE", message: `No Xdoc type "${typeCode}"` }], legs: null, workflow: null };
  }

  const data = derive(payload);
  const failures = [];

  for (const def of type.fields) {
    // Optional fields that are simply absent are conformant; only a present-but-wrong
    // value is a failure.
    const absent = data[def.field] === undefined || data[def.field] === null || data[def.field] === "";
    if (!def.required && absent) continue;
    const err = checkField(def, data[def.field]);
    if (!err && def.data_type === "array" && NON_EMPTY_ARRAYS.has(def.field) && Array.isArray(data[def.field]) && data[def.field].length === 0) {
      failures.push({ code: "EMPTY_ARRAY", field: def.field, message: `${def.field} must contain at least one row` });
    }
    if (err) {
      failures.push({
        code: def.required ? "MISSING_FIELD" : "BAD_FIELD",
        field: def.field,
        message: err,
        standard_ref: def.standard_ref || null,
      });
    }
  }

  // Balance-bearing types: resolve the legs and require debits == credits.
  let legs = null;
  if (type.requires_ledger) {
    legs = [];
    for (const leg of type.legs) {
      if (!conditionHolds(leg.condition, data)) continue;
      const amount = resolveAmount(leg.amount_expr, data);
      if (amount == null) {
        failures.push({ code: "UNRESOLVED_LEG", message: `${leg.side} ${leg.account_code}: cannot resolve "${leg.amount_expr}" from the payload` });
        continue;
      }
      const minor = toMinor(amount);
      if (minor == null) {
        failures.push({ code: "BAD_LEG_AMOUNT", message: `${leg.side} ${leg.account_code}: "${amount}" is not a decimal amount` });
        continue;
      }
      if (minor === 0n) continue; // a zero leg is a no-op, not a line
      legs.push({ leg_no: leg.leg_no, side: leg.side, account_code: leg.account_code, amount: fromMinor(minor), condition: leg.condition || null });
    }

    if (type.type_code === "ADOC.JRNL.ADJ") {
      // Journal entries carry their own lines; the balance check is the point.
      const lines = Array.isArray(data.lines) ? data.lines : [];
      const dr = lines.filter((l) => l.side === "debit").reduce((s, l) => s + (toMinor(l.amount) ?? 0n), 0n);
      const cr = lines.filter((l) => l.side === "credit").reduce((s, l) => s + (toMinor(l.amount) ?? 0n), 0n);
      if (lines.length && dr !== cr) {
        failures.push({ code: "UNBALANCED_JOURNAL", message: `debits ${fromMinor(dr)} != credits ${fromMinor(cr)}` });
      }
      for (const line of lines) {
        if (line?.account_code && !ACCOUNT_CODES[line.account_code]) {
          failures.push({ code: "UNKNOWN_ACCOUNT", message: `line account ${line.account_code} is not in the chart of accounts` });
        }
      }
    } else if (legs.length) {
      const dr = legs.filter((l) => l.side === "debit").reduce((s, l) => s + (toMinor(l.amount) ?? 0n), 0n);
      const cr = legs.filter((l) => l.side === "credit").reduce((s, l) => s + (toMinor(l.amount) ?? 0n), 0n);
      if (dr !== cr) {
        failures.push({ code: "UNBALANCED_ENTRY", message: `debits ${fromMinor(dr)} != credits ${fromMinor(cr)} — check the account/condition fields` });
      }
      if (!legs.length) failures.push({ code: "NO_LEGS", message: "this type requires a ledger entry but no leg conditions matched" });
    } else {
      failures.push({ code: "NO_LEGS", message: "this type requires a ledger entry but no leg conditions matched" });
    }
  }

  // Unknown account codes are a configuration error, never silently accepted.
  for (const leg of legs || []) {
    if (!ACCOUNT_CODES[leg.account_code]) {
      failures.push({ code: "UNKNOWN_ACCOUNT", message: `account code ${leg.account_code} is not in the chart of accounts` });
    }
  }


  // ---- tax family invariants (registry §10.1) ----------------------------
  if (type.family === "tax") {
    const TAX_ACCOUNTS = new Set(["2200", "2300", "2400", "2420"]);
    for (const leg of legs || []) {
      if (!TAX_ACCOUNTS.has(leg.account_code)) {
        failures.push({
          code: "TAXDOC_PNL_LEG",
          message: `${leg.side} ${leg.account_code} — a taxdoc may only post to 2200/2300/2400/2420 (TAX-1)`,
        });
      }
    }

    // A nil return legitimately posts nothing.
    if (type.type_code === "TAXDOC.VAT.RETURN" && data.return_type === "nil") {
      for (let i = failures.length - 1; i >= 0; i--) {
        if (failures[i].code === "NO_LEGS") failures.splice(i, 1);
      }
    }

    // TAX-3: an amended return names its original and carries deltas.
    if (type.type_code === "TAXDOC.VAT.RETURN" && data.return_type === "amended" && !data.supersedes_doc_id) {
      failures.push({ code: "AMENDED_WITHOUT_ORIGINAL", message: "an amended return must name supersedes_doc_id and carry delta amounts (TAX-3)" });
    }

    // A return may be payable or reclaimable, never both.
    if (scaled(data.vat_payable) > 0n && scaled(data.vat_receivable) > 0n) {
      failures.push({ code: "PAYABLE_AND_RECEIVABLE", message: "vat_payable and vat_receivable cannot both be positive" });
    }

    // The declaration must reconcile to its own components, not just balance.
    if (type.type_code === "TAXDOC.VAT.RETURN" && scoped(data)) {
      const out = scaled(data.output_tax_declared);
      const inp = scaled(data.input_tax_deductible);
      const pay = scaled(data.vat_payable);
      const rec = scaled(data.vat_receivable);
      if (out != null && inp != null && (pay != null || rec != null) && out !== inp + (pay || 0n) - (rec || 0n)) {
        failures.push({
          code: "RETURN_DOES_NOT_BALANCE",
          message: `output ${fromMinor(out)} != input ${fromMinor(inp)} + payable ${fromMinor(pay || 0n)} - receivable ${fromMinor(rec || 0n)}`,
        });
      }
    }

    // ESL: every reported line needs the customer's VAT id (Art 264(1)(b)).
    if (type.type_code === "TAXDOC.VAT.ESL" && Array.isArray(data.lines)) {
      for (const line of data.lines) {
        if (!line?.customer_vat_id) {
          failures.push({ code: "ESL_LINE_WITHOUT_VAT_ID", message: "an ESL line has no customer_vat_id (Art 264(1)(b))" });
        }
      }
    }

    // Intrastat: commodity code is CN8.
    if (type.type_code === "TAXDOC.INTRASTAT" && Array.isArray(data.lines)) {
      for (const line of data.lines) {
        if (!/^\d{8}$/.test(String(line?.commodity_code ?? ""))) {
          failures.push({ code: "INTRASTAT_CN_NOT_8", message: `commodity_code "${line?.commodity_code}" is not 8 digits (Annex V)` });
        }
      }
    }

    // 1099 without a TIN is a backup-withholding decision, never a silent blank.
    if (type.type_code === "TAXDOC.US.INFO_RETURN" && !data.recipient_tin && !data.backup_withholding) {
      failures.push({ code: "INFO_RETURN_TIN_MISSING", message: "no recipient_tin and no backup_withholding flag — filing must not proceed" });
    }

    // TAXDOC_FX: declarations are stated in the functional currency.
    if (data.currency && String(data.currency).toUpperCase() !== getConfig().functionalCurrency) {
      failures.push({
        code: "TAXDOC_FX",
        message: `taxdoc currency ${data.currency} != functional currency ${getConfig().functionalCurrency} (IAS 21.8)`,
      });
    }
  }


  // ---- M2 envelope integrity -------------------------------------------
  const envelope = (FAMILY_ENVELOPE[type.family] || []).filter(
    (f) => !(f === "tax_point_date" && NON_SUPPLY_DOCUMENTS.has(type.type_code))
  );
  for (const field of envelope) {
    const v = data[field];
    if (v === undefined || v === null || v === "") {
      failures.push({
        code: "MISSING_ENVELOPE_FIELD",
        field,
        message: `${field} is required for the ${type.family} family (M2 envelope)`,
      });
    }
  }

  // IAS 21.21: an amount in a foreign currency is unverifiable without the rate
  // and the date it was taken — but only for a document that POSTS. A proforma or
  // an offer in EUR is not yet a monetary item; the rate belongs on the document
  // that eventually hits the ledger.
  const functional = getConfig().functionalCurrency;
  if (type.requires_ledger && data.currency && String(data.currency).toUpperCase() !== functional) {
    for (const field of ["fx_rate", "fx_rate_date"]) {
      if (data[field] === undefined || data[field] === null || data[field] === "") {
        failures.push({
          code: "FX_RATE_MISSING",
          field,
          message: `${field} is required when currency ${data.currency} != functional currency ${functional} (IAS 21.21)`,
        });
      }
    }
  }

  // FX-3 / FX-1: the four deterministic refusals that make the boundary policy enforceable.
  // No heuristics: each one is a field presence test or a string comparison, so the same document
  // is always refused for the same reason.
  if (data.fx_rate !== undefined && data.fx_rate !== null && data.fx_rate !== "") {
    if (data.fx_rate_type === undefined || data.fx_rate_type === null || data.fx_rate_type === "") {
      failures.push({
        code: "FX_RATE_TYPE_MISSING",
        field: "fx_rate_type",
        message: "fx_rate needs fx_rate_type (spot, closing, average): a rate with no type is an unlabelled conversion (FX-3)",
      });
    }
    if (data.fx_rate_source === undefined || data.fx_rate_source === null || data.fx_rate_source === "") {
      failures.push({
        code: "FX_RATE_SOURCE_MISSING",
        field: "fx_rate_source",
        message: "fx_rate needs fx_rate_source (ecb, cbi, bank, contract, manual): a rate with no source cannot be audited (FX-3)",
      });
    }
  }
  if (data.fx_pair !== undefined && data.fx_pair !== null && data.fx_pair !== "") {
    const pair = String(data.fx_pair).toUpperCase();
    const txn = String(data.currency || "").toUpperCase();
    const expected = `${txn}/${functional}`;
    if (pair !== expected) {
      failures.push({
        code: "FX_TRIANGULATION",
        field: "fx_pair",
        message: `fx_pair ${pair} is not ${expected}: an amount converts from its own currency to the functional currency, never through a third (FX-1)`,
      });
    }
  }
  // FX-6: a non-monetary item is measured once, at recognition. A closing revaluation against
  // inventory or PP&E is not a rounding — it is a retranslation that the standards forbid.
  if (type.type_code === "ADOC.FX.REVAL") {
    const account = String(data.monetary_account_code || "");
    const nonMonetary = new Set(["1200", "1210", "1220", "1500", "1510", "1520", "1600", "1700", "1800"]);
    if (nonMonetary.has(account)) {
      failures.push({
        code: "FX_NON_MONETARY_REVAL",
        field: "monetary_account_code",
        message: `account ${account} is non-monetary: it is measured at the recognition-date rate and never retranslated (IAS 21.23(b); PGC NRV 11ª §1.2.2; FX-6)`,
      });
    }
    if (data.fx_realised !== undefined && data.fx_realised !== null && Number(data.fx_realised) !== 0) {
      failures.push({
        code: "FX_REALISED_ON_REVALUATION",
        field: "fx_realised",
        message: "a period-end revaluation is unrealised by construction; a realised difference belongs to a settlement event (IAS 21.23)",
      });
    }
  }

  // The tax point decides the VAT period, so it must fall inside the posting period.
  if (data.tax_point_date && data.posting_period && String(data.tax_point_date).slice(0, 7) !== String(data.posting_period)) {
    failures.push({
      code: "TAX_POINT_OUTSIDE_PERIOD",
      field: "tax_point_date",
      message: `tax point ${data.tax_point_date} falls outside posting period ${data.posting_period} (Art 226(7))`,
    });
  }

  // Per-type arithmetic (see TYPE_RULES).
  const rule = TYPE_RULES[type.type_code];
  if (rule) {
    rule({ ...data, __type__: type.type_code }, (code, message) => failures.push({ code, message: message }));
  }

  // A document hash, once present, must be a SHA-256 hex digest.
  if (data.document_hash !== undefined && data.document_hash !== null && data.document_hash !== "") {
    if (!/^[0-9a-f]{64}$/i.test(String(data.document_hash))) {
      failures.push({ code: "HASH_FORMAT", field: "document_hash", message: "document_hash must be a 64-character SHA-256 hex digest" });
    }
  }

  return {
    ok: failures.length === 0,
    type: type.type_code,
    family: type.family,
    prove: type.purpose,
    requires_ledger: type.requires_ledger,
    failures,
    legs: type.requires_ledger ? legs : [],
    next_move: type.next_move_type ? { type: type.next_move_type, trigger: type.next_move_trigger } : null,
    workflow: workflow(type.type_code),
  };
}

// --- classification ---------------------------------------------------------
// Which Xdoc types a SOURCE document can legitimately become. Deterministic:
// source taxonomy → candidate internal documents. Never a free choice by the LLM.
const SOURCE_BINDINGS = {
  invoice: ["ADOC.PUR.INVOICE", "ADOC.SAL.INVOICE"],
  // A proforma is an OFFER (SD-01) and a packing list is shipment evidence (SD-05).
  // Neither posts: ingesting both a proforma and its invoice must never produce
  // two receivables for one shipment.
  proforma_invoice: ["XDOC.PROFORMA"],
  packing_list: ["WRDOC.PACKING"],
  // The purchase cycle, in the order the documents arrive.
  purchase_order: ["XDOC.PO"],
  goods_receipt: ["WRDOC.GRN"],
  material_issue: ["WRDOC.ISSUE"],
  production_receipt: ["WRDOC.PROD_RCV"],
  shipping_note: ["WRDOC.SHIP"],
  transfer_note: ["WRDOC.TRANSFER"],
  stock_adjustment: ["WRDOC.ADJUST"],
  stock_count: ["XDOC.STOCK_COUNT"],
  supplier_invoice: ["ADOC.PUR.INVOICE"],
  receipt: ["ADOC.CASH.EXPENSE", "ADOC.PAY.OUT"],
  bank_statement: ["ADOC.RECON.BANK", "ADOC.PAY.IN", "ADOC.PAY.OUT"],
  contract: ["XDOC.CONTRACT"],
  report: ["ADOC.JRNL.ADJ"],
  unknown: [],
};

/**
 * Deterministic candidate list for a source document.
 * @param {{document_type:string, fields?:object, direction?:string}} hints
 */
function classify(hints = {}) {
  const sourceType = String(hints.document_type || "unknown").toLowerCase();
  let candidates = [...(SOURCE_BINDINGS[sourceType] || [])];

  const vendor = hints.fields?.vendor_name?.value;
  const customer = hints.fields?.customer_name?.value;
  const invoiceNumber = hints.fields?.invoice_number?.value;

  if (sourceType === "invoice") {
    // "Bill To: <us>" + "Vendor:" means we are the buyer.
    candidates = vendor && customer ? ["ADOC.PUR.INVOICE"] : vendor ? ["ADOC.PUR.INVOICE"] : customer ? ["ADOC.SAL.INVOICE"] : candidates;
    if (!invoiceNumber) candidates = candidates.filter((c) => c !== "ADOC.SAL.INVOICE");
  }
  if (sourceType === "bank_statement") {
    // A statement yields reconciliation plus N payment documents; not one of each.
    candidates = ["ADOC.RECON.BANK", "ADOC.PAY.IN", "ADOC.PAY.OUT"];
  }
  return candidates.filter((c) => db().prepare("SELECT 1 FROM xdoc_types WHERE type_code = ?").get(c));
}


// --- period locks (registry §10.6 item 3) -----------------------------------
/**
 * Lock a period at the moment the ledger extract is taken. Filing a return
 * against an open period would make "the return equals the books" unfalsifiable.
 */
function lockPeriod(periodKey, { lockedBy, extractHash } = {}) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(periodKey || ""))) throw new Error(`period_key must be YYYY-MM, got ${periodKey}`);
  if (!lockedBy) throw new Error("lockPeriod requires lockedBy");
  if (!extractHash) throw new Error("lockPeriod requires extractHash of the ledger extract");
  db()
    .prepare("INSERT OR REPLACE INTO period_locks (period_key, locked_at, locked_by, extract_hash) VALUES (?, datetime('now'), ?, ?)")
    .run(periodKey, lockedBy, extractHash);
  return getPeriodLock(periodKey);
}

function getPeriodLock(periodKey) {
  try {
    return db().prepare("SELECT * FROM period_locks WHERE period_key = ?").get(periodKey) || null;
  } catch (_) {
    return null; // table absent on a bare DB
  }
}

function unlockPeriod(periodKey) {
  db().prepare("DELETE FROM period_locks WHERE period_key = ?").run(periodKey);
}

/** Filing gate: the period must be locked and its extract hash must match. */
function checkFilingGate(typeCode, payload) {
  const failures = [];
  const type = get(typeCode);
  if (!type || type.family !== "tax") return { ok: true, failures };
  const periodKey = payload.period_key;
  const lock = periodKey ? getPeriodLock(periodKey) : null;
  if (!lock) {
    failures.push({ code: "PERIOD_NOT_LOCKED", message: `period ${periodKey || "(missing)"} is not locked — lock it before filing` });
  } else if (payload.ledger_extract_hash && payload.ledger_extract_hash !== lock.extract_hash) {
    failures.push({ code: "EXTRACT_HASH_MISMATCH", message: "ledger_extract_hash does not match the locked period's extract" });
  }
  return { ok: failures.length === 0, failures };
}


/**
 * SHA-256 of the canonical payload, excluding the hash and approval fields
 * themselves. The house secretary sets this at emission; a later mismatch means
 * the stored document no longer matches what was issued.
 */
/**
 * Canonical JSON: object keys sorted at EVERY level, arrays kept in order.
 *
 * Debug_1 N1: this used `JSON.stringify(rest, Object.keys(rest).sort())` — a replacer
 * ARRAY, which filters keys at all levels to the top-level key names. Every nested object
 * serialised as `{}`, so two invoices with entirely different line items produced the same
 * hash. A hash that ignores what it hashes is worse than no hash: it looks like evidence.
 */
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function computeDocumentHash(payload) {
  const { document_hash, approved_by, ...rest } = payload || {};
  void document_hash;
  void approved_by;
  return crypto.createHash("sha256").update(canonicalJson(rest)).digest("hex");
}

module.exports = {
  seed,
  list,
  get,
  validate,
  classify,
  workflow,
  lockPeriod,
  unlockPeriod,
  getPeriodLock,
  checkFilingGate,
  computeDocumentHash,
  canonicalJson,
  FAMILY_ENVELOPE,
  NON_SUPPLY_DOCUMENTS,
  SOURCE_BINDINGS,
  FAMILIES,
  _multiply: multiply,
  _conditionHolds: conditionHolds,
};
