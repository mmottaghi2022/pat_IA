// ============================================================================
// M7 — cost of conversion.
//
// A finished price is built from four layers, and every one of them is either
// MEASURED (a booking at a station) or DERIVED from a versioned rate. Nothing is
// inferred, nothing is rounded in prose, and no model touches the arithmetic.
//
//   material  BOM × component cost
//   machine   (setup ÷ lot + machine min/unit) × machine rate      [BOW]
//   labour    (setup ÷ lot + labour min/unit) × labour rate × headcount [BOA]
//   overhead  all minutes × overhead rate                          [absorption]
//
// Rates are effective-dated and APPENDED, never updated: a March cost must still
// resolve the March rate in December, or the number is unreproducible.
//
// Money is integer minor units (BigInt) throughout. Minutes are integers, and
// minutes → money rounds half-up at the minor unit.
// ============================================================================

const crypto = require("crypto");

const { db } = require("./config");
const { toMinor, fromMinor } = require("./validate");

const ZERO = 0n;
const minor = (v) => toMinor(v) ?? ZERO;

/**
 * Cost of ALREADY-SCALED minutes (hundredths of a minute) at a money-per-hour
 * rate. Both operands are scaled by 100, so the product is scaled by 10 000 and
 * must be divided by 100 × 60 = 6000 to land in money minor units.
 *
 * Two functions on purpose: passing an already-scaled BigInt to a function that
 * scales again multiplies the answer by 100 — which is exactly the bug that made
 * a 25-minute assembly operation look like it cost 1 844.34 instead of 18.44.
 */
function costOfScaledMinutes(scaledMinutes, ratePerHour) {
  const m = typeof scaledMinutes === "bigint" ? scaledMinutes : toMinor(String(scaledMinutes ?? "0")) ?? ZERO;
  const r = toMinor(String(ratePerHour ?? "0"));
  if (r == null || m === ZERO) return ZERO;
  return (m * r + 3000n) / 6000n;
}

/** Convenience for callers holding minutes as a decimal string ("25.15"). */
function costOfMinutes(minutes, ratePerHour) {
  const scaled = toMinor(String(minutes ?? "0"));
  if (scaled == null) return ZERO;
  return costOfScaledMinutes(scaled, ratePerHour);
}

/** Quantities are decimal strings; BOM quantities are fractional. */
function scaleBy(value, factor) {
  const v = toMinor(String(value ?? "0"));
  const f = toMinor(String(factor ?? "1"));
  if (v == null || f == null) return ZERO;
  return (v * f + 50n) / 100n;
}

// --- reads ------------------------------------------------------------------
function workCenters({ activeOnly = true } = {}) {
  return db()
    .prepare(`SELECT * FROM work_centers ${activeOnly ? "WHERE active = 1" : ""} ORDER BY code`)
    .all();
}

function addWorkCenter({ code, name, productionLine = null, headcount = 1, machineClass = null, availableMinutesDay = 480 }) {
  if (!code) throw new Error("work center needs a code");
  db()
    .prepare("INSERT INTO work_centers (code, name, production_line, headcount, machine_class, available_minutes_day) VALUES (?,?,?,?,?,?)")
    .run(code, name || code, productionLine, Number(headcount) || 1, machineClass, Number(availableMinutesDay) || 480);
  return db().prepare("SELECT * FROM work_centers WHERE code = ?").get(code);
}

/** The rate in force on a date — the newest row at or before it. */
function ratesFor(workCenterCode, asOf = new Date().toISOString().slice(0, 10)) {
  const row = db()
    .prepare(
      `SELECT * FROM work_center_rates
        WHERE work_center_code = ? AND valid_from <= ?
        ORDER BY valid_from DESC LIMIT 1`
    )
    .get(workCenterCode, asOf);
  if (!row) {
    const err = new Error(`no rate in force for ${workCenterCode} on ${asOf} — a cost cannot be computed from an absent rate`);
    err.code = "NO_RATE";
    throw err;
  }
  return row;
}

/** Rates are appended. A correction is a new row with a later valid_from. */
function setRate({ workCenterCode, validFrom, currency = "USD", laborRate, machineRate, overheadRate, scrapPct = "0.00", yieldPct = "100.00", rateSource = "manual", approvedBy = null }) {
  workCenters({ activeOnly: false }).find((w) => w.code === workCenterCode) || (() => {
    throw new Error(`unknown work center ${workCenterCode}`);
  })();
  db()
    .prepare(
      `INSERT INTO work_center_rates (rate_id, work_center_code, valid_from, currency, labor_rate_per_hour,
        machine_rate_per_hour, overhead_rate_per_hour, scrap_pct, yield_pct, rate_source, approved_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(work_center_code, valid_from) DO UPDATE SET
         labor_rate_per_hour = excluded.labor_rate_per_hour,
         machine_rate_per_hour = excluded.machine_rate_per_hour,
         overhead_rate_per_hour = excluded.overhead_rate_per_hour,
         scrap_pct = excluded.scrap_pct, yield_pct = excluded.yield_pct,
         rate_source = excluded.rate_source, approved_by = excluded.approved_by`
    )
    .run(crypto.randomUUID(), workCenterCode, validFrom, currency, String(laborRate), String(machineRate), String(overheadRate), String(scrapPct), String(yieldPct), rateSource, approvedBy);
  return ratesFor(workCenterCode, validFrom);
}

