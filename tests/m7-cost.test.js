// ============================================================================
// M7 — cost of conversion.
//
// The system could prove what it PAID for an item; it could not prove what it
// COST to make one. These tests pin the four layers, the report contract, the
// absorption, and the benchmark — with the arithmetic in integer minor units.
//
// Every bug found while writing them was a scale or basis error, not a logic
// error: minutes scaled by 100 divided by 60, a per-unit standard compared with a
// whole-shift actual, a unit cost divided by a scaled quantity. That is why the
// assertions are on exact strings.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");
const wc = documents.workcost;
const production = documents.production;
const xdocs = documents.xdocs;

const pat = helpers.freshDb();
pat.pragma("foreign_keys = ON");
documents.setup({ pat, migrate: true, watch: false });

pat.exec(`CREATE TABLE IF NOT EXISTS objects (object_id TEXT PRIMARY KEY, name TEXT, object_type TEXT, sku TEXT, promotion_status TEXT)`);
pat.prepare("INSERT INTO objects (object_id, name, object_type, sku, promotion_status) VALUES (?,?,?,?,?)").run("itm-scooter", "PAT Scooter S1", "product", "SC-S1-100", "hil_approved");

// three stations, two people each — the user's example
for (const [code, headcount] of [["LASER-01", 2], ["ASSY-02", 2], ["TEST-03", 2]]) {
  wc.addWorkCenter({ code, name: code, headcount });
}
wc.setRate({ workCenterCode: "LASER-01", validFrom: "2026-01-01", laborRate: "25.00", machineRate: "40.00", overheadRate: "18.00", rateSource: "payroll" });
wc.setRate({ workCenterCode: "ASSY-02", validFrom: "2026-01-01", laborRate: "22.00", machineRate: "0.00", overheadRate: "18.00", rateSource: "payroll" });
wc.setRate({ workCenterCode: "TEST-03", validFrom: "2026-01-01", laborRate: "22.00", machineRate: "12.00", overheadRate: "18.00", rateSource: "payroll" });

wc.setRouting({ itemId: "itm-scooter", sequence: 10, workCenterCode: "LASER-01", setupMinutes: "30", machineMinutesPerUnit: "4.0", laborMinutesPerUnit: "2.0", lotSizeDefault: 100, validFrom: "2026-01-01" });
wc.setRouting({ itemId: "itm-scooter", sequence: 20, workCenterCode: "ASSY-02", setupMinutes: "15", machineMinutesPerUnit: "0", laborMinutesPerUnit: "25.0", lotSizeDefault: 100, validFrom: "2026-01-01" });
wc.setRouting({ itemId: "itm-scooter", sequence: 30, workCenterCode: "TEST-03", setupMinutes: "5", machineMinutesPerUnit: "1.5", laborMinutesPerUnit: "3.0", lotSizeDefault: 100, validFrom: "2026-01-01" });

// --- the four layers --------------------------------------------------------
test("the finished price is material + machine + labour + overhead", () => {
  const r = wc.rollUp({ itemId: "itm-scooter", lotSize: 100, materialCost: "600.00", asOf: "2026-11-30" });

  assert.equal(r.material_cost, "600.00");
  assert.equal(r.machine_cost, "3.18", "BOW: 4.3+0.15+1.55 machine minutes");
  assert.equal(r.labor_cost, "22.60", "BOA: 2 people at the stations");
  assert.equal(r.overhead_cost, "10.81");
  assert.equal(r.conversion_cost, "36.59");
  assert.equal(r.unit_cost, "636.59");

  // the layers add up exactly
  const sum = ["material_cost", "machine_cost", "labor_cost", "overhead_cost"].reduce((s, k) => s + Number(r[k]), 0);
  assert.equal(sum.toFixed(2), r.unit_cost);
});

