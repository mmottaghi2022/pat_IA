// ============================================================================
// M7 — the production report.
//
// This is the field input the whole cost model rests on: a workstation emails its
// daily production, and Pat turns it into a measured booking. When mail intake
// lands, the email BODY (or an attached .txt/.pdf) is exactly this text.
//
// Deliberate constraints:
//   · parsing is deterministic — key: value lines, no model, no guessing;
//   · an unparseable field is a WARNING and stays empty, never a default;
//   · the report is evidence: the document id is carried onto the booking, so a
//     cost can always be traced back to the page the minutes came from.
//
// Contract (aliases tolerated, case-insensitive):
//
//   Workstation: LASER-01          work center / station
//   Date: 2026-11-30               report date (the production day)
//   Work order: WO-2026-0142       optional — created if absent
//   Item: SC-S1-100                SKU (resolved against objects.sku) or item id
//   Produced: 100                  units produced
//   Scrapped: 2                    units scrapped
//   Machine minutes: 1180          BOW input
//   Labour minutes: 2400           BOA input  (Labour/Labor both accepted)
//   Operator: Lee Park
// ============================================================================

const { db } = require("./config");
const workcost = require("./workcost");

const FIELD_ALIASES = {
  work_center_code: [/^work\s*station$/i, /^work\s*center$/i, /^station$/i, /^cell$/i],
  report_date: [/^date$/i, /^report\s*date$/i, /^production\s*date$/i, /^day$/i],
  work_order_ref: [/^work\s*order$/i, /^wo$/i, /^order$/i, /^job$/i],
  item_ref: [/^item$/i, /^sku$/i, /^product$/i, /^part$/i],
  units_produced: [/^produced$/i, /^quantity\s*produced$/i, /^qty\s*produced$/i, /^good$/i, /^output$/i],
  units_scrapped: [/^scrapped$/i, /^scrap$/i, /^rejected$/i, /^qty\s*scrapped$/i],
  machine_minutes: [/^machine\s*minutes?$/i, /^machine\s*mins?$/i, /^machine\s*time$/i],
  labor_minutes: [/^labou?r\s*minutes?$/i, /^labou?r\s*mins?$/i, /^labou?r\s*time$/i, /^man\s*minutes?$/i],
  operator: [/^operator$/i, /^operated\s*by$/i, /^worker$/i, /^employee$/i],
};

const REQUIRED = ["work_center_code", "report_date", "units_produced", "machine_minutes", "labor_minutes"];

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Deterministic parser. Returns the fields it found and the ones it could not. */
function parseProductionReport(text) {
  const fields = {};
  const warnings = [];
  const unknown = [];

  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = /^([A-Za-z][A-Za-z .]{1,24})\s*[:=]\s*(.+)$/.exec(line);
    if (!m) {
      // Free text (a note, a signature line) is kept, not rejected.
      if (line.length > 3) unknown.push(line.slice(0, 120));
      continue;
    }
    const label = m[1].trim();
    const value = m[2].trim();
    const key = Object.keys(FIELD_ALIASES).find((k) => FIELD_ALIASES[k].some((re) => re.test(label)));
    if (!key) {
      unknown.push(line.slice(0, 120));
      continue;
    }
    fields[key] = value;
  }

  const missing = REQUIRED.filter((k) => fields[k] === undefined || fields[k] === "");
  for (const k of missing) warnings.push(`missing field: ${k}`);

  if (fields.report_date && !DATE_RE.test(fields.report_date)) {
    // "30/11/2026" is a real thing people type; normalise it rather than fail.
    const m = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec(fields.report_date);
    if (m) fields.report_date = `${m[3]}-${String(m[2]).padStart(2, "0")}-${String(m[1]).padStart(2, "0")}`;
    else warnings.push(`unparseable date: ${fields.report_date} (expected YYYY-MM-DD)`);
  }

  for (const k of ["units_produced", "units_scrapped", "machine_minutes", "labor_minutes"]) {
    if (fields[k] === undefined) continue;
    const n = String(fields[k]).replace(/[^\d.,-]/g, "").replace(/,/g, ".");
    if (!/^\d+(\.\d{1,2})?$/.test(n)) warnings.push(`unparseable number in ${k}: ${fields[k]}`);
    else fields[k] = n;
  }

  return { fields, missing, warnings, unknown };
}