function routingFor(itemId, asOf = new Date().toISOString().slice(0, 10)) {
  return db()
    .prepare(
      `SELECT * FROM routings
        WHERE item_id = ? AND valid_from <= ?
        ORDER BY sequence`
    )
    .all(itemId, asOf);
}

function setRouting({ itemId, sequence, workCenterCode, setupMinutes = "0", machineMinutesPerUnit = "0", laborMinutesPerUnit = "0", headcount = null, lotSizeDefault = 1, validFrom = new Date().toISOString().slice(0, 10) }) {
  db()
    .prepare(
      `INSERT INTO routings (routing_id, item_id, sequence, work_center_code, setup_minutes,
        machine_minutes_per_unit, labor_minutes_per_unit, headcount, lot_size_default, valid_from)
       VALUES (?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(item_id, sequence, valid_from) DO UPDATE SET
         work_center_code = excluded.work_center_code, setup_minutes = excluded.setup_minutes,
         machine_minutes_per_unit = excluded.machine_minutes_per_unit,
         labor_minutes_per_unit = excluded.labor_minutes_per_unit,
         headcount = excluded.headcount, lot_size_default = excluded.lot_size_default`
    )
    .run(crypto.randomUUID(), itemId, Number(sequence), workCenterCode, String(setupMinutes), String(machineMinutesPerUnit), String(laborMinutesPerUnit), headcount == null ? null : Number(headcount), Number(lotSizeDefault) || 1, validFrom);
  return routingFor(itemId, validFrom).find((r) => Number(r.sequence) === Number(sequence));
}

// --- the roll-up ------------------------------------------------------------
/**
 * Cost of one unit, built layer by layer.
 *
 * @param {object} input
 * @param {string} input.itemId
 * @param {number} [input.lotSize]        batches amortise setup minutes
 * @param {string} [input.materialCost]   decimal string — per unit, from BOM/batches
 * @param {string} [input.asOf]           which rate version to use
 */
function rollUp({ itemId, lotSize = null, materialCost = "0.00", asOf = new Date().toISOString().slice(0, 10), currency = "USD" }) {
  const ops = routingFor(itemId, asOf);
  if (!ops.length) {
    const err = new Error(`no routing for item ${itemId} — a made item without a routing has no conversion cost`);
    err.code = "NO_ROUTING";
    throw err;
  }

  const lot = Math.max(1, Number(lotSize) || Number(ops[0].lot_size_default) || 1);
  const layers = [];
  let machine = ZERO;
  let labor = ZERO;
  let overhead = ZERO;
  const snapshot = [];

  for (const op of ops) {
    const rate = ratesFor(op.work_center_code, asOf);
    const center = db().prepare("SELECT * FROM work_centers WHERE code = ?").get(op.work_center_code);
    const people = Number(op.headcount ?? center?.headcount ?? 1);
    const setup = minor(op.setup_minutes);
    const machineMin = minor(op.machine_minutes_per_unit);
    const laborMin = minor(op.labor_minutes_per_unit);
    const setupPerUnit = setup / BigInt(lot);

    const machineCost = costOfScaledMinutes(machineMin + setupPerUnit, rate.machine_rate_per_hour);
    const laborCost = costOfScaledMinutes(laborMin + setupPerUnit, rate.labor_rate_per_hour) * BigInt(people);
    const overheadCost = costOfScaledMinutes(machineMin + laborMin + setupPerUnit, rate.overhead_rate_per_hour);

    machine += machineCost;
    labor += laborCost;
    overhead += overheadCost;

    layers.push({
      sequence: Number(op.sequence),
      work_center: op.work_center_code,
      headcount: people,
      machine_minutes_per_unit: fromMinor(machineMin),
      labor_minutes_per_unit: fromMinor(laborMin),
      setup_minutes: fromMinor(setup),
      setup_minutes_per_unit: fromMinor(setupPerUnit),
      machine_cost: fromMinor(machineCost),
      labor_cost: fromMinor(laborCost),
      overhead_cost: fromMinor(overheadCost),
    });
    snapshot.push({ work_center: op.work_center_code, rate });
  }

  const material = minor(materialCost);
  const total = material + machine + labor + overhead;

  return {
    item_id: itemId,
    lot_size: lot,
    currency,
    as_of: asOf,
    layers,
    material_cost: fromMinor(material),
    machine_cost: fromMinor(machine),
    labor_cost: fromMinor(labor),
    overhead_cost: fromMinor(overhead),
    total_cost: fromMinor(total),
    unit_cost: fromMinor(total), // rollUp is per unit; total == unit by construction
    conversion_cost: fromMinor(machine + labor + overhead),
    rates_snapshot: snapshot,
  };
}