test("a station's cost is minutes × rate × headcount — checked by hand", () => {
  // ASSY-02: 25.15 min at 22.00/h for 2 people
  const expected = (25.15 / 60) * 22 * 2; // 18.44
  const r = wc.rollUp({ itemId: "itm-scooter", lotSize: 100, materialCost: "0" });
  const assy = r.layers.find((l) => l.work_center === "ASSY-02");
  assert.equal(assy.labor_cost, expected.toFixed(2));
  assert.equal(assy.headcount, 2);
});

test("setup minutes are amortised over the lot, so lot size changes the price", () => {
  const small = wc.rollUp({ itemId: "itm-scooter", lotSize: 10, materialCost: "0" });
  const large = wc.rollUp({ itemId: "itm-scooter", lotSize: 100, materialCost: "0" });
  assert.ok(Number(small.unit_cost) > Number(large.unit_cost), "a short run carries more setup per unit");
  // 30 min setup on 10 units is 10× more per unit than on 100
  const s10 = Number(small.layers[0].setup_minutes_per_unit);
  const s100 = Number(large.layers[0].setup_minutes_per_unit);
  assert.equal((s10 / s100).toFixed(0), "10");
});

// --- guards -----------------------------------------------------------------
test("a made item without a routing has no conversion cost", () => {
  assert.throws(() => wc.rollUp({ itemId: "no-such-item" }), (e) => e.code === "NO_ROUTING");
});

test("a cost cannot be computed from an absent rate", () => {
  wc.addWorkCenter({ code: "NEW-99", name: "new station" });
  wc.setRouting({ itemId: "itm-no-rate", sequence: 10, workCenterCode: "NEW-99", laborMinutesPerUnit: "1" });
  assert.throws(() => wc.rollUp({ itemId: "itm-no-rate" }), (e) => e.code === "NO_RATE");
});

test("rates are effective-dated: a later rate does not rewrite an earlier cost", () => {
  const before = wc.rollUp({ itemId: "itm-scooter", lotSize: 100, materialCost: "0", asOf: "2026-06-01" });
  wc.setRate({ workCenterCode: "LASER-01", validFrom: "2026-12-01", laborRate: "99.00", machineRate: "40.00", overheadRate: "18.00" });
  const after = wc.rollUp({ itemId: "itm-scooter", lotSize: 100, materialCost: "0", asOf: "2026-12-02" });
  const stillBefore = wc.rollUp({ itemId: "itm-scooter", lotSize: 100, materialCost: "0", asOf: "2026-06-01" });

  assert.equal(stillBefore.labor_cost, before.labor_cost, "the old date still resolves the old rate");
  assert.notEqual(after.labor_cost, before.labor_cost, "a new rate changes the new cost");
});

test("a saved roll-up keeps the rates that produced it", () => {
  const r = wc.rollUp({ itemId: "itm-scooter", lotSize: 100, materialCost: "600.00", asOf: "2026-11-30" });
  const saved = wc.saveRollUp(r, { computedBy: "test" });
  const snapshot = JSON.parse(saved.rates_snapshot);
  assert.equal(snapshot.length, 3, "one rate row per operation");
  assert.ok(snapshot.every((s) => s.rate.valid_from <= "2026-11-30"));
  assert.equal(saved.unit_cost, r.unit_cost);
});

// --- the production report --------------------------------------------------
const REPORT = `Workstation: LASER-01
Date: 2026-11-30
Work order: WO-2026-0142
Item: SC-S1-100
Produced: 100
Scrapped: 2
Machine minutes: 1180
Labour minutes: 2400
Operator: Lee Park
Notes: laser head replaced mid-shift`;

test("the report parses deterministically, tolerating real-world spellings", () => {
  const p = production.parseProductionReport(REPORT);
  assert.deepEqual(p.missing, []);
  assert.equal(p.fields.work_center_code, "LASER-01");
  assert.equal(p.fields.report_date, "2026-11-30");
  assert.equal(p.fields.labor_minutes, "2400", "Labour/Labor both accepted");
  assert.equal(p.fields.operator, "Lee Park");
  assert.ok(p.unknown.length >= 1, "free text is kept, not rejected");

  // European date input is normalised rather than rejected
  const eu = production.parseProductionReport("Workstation: LASER-01\nDate: 30/11/2026\nProduced: 1\nMachine minutes: 1\nLabour minutes: 1");
  assert.equal(eu.fields.report_date, "2026-11-30");
});