/** Resolve the report's item reference (SKU preferred) to an object id. */
function resolveItem(ref) {
  const pat = db();
  const bySku = pat.prepare("SELECT object_id, name FROM objects WHERE lower(sku) = lower(?)").get(String(ref));
  if (bySku) return { object_id: bySku.object_id, name: bySku.name, via: "sku" };
  const byId = pat.prepare("SELECT object_id, name FROM objects WHERE object_id = ?").get(String(ref));
  if (byId) return { object_id: byId.object_id, name: byId.name, via: "object_id" };
  return null;
}

const nextWorkOrderCode = () => {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const n = db().prepare("SELECT count(*) c FROM work_orders").get().c + 1;
  return `WO-${day}-${String(n).padStart(3, "0")}`;
};

/**
 * Parse a report and record it as a measured booking.
 *
 * @returns {{parsed, work_order, booking, warnings, item}}
 */
function ingestProductionReport({ text, documentId = null, itemId = null, lotSize = null, createdBy = null }) {
  const parsed = parseProductionReport(text);
  const f = parsed.fields;

  if (parsed.missing.length) {
    const err = new Error(`production report is incomplete: ${parsed.missing.join(", ")}`);
    err.code = "REPORT_INCOMPLETE";
    err.status = 400;
    err.fields = parsed.missing;
    throw err;
  }
  if (parsed.warnings.some((w) => /unparseable/.test(w))) {
    const err = new Error(`production report has unparseable values: ${parsed.warnings.join("; ")}`);
    err.code = "REPORT_UNPARSEABLE";
    err.status = 400;
    throw err;
  }

  // Work centre must exist — a booking against an unknown station cannot be costed.
  const center = db().prepare("SELECT * FROM work_centers WHERE code = ?").get(f.work_center_code);
  if (!center) {
    const err = new Error(`unknown work station "${f.work_center_code}" — known: ${workcost.workCenters().map((w) => w.code).join(", ")}`);
    err.code = "UNKNOWN_STATION";
    err.status = 400;
    throw err;
  }

  // Item: explicit argument wins, then the report's SKU, then the open work order.
  let item = itemId ? { object_id: itemId, via: "argument" } : null;
  if (!item && f.item_ref) item = resolveItem(f.item_ref);
  if (!item) {
    const err = new Error(`cannot resolve item "${f.item_ref || "(none)"}" against the object master`);
    err.code = "ITEM_UNRESOLVED";
    err.status = 400;
    throw err;
  }

  const quantity = Number(f.units_produced) || 0;
  let wo = f.work_order_ref
    ? db().prepare("SELECT * FROM work_orders WHERE work_order_id = ?").get(f.work_order_ref)
    : null;
  if (!wo) {
    wo = workcost.openWorkOrder({
      workOrderId: f.work_order_ref || null,
      itemId: item.object_id,
      quantityPlanned: String(quantity),
      lotSize: lotSize || quantity || 1,
      sourceDocumentId: documentId,
      createdBy: createdBy || f.operator || "report",
    });
  }

  const booking = workcost.bookOperation({
    workOrderId: wo.work_order_id,
    workCenterCode: f.work_center_code,
    bookingDate: f.report_date,
    unitsProduced: f.units_produced,
    unitsScrapped: f.units_scrapped || "0",
    machineMinutes: f.machine_minutes,
    laborMinutes: f.labor_minutes,
    operator: f.operator || null,
    source: "report",
    evidenceDocumentId: documentId,
  });

  return { parsed, work_order: wo, booking, item, warnings: parsed.warnings };
}

module.exports = { parseProductionReport, ingestProductionReport, resolveItem, FIELD_ALIASES, REQUIRED };
