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
const FAMILY_ENVELOPE = {
  accounting: ["posting_period", "doc_number", "tax_point_date"],
  warehouse: ["posting_period", "doc_number"],
  operations: ["doc_number"],
  tax: ["posting_period", "doc_number"],
};
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const FAMILIES = ["accounting", "warehouse", "operations", "tax"];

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
      return Array.isArray(value) && value.length ? null : `${def.field} must be a non-empty array`;
    case "object":
      return typeof value === "object" ? null : `${def.field} must be an object`;
    default:
      return String(value).length ? null : `${def.field} must be a non-empty string`;
  }
}

/** Tolerant decimal → scaled integer for rule arithmetic inside validate(). */
function scaled(value) {
  if (value === undefined || value === null || value === "") return null;
  return toScaled(value, 2);
}
const scoped = (data) => scaled(data.output_tax_declared) != null && scaled(data.input_tax_deductible) != null;

/** Evaluate a leg condition against the payload ("field=value", "field>0", "field"). */
function conditionHolds(condition, payload) {
  if (!condition) return true;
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
  for (const field of FAMILY_ENVELOPE[type.family] || []) {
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
  // and the date it was taken.
  const functional = getConfig().functionalCurrency;
  if (data.currency && String(data.currency).toUpperCase() !== functional) {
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

  // The tax point decides the VAT period, so it must fall inside the posting period.
  if (data.tax_point_date && data.posting_period && String(data.tax_point_date).slice(0, 7) !== String(data.posting_period)) {
    failures.push({
      code: "TAX_POINT_OUTSIDE_PERIOD",
      field: "tax_point_date",
      message: `tax point ${data.tax_point_date} falls outside posting period ${data.posting_period} (Art 226(7))`,
    });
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
function computeDocumentHash(payload) {
  const { document_hash, approved_by, ...rest } = payload || {};
  void document_hash;
  void approved_by;
  return crypto.createHash("sha256").update(JSON.stringify(rest, Object.keys(rest).sort())).digest("hex");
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
  FAMILY_ENVELOPE,
  SOURCE_BINDINGS,
  FAMILIES,
  _multiply: multiply,
  _conditionHolds: conditionHolds,
};