test("an incomplete report is refused with the missing fields named", () => {
  const r = production.parseProductionReport("Workstation: LASER-01\nProduced: 100");
  assert.deepEqual(r.missing.sort(), ["labor_minutes", "machine_minutes", "report_date"]);
  assert.throws(() => production.ingestProductionReport({ text: "Workstation: LASER-01\nProduced: 100" }), (e) => e.code === "REPORT_INCOMPLETE");
});

test("a report from an unknown station is refused", () => {
  assert.throws(
    () => production.ingestProductionReport({ text: REPORT.replace("LASER-01", "GHOST-99") }),
    (e) => e.code === "UNKNOWN_STATION"
  );
});

test("a report becomes a measured booking attached to the work order it names", () => {
  const r = production.ingestProductionReport({ text: REPORT, createdBy: "mail" });
  assert.equal(r.work_order.work_order_id, "WO-2026-0142", "the report's reference is the identity");
  assert.equal(r.item.object_id, "itm-scooter", "the SKU resolved against the object master");
  assert.equal(r.booking.machine_minutes, "1180");
  assert.equal(r.booking.source, "report");

  // A second report for the same station and day REPLACES the booking, not doubles it.
  production.ingestProductionReport({ text: REPORT.replace("Produced: 100", "Produced: 98") });
  const bookings = wc.bookingsFor("WO-2026-0142");
  assert.equal(bookings.filter((b) => b.work_center_code === "LASER-01").length, 1);
  assert.equal(bookings[0].units_produced, "98");
});

// --- actual cost and absorption --------------------------------------------
test("actual conversion cost comes from measured minutes and the rate in force", () => {
  production.ingestProductionReport({ text: REPORT });
  const c = wc.actualCost("WO-2026-0142");
  assert.equal(c.machine_cost, "786.67", "1180 min at 40.00/h");
  assert.equal(c.labor_cost, "2000.00", "2400 min at 25.00/h × 2 people");
  assert.equal(c.overhead_cost, "1074.00", "3580 min at 18.00/h");
  assert.equal(c.total_conversion_cost, "3860.67");
  assert.equal(c.units_produced, "100");
  assert.equal(c.unit_conversion_cost, "38.61");
});

test("absorption into WIP balances, and the labour leaves period expense", () => {
  const c = wc.actualCost("WO-2026-0142");
  const verdict = xdocs.validate("ADOC.WIP.ABSORB", {
    doc_date: "2026-11-30", currency: "USD", posting_period: "2026-11",
    tax_point_date: undefined, doc_number: "ABS-2026-11-001",
    work_order_id: "WO-2026-0142", item_id: "itm-scooter",
    units_produced: c.units_produced,
    labor_cost: c.labor_cost, machine_cost: c.machine_cost, overhead_cost: c.overhead_cost,
    total_absorbed: c.total_conversion_cost,
  });
  assert.equal(verdict.ok, true, JSON.stringify(verdict.failures));

  const legs = verdict.legs.map((l) => `${l.side} ${l.account_code} ${l.amount}`).sort();
  assert.deepEqual(legs, [
    "credit 6000 1074.00", "credit 6100 786.67", "credit 6200 2000.00",
    "debit 1210 1074.00", "debit 1210 2000.00", "debit 1210 786.67",
  ].sort(), "WIP is debited, the three expense accounts are credited");
});