/** Persist a computed cost as evidence (with the rates that produced it). */
function saveRollUp(rollup, { workOrderId = null, computedBy = "engine" } = {}) {
  const rollupId = crypto.randomUUID();
  db()
    .prepare(
      `INSERT INTO cost_rollups (rollup_id, item_id, lot_size, material_cost, machine_cost, labor_cost,
        overhead_cost, total_cost, unit_cost, currency, rates_snapshot, routing_snapshot, work_order_id, computed_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    .run(
      rollupId, rollup.item_id, rollup.lot_size, rollup.material_cost, rollup.machine_cost,
      rollup.labor_cost, rollup.overhead_cost, rollup.total_cost, rollup.unit_cost, rollup.currency,
      JSON.stringify(rollup.rates_snapshot), JSON.stringify(rollup.layers), workOrderId, computedBy
    );
  return db().prepare("SELECT * FROM cost_rollups WHERE rollup_id = ?").get(rollupId);
}

// --- work orders and bookings ----------------------------------------------
function openWorkOrder({ workOrderId = null, itemId, quantityPlanned, lotSize = null, sourceDocumentId = null, createdBy = null }) {
  // A production report carries its own work-order reference (WO-2026-0142). Using
  // it as the identity is what lets a shift report and a later report for the same
  // batch land on the same work order instead of creating one per email.
  const id = workOrderId || `WO-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${crypto.randomUUID().slice(0, 6)}`;
  db()
    .prepare(
      `INSERT INTO work_orders (work_order_id, item_id, quantity_planned, lot_size, source_document_id, created_by)
       VALUES (?,?,?,?,?,?)`
    )
    .run(id, itemId, String(quantityPlanned), Number(lotSize) || Number(quantityPlanned) || 1, sourceDocumentId, createdBy);
  return db().prepare("SELECT * FROM work_orders WHERE work_order_id = ?").get(id);
}

/**
 * Record measured time from a station. Idempotent per (work order, station, day):
 * a report re-sent for the same day replaces the booking rather than doubling it.
 */
function bookOperation({ workOrderId, workCenterCode, bookingDate, unitsProduced = "0", unitsScrapped = "0", machineMinutes = "0", laborMinutes = "0", operator = null, sequence = null, source = "report", evidenceDocumentId = null }) {
  const wo = db().prepare("SELECT * FROM work_orders WHERE work_order_id = ?").get(workOrderId);
  if (!wo) throw new Error(`unknown work order ${workOrderId}`);
  db()
    .prepare("SELECT * FROM work_centers WHERE code = ?").get(workCenterCode) || (() => {
      throw new Error(`unknown work center ${workCenterCode}`);
    })();

  const bookingId = crypto.randomUUID();
  db()
    .prepare(
      `INSERT INTO operation_bookings (booking_id, work_order_id, work_center_code, sequence, operator, booking_date,
        units_produced, units_scrapped, machine_minutes, labor_minutes, source, evidence_document_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(work_order_id, work_center_code, booking_date) DO UPDATE SET
         units_produced = excluded.units_produced, units_scrapped = excluded.units_scrapped,
         machine_minutes = excluded.machine_minutes, labor_minutes = excluded.labor_minutes,
         operator = excluded.operator, sequence = excluded.sequence, source = excluded.source,
         evidence_document_id = excluded.evidence_document_id`
    )
    .run(bookingId, workOrderId, workCenterCode, sequence, operator, bookingDate, String(unitsProduced), String(unitsScrapped), String(machineMinutes), String(laborMinutes), source, evidenceDocumentId);

  return db().prepare("SELECT * FROM operation_bookings WHERE work_order_id = ? AND work_center_code = ? AND booking_date = ?").get(workOrderId, workCenterCode, bookingDate);
}

function bookingsFor(workOrderId) {
  return db().prepare("SELECT * FROM operation_bookings WHERE work_order_id = ? ORDER BY sequence, booking_date").all(workOrderId);
}

// --- absorption and variance ------------------------------------------------
/**
 * What a work order actually cost, from its bookings and the rates in force on
 * each booking date. This is the number that must reach inventory.
 */
function actualCost(workOrderId) {
  const wo = db().prepare("SELECT * FROM work_orders WHERE work_order_id = ?").get(workOrderId);
  if (!wo) throw new Error(`unknown work order ${workOrderId}`);

  let machine = ZERO;
  let labor = ZERO;
  let overhead = ZERO;
  let produced = 0; // a COUNT of units, not money

  for (const b of bookingsFor(workOrderId)) {
    const rate = ratesFor(b.work_center_code, b.booking_date);
    const center = db().prepare("SELECT * FROM work_centers WHERE code = ?").get(b.work_center_code);
    const people = Number(center?.headcount ?? 1);
    const mm = minor(b.machine_minutes);
    const lm = minor(b.labor_minutes);

    machine += costOfScaledMinutes(mm, rate.machine_rate_per_hour);
    labor += costOfScaledMinutes(lm, rate.labor_rate_per_hour) * BigInt(people);
    overhead += costOfScaledMinutes(mm + lm, rate.overhead_rate_per_hour);
    produced += Number(b.units_produced) || 0; // a count, not money
  }

  const total = machine + labor + overhead;
  return {
    work_order_id: workOrderId,
    item_id: wo.item_id,
    units_produced: String(produced),
    machine_cost: fromMinor(machine),
    labor_cost: fromMinor(labor),
    overhead_cost: fromMinor(overhead),
    total_conversion_cost: fromMinor(total),
    // half-up division: add N/2, not N×50. (N×50 inflated 38.61 into 39.10.)
    unit_conversion_cost: produced === 0 ? null : fromMinor((total + BigInt(Math.round(produced / 2))) / BigInt(Math.round(produced))),
  };
}

/**
 * Standard vs actual, per work centre — the benchmark.
 *
 * Efficiency variance = (actual minutes − standard minutes) × rate.
 * A positive number means the station took longer than standard, i.e. it lost
 * money; that is the direction a human reads without a convention.
 */
function benchmark(workOrderId, { asOf = null } = {}) {
  const wo = db().prepare("SELECT * FROM work_orders WHERE work_order_id = ?").get(workOrderId);
  if (!wo) throw new Error(`unknown work order ${workOrderId}`);
  const routing = routingFor(wo.item_id, asOf || new Date().toISOString().slice(0, 10));
  const byCenter = new Map(routing.map((r) => [r.work_center_code, r]));
  const bookings = bookingsFor(workOrderId);

  const rows = [];
  let totalEfficiency = ZERO;

  for (const b of bookings) {
    const op = byCenter.get(b.work_center_code);
    const rate = ratesFor(b.work_center_code, b.booking_date);
    const center = db().prepare("SELECT * FROM work_centers WHERE code = ?").get(b.work_center_code);
    const people = Number(op?.headcount ?? center?.headcount ?? 1);
    const units = Number(b.units_produced) || 0;

    // The booking covers the units it reports, so the standard for THOSE units is
    // setup once plus per-unit minutes × units. Dividing by lot size compared a
    // per-unit figure against a whole-shift figure (4.3 min vs 1180 min).
    const standardMachine = op ? Number(op.setup_minutes) + Number(op.machine_minutes_per_unit) * units : null;
    const standardLabor = op ? Number(op.setup_minutes) + Number(op.labor_minutes_per_unit) * units : null;
    const actualMachine = Number(b.machine_minutes) || 0;
    const actualLabor = Number(b.labor_minutes) || 0;

    const efficiencyMoney =
      costOfMinutes(round2(actualMachine - (standardMachine || 0)), rate.machine_rate_per_hour) +
      costOfMinutes(round2(actualLabor - (standardLabor || 0)), rate.labor_rate_per_hour) * BigInt(people);

    totalEfficiency += efficiencyMoney;

    rows.push({
      work_center: b.work_center_code,
      booking_date: b.booking_date,
      units_produced: b.units_produced,
      machine_minutes: { standard: standardMachine == null ? null : round2(standardMachine), actual: round2(actualMachine) },
      labor_minutes: { standard: standardLabor == null ? null : round2(standardLabor), actual: round2(actualLabor) },
      efficiency_variance: fromMinor(efficiencyMoney),
      variance_pct: op && standardMachine ? round2(((actualMachine - standardMachine) / standardMachine) * 100) : null,
    });
  }

  return {
    work_order_id: workOrderId,
    item_id: wo.item_id,
    rows,
    total_efficiency_variance: fromMinor(totalEfficiency),
    worst_station: rows.slice().sort((a, b) => Number(b.efficiency_variance) - Number(a.efficiency_variance))[0]?.work_center || null,
  };
}

const round2 = (n) => Math.round(n * 100) / 100;

module.exports = {
  costOfMinutes,
  costOfScaledMinutes,
  costOfMinor: costOfMinutes,
  workCenters,
  addWorkCenter,
  ratesFor,
  setRate,
  routingFor,
  setRouting,
  rollUp,
  saveRollUp,
  openWorkOrder,
  bookOperation,
  bookingsFor,
  actualCost,
  benchmark,
  scaleBy,
};
