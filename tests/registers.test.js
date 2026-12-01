// ============================================================================
// Layer-2 registers: VAT registers and aging schedules.
//
// These close the seam the coverage map exposed — Layer 5 was better covered than
// the registers that feed it, so a return had nothing per-line behind it.
//
// The tests pin two properties per register:
//   · it computes (buckets, categories, per-line tax arithmetic)
//   · it REFUSES to reconcile by adjustment
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const { setupEnv, freshDb } = require("./helpers");
setupEnv();

const documents = require("../documents");
const R = documents.registers;
const xdocs = documents.xdocs;

const pat = freshDb();
documents.configure({ pat });
xdocs.seed(pat);
documents.registry.seed(pat);

const ENV = { doc_date: "2026-04-02", currency: "USD", posting_period: "2026-03", doc_number: "REG-2026-0001" };

// --- VAT registers ----------------------------------------------------------
const VAT_LINES = [
  { reference: "AR-INV-1", tax_point_date: "2026-03-04", party: "Northwind Co", vat_category_code: "S", rate: "20.00", base_amount: "1000.00", tax_amount: "200.00" },
  { reference: "AR-INV-2", tax_point_date: "2026-03-10", party: "Acme EU", vat_category_code: "K", rate: "0.00", base_amount: "500.00", tax_amount: "0.00" },
  { reference: "AR-INV-3", tax_point_date: "2026-03-12", party: "Domestic Ltd", vat_category_code: "S", rate: "20.00", base_amount: "250.00", tax_amount: "50.00" },
];

test("a VAT register totals by rate and by category", () => {
  const r = R.renderVatRegister(VAT_LINES);
  assert.equal(r.totals.base_amount, "1750.00");
  assert.equal(r.totals.tax_amount, "250.00");
  assert.equal(r.totals.gross_amount, "2000.00");
  assert.equal(r.totals.line_count, 3);
  assert.deepEqual(r.categories.map((c) => `${c.code}:${c.tax_amount}`), ["K:0.00", "S:250.00"]);
  assert.equal(r.checks[0].ok, true);
});

test("a line whose tax does not equal base x rate is caught", () => {
  const wrong = VAT_LINES.map((l) => (l.reference === "AR-INV-3" ? { ...l, tax_amount: "40.00" } : l));
  const r = R.renderVatRegister(wrong);
  assert.equal(r.checks[0].ok, false);
  assert.equal(r.checks[0].detail, "1 line(s) where tax != base x rate");
});

test("the register is rounded per line, not on the total", () => {
  // 33.33 * 20% = 6.666 -> 6.67 per line; two lines must total 13.34, not 13.33.
  const r = R.renderVatRegister([
    { reference: "A", tax_point_date: "2026-03-01", vat_category_code: "S", rate: "20.00", base_amount: "33.33", tax_amount: "6.67" },
    { reference: "B", tax_point_date: "2026-03-01", vat_category_code: "S", rate: "20.00", base_amount: "33.33", tax_amount: "6.67" },
  ]);
  assert.equal(r.totals.tax_amount, "13.34");
  assert.equal(r.checks[0].ok, true);
});

test("a sales VAT register reconciles to the 2300 movement or is refused", () => {
  const base = {
    ...ENV,
    entity: "Pat Industries",
    vat_id: "IE1234567X",
    lines: VAT_LINES,
    totals: { base_amount: "1750.00", tax_amount: "250.00", gross_amount: "2000.00", line_count: 3 },
    gl_tax_account_code: "2300",
    gl_tax_movement: "250.00",
  };
  const good = xdocs.validate("REG.VAT.SALES", base);
  assert.equal(good.ok, true, JSON.stringify(good.failures));

  const bad = xdocs.validate("REG.VAT.SALES", { ...base, gl_tax_movement: "260.00" });
  assert.equal(bad.ok, false);
  const f = bad.failures.find((x) => x.code === "VAT_REGISTER_DOES_NOT_RECONCILE");
  assert.ok(f, JSON.stringify(bad.failures));
  assert.match(f.message, /difference -10\.00/);
});

test("register lines need a tax point and a VAT category", () => {
  const lines = [
    { ...VAT_LINES[0], tax_point_date: undefined },
    { ...VAT_LINES[1], vat_category_code: undefined },
  ];
  const r = xdocs.validate("REG.VAT.PURCHASE", {
    ...ENV, entity: "Pat Industries", vat_id: "IE1", lines,
    totals: { base_amount: "1500.00", tax_amount: "200.00" },
    gl_tax_account_code: "2200", gl_tax_movement: "200.00",
  });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "VAT_LINE_MISSING_TAX_POINT"));
  assert.ok(r.failures.some((f) => f.code === "VAT_LINE_MISSING_CATEGORY"));
});

// --- aging ------------------------------------------------------------------
const ITEMS = [
  { party: "Northwind Co", due_date: "2026-01-15", amount: "500.00" },
  { party: "Northwind Co", due_date: "2026-03-20", amount: "250.00" },
  { party: "Acme Metals", due_date: "2025-12-01", amount: "100.00" },
];