test("an unbalanced absorption is refused", () => {
  const v = xdocs.validate("ADOC.WIP.ABSORB", {
    doc_date: "2026-11-30", currency: "USD", posting_period: "2026-11",
    doc_number: "ABS-2", work_order_id: "WO-2026-0142", item_id: "itm-scooter",
    units_produced: "100", labor_cost: "2000.00", machine_cost: "786.67", overhead_cost: "1074.00",
    total_absorbed: "3000.00",
  });
  assert.equal(v.ok, false);
  // The legs balance (they are built from the parts), so the catch is the declared
  // total disagreeing with them — which is the number that would hit inventory.
  assert.ok(v.failures.some((f) => f.code === "ABSORPTION_DOES_NOT_TOTAL"), JSON.stringify(v.failures));
});

// --- the benchmark ----------------------------------------------------------
test("the benchmark compares standard and measured minutes on the same basis", () => {
  production.ingestProductionReport({ text: REPORT });
  const bm = wc.benchmark("WO-2026-0142");

  assert.equal(bm.rows.length, 1);
  const row = bm.rows[0];
  // standard for the 100 units booked: 30 setup + 4.0 × 100 = 430 machine minutes
  assert.equal(row.machine_minutes.standard, 430);
  assert.equal(row.machine_minutes.actual, 1180);
  assert.equal(row.labor_minutes.standard, 230); // 30 + 2.0 × 100
  assert.equal(row.labor_minutes.actual, 2400);

  // 750 machine minutes at 40/h + 2170 labour minutes at 25/h × 2 = 2308.33
  assert.equal(row.efficiency_variance, "2308.34");
  assert.equal(bm.worst_station, "LASER-01");
  assert.ok(Number(bm.total_efficiency_variance) > 0, "adverse: the station took longer than standard");
});

test("a variance document posts adverse to 5150 and favourable the other way", () => {
  const adverse = xdocs.validate("ADOC.COST.VARIANCE", {
    doc_date: "2026-11-30", currency: "USD", posting_period: "2026-11", doc_number: "VAR-1",
    work_order_id: "WO-2026-0142", item_id: "itm-scooter",
    standard_cost: "36.59", actual_cost: "38.61", variance_amount: "2.02",
    direction: "adverse", worst_station: "LASER-01",
  });
  assert.equal(adverse.ok, true, JSON.stringify(adverse.failures));
  assert.deepEqual(adverse.legs.map((l) => `${l.side} ${l.account_code}`).sort(), ["credit 1210", "debit 5150"]);

  const favourable = xdocs.validate("ADOC.COST.VARIANCE", {
    doc_date: "2026-11-30", currency: "USD", posting_period: "2026-11", doc_number: "VAR-2",
    work_order_id: "WO-2026-0142", item_id: "itm-scooter",
    standard_cost: "40.00", actual_cost: "38.61", variance_amount: "1.39", direction: "favourable",
  });
  assert.equal(favourable.ok, true, JSON.stringify(favourable.failures));
  assert.deepEqual(favourable.legs.map((l) => `${l.side} ${l.account_code}`).sort(), ["credit 5150", "debit 1210"]);
});

// --- the tools --------------------------------------------------------------
test("the M7 tools answer through the kernel", async () => {
  const tools = documents.tools;

  const cost = await tools.run("get_cost_breakdown", { item_id: "itm-scooter", lot_size: 100, material_cost: "600.00", as_of: "2026-11-30" });
  assert.equal(cost.success, true, JSON.stringify(cost));
  assert.equal(cost.unit_cost, "636.59");
  assert.equal(cost.layers.length, 3);

  const report = await tools.run("record_production_report", { text: REPORT.replace("2400", "2500") });
  assert.equal(report.success, true, JSON.stringify(report));
  assert.equal(report.work_order_id, "WO-2026-0142");

  const bm = await tools.run("get_workstation_benchmark", { work_order_id: "WO-2026-0142" });
  assert.equal(bm.success, true);
  assert.ok(bm.actual_cost.total_conversion_cost);
  assert.match(bm.note, /lost money/);

  const bad = await tools.run("record_production_report", { text: "nonsense" });
  assert.equal(bad.success, false);
  assert.equal(bad.code, "REPORT_INCOMPLETE");
});