test("aging assigns each item to a bucket by days overdue", () => {
  const r = R.renderAging(ITEMS, { asOf: "2026-03-31" });
  const nw = r.parties.find((p) => p.party === "Northwind Co");
  assert.equal(nw.d61_90, "500.00", "15 Jan -> 31 Mar is 75 days");
  assert.equal(nw.d1_30, "250.00", "20 Mar -> 31 Mar is 11 days");
  assert.equal(nw.total, "750.00");
  assert.equal(r.totals.total, "850.00");
  assert.equal(r.totals.party_count, 2);
  assert.ok(r.checks.every((c) => c.ok));
});

test("bucket boundaries are inclusive and deterministic", () => {
  const at = (due) => R.bucketFor(R.daysOverdue(due, "2026-03-31"));
  assert.equal(at("2026-04-01"), "current");
  assert.equal(at("2026-03-31"), "current");
  assert.equal(at("2026-03-01"), "d1_30");
  assert.equal(at("2026-02-28"), "d31_60");
  assert.equal(at("2026-01-30"), "d31_60", "60 days");
  assert.equal(at("2026-01-29"), "d61_90", "61 days");
  assert.equal(at("2025-12-31"), "d61_90", "exactly 90 days");
  assert.equal(at("2025-12-30"), "d90_plus", "91 days");
});

test("an item with no due date is reported, not silently bucketed", () => {
  const r = R.renderAging([...ITEMS, { party: "NoDue" }], { asOf: "2026-03-31" });
  assert.equal(r.unbucketed.length, 1);
  assert.equal(r.unbucketed[0].party, "NoDue");
});

test("aging must meet its control account", () => {
  const base = {
    ...ENV,
    entity: "Pat Industries",
    as_of_date: "2026-03-31",
    parties: R.renderAging(ITEMS, { asOf: "2026-03-31" }).parties,
    totals: { total: "850.00", current: "0.00", d1_30: "250.00", d31_60: "0.00", d61_90: "500.00", d90_plus: "100.00" },
    control_account_code: "1100",
    control_balance: "850.00",
  };
  assert.equal(xdocs.validate("REG.AR.AGING", base).ok, true);

  const off = xdocs.validate("REG.AR.AGING", { ...base, control_balance: "900.00" });
  assert.equal(off.ok, false);
  const f = off.failures.find((x) => x.code === "AGING_CONTROL_MISMATCH");
  assert.ok(f, JSON.stringify(off.failures));
  assert.match(f.message, /difference -50\.00/);
});

test("a party row whose buckets do not sum to its total is refused", () => {
  const parties = R.renderAging(ITEMS, { asOf: "2026-03-31" }).parties;
  parties[0] = { ...parties[0], total: "999.00" };
  const r = xdocs.validate("REG.AR.AGING", {
    ...ENV, entity: "Pat", as_of_date: "2026-03-31", parties,
    totals: { total: "850.00" }, control_account_code: "1100", control_balance: "850.00",
  });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "AGING_BUCKETS_MISMATCH"));
});

// --- the tool ---------------------------------------------------------------
test("the render_register tool derives, validates and hands back a payload", async () => {
  const tools = documents.tools;

  const vat = await tools.run("render_register", {
    register: "VAT.SALES", entity: "Pat Industries", vat_id: "IE1234567X", as_of: "2026-03-31",
    lines: VAT_LINES, control_balance: null,
  });
  assert.equal(vat.success, true, JSON.stringify(vat));
  assert.equal(vat.valid, true, JSON.stringify(vat.failures));
  assert.equal(vat.totals.tax_amount, "250.00");
  assert.equal(vat.suggested_payload.gl_tax_account_code, "2300");

  const aging = await tools.run("render_register", {
    register: "AR.AGING", as_of: "2026-03-31", items: ITEMS, control_balance: "850.00",
  });
  assert.equal(aging.success, true, JSON.stringify(aging));
  assert.equal(aging.valid, true, JSON.stringify(aging.failures));
  assert.equal(aging.totals.total, "850.00");
  assert.equal(aging.suggested_payload.control_account_code, "1100");

  // A stale control balance makes the tool refuse, not adjust.
  const stale = await tools.run("render_register", {
    register: "AR.AGING", as_of: "2026-03-31", items: ITEMS, control_balance: "900.00",
  });
  assert.equal(stale.valid, false);
  assert.ok(stale.failures.some((f) => f.code === "AGING_CONTROL_MISMATCH"));
});

// --- coverage ---------------------------------------------------------------
test("the registers close the Layer-2 seam completely", () => {
  const c = documents.registry.coverage();
  assert.equal(c.byLayer[2].covered, 14, "the nine, plus the five register types added for BE-06/07/11/12/13");
  assert.equal(c.byLayer[2].missing, 0, "no Layer-2 document is missing any more");
  assert.equal(c.byLayer[2].partial, 0, "every Layer-2 document is either covered or not applicable");
  for (const id of ["BE-01", "BE-02", "BE-05", "BE-06", "BE-07", "BE-09", "BE-10", "BE-11", "BE-12", "BE-13", "BE-15"]) {
    assert.equal(documents.registry.get(id).coverage, "covered", id);
  }
});
