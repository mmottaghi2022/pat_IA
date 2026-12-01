// ============================================================================
// The five register types added for BE-06/07/11/12/13.
//
// A register is a listing whose closing balance is a SUM. So the tests are all the
// same shape: a listing that adds up passes, and the ways a listing can fail to
// add up are each caught with their own code.
//
// The interesting ones are not the totals checks — those are arithmetic. They are
// the checks a totals reconciliation cannot see: a running balance that does not
// run, an accrual open for a year with nobody explaining it, a contract fully
// delivered but still deferred.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");

const pat = helpers.freshDb();
pat.pragma("foreign_keys = ON");
documents.configure({ pat });
documents.setup({ pat, migrate: true, watch: false });

const xdocs = documents.xdocs;
const env = { doc_date: "2026-03-31", currency: "USD", doc_number: "REG-2026-03", posting_period: "2026-03" };

const codes = (type, payload) => xdocs.validate(type, payload).failures.map((f) => f.code);
const has = (type, payload, code) => assert.ok(codes(type, payload).includes(code), `${type}: expected ${code}, got ${JSON.stringify(codes(type, payload))}`);
const clean = (type, payload) => {
  const v = xdocs.validate(type, payload);
  assert.equal(v.ok, true, `${type} should validate: ${JSON.stringify(v.failures)}`);
};

const stockLine = (over = {}) => ({
  item_id: "4695fa1b-4fc3-4785-bb86-adc513329fba",
  reference: "GRN-2026-0088",
  movement_type: "receipt",
  movement_date: "2026-03-05",
  quantity_change: "200",
  unit_cost: "1100.00",
  value_change: "220000.00",
  running_quantity: "200",
  running_value: "220000.00",
  ...over,
});

const stockLedger = (over = {}) => ({
  ...env,
  entity: "Pat Manufacturing B.V.",
  period: "2026-03",
  opening_quantity: "0",
  opening_value: "0.00",
  closing_quantity: "180",
  closing_value: "220000.00",
  lines: [
    stockLine(),
    stockLine({ reference: "WRDOC.ISSUE-1", movement_type: "issue", quantity_change: "-20", value_change: "0.00", running_quantity: "180", running_value: "220000.00" }),
  ],
  totals: { received_value: "220000.00", issued_value: "0.00", adjustment_value: "0.00", movement_count: 2 },
  gl_account_code: "1200",
  gl_movement: "220000.00",
  ...over,
});

test("BE-06 stock ledger: the closing balance is a sum, not an assertion", () => {
  clean("REG.STOCK.LEDGER", stockLedger());
  has("REG.STOCK.LEDGER", stockLedger({ closing_quantity: "190" }), "STOCK_LEDGER_QUANTITY_DOES_NOT_ROLL");
  has("REG.STOCK.LEDGER", stockLedger({ closing_value: "230000.00" }), "STOCK_LEDGER_VALUE_DOES_NOT_ROLL");
  has("REG.STOCK.LEDGER", stockLedger({ gl_movement: "210000.00" }), "STOCK_LEDGER_DOES_NOT_RECONCILE");

  // The error a totals check cannot see: a line whose running balance is wrong
  // even though the movements add up.
  has(
    "REG.STOCK.LEDGER",
    stockLedger({
      lines: [stockLine(), stockLine({ movement_type: "issue", quantity_change: "-20", running_quantity: "999" })],
    }),
    "STOCK_LEDGER_RUNNING_BALANCE_WRONG"
  );
});

test("BE-07 fixed assets: the roll-forward and the charge both have to tie", () => {
  const base = {
    ...env,
    entity: "Pat Manufacturing B.V.",
    period_end: "2026-03-31",
    assets: [
      { asset_id: "FA-1", description: "Laser cutter", cost: "120000.00", useful_life_years: 10, method: "straight_line", opening_accumulated_depreciation: "20000.00", additions: "0.00", disposals: "0.00", depreciation_charge: "3000.00", closing_accumulated_depreciation: "23000.00" },
    ],
    totals: { cost: "120000.00", accumulated_depreciation: "23000.00", net_book_value: "97000.00", depreciation_charge: "3000.00", disposals: "0.00" },
    gl_cost_account: "1500",
    gl_accumulated_depreciation_account: "1590",
    gl_depreciation_expense_account: "6100",
    gl_movement: "3000.00",
  };
  clean("REG.FIXED_ASSETS", base);
  has("REG.FIXED_ASSETS", { ...base, assets: [{ ...base.assets[0], closing_accumulated_depreciation: "22000.00" }] }, "ASSET_DEPRECIATION_DOES_NOT_ROLL");
  has("REG.FIXED_ASSETS", { ...base, gl_movement: "2500.00" }, "ASSET_REGISTER_CHARGE_DISAGREES");
  has("REG.FIXED_ASSETS", { ...base, assets: [{ ...base.assets[0], closing_accumulated_depreciation: "130000.00" }] }, "ASSET_OVER_DEPRECIATED");
});

test("BE-11 GRNI: an aged accrual nobody explains is an accrual nobody tests", () => {
  const base = {
    ...env,
    entity: "Pat Manufacturing B.V.",
    as_of: "2026-03-31",
    lines: [
      { po_reference: "PO-2026-0151", item_id: "4695fa1b-4fc3-4785-bb86-adc513329fba", supplier_name: "Meridian", received_date: "2026-03-05", quantity: "200", unit_cost: "1100.00", value: "220000.00", invoiced_value: "0.00", age_days: 26 },
    ],
    totals: { value: "220000.00", invoiced_value: "0.00", open_value: "220000.00", line_count: 1 },
    gl_account_code: "2100",
    gl_balance: "220000.00",
  };
  clean("REG.GRNI", base);
  has("REG.GRNI", { ...base, gl_balance: "210000.00" }, "GRNI_DOES_NOT_RECONCILE");
  has("REG.GRNI", { ...base, lines: [{ ...base.lines[0], invoiced_value: "230000.00" }], totals: { value: "220000.00", invoiced_value: "230000.00", open_value: "-10000.00", line_count: 1 }, gl_balance: "-10000.00" }, "GRNI_OVER_INVOICED");

  const aged = { ...base, lines: [{ ...base.lines[0], age_days: 180 }] };
  has("REG.GRNI", aged, "GRNI_AGED_AND_UNDISCLOSED");
  clean("REG.GRNI", { ...aged, aged_lines: [{ po_reference: "PO-2026-0151", age_days: 180, open_value: "220000.00", reason: "invoice disputed with supplier" }] });
});

test("BE-12 revenue contracts: fully delivered revenue cannot stay deferred", () => {
  const base = {
    ...env,
    entity: "Pat Manufacturing B.V.",
    as_of: "2026-03-31",
    contracts: [
      { contract_ref: "C-2026-001", customer: "Acme Retail", start_date: "2026-01-01", end_date: "2026-12-31", transaction_price: "120000.00", recognised_to_date: "30000.00", deferred: "90000.00", contract_asset: "0.00", contract_liability: "90000.00", obligations_complete: 0 },
    ],
    totals: { transaction_price: "120000.00", recognised: "30000.00", deferred: "90000.00", contract_asset: "0.00", contract_liability: "90000.00" },
    gl_contract_asset_account: "1120",
    gl_contract_liability_account: "2410",
  };
  clean("REG.REVENUE.CONTRACTS", base);
  has("REG.REVENUE.CONTRACTS", { ...base, contracts: [{ ...base.contracts[0], deferred: "95000.00" }] }, "CONTRACT_DOES_NOT_RECONCILE");
  has("REG.REVENUE.CONTRACTS", { ...base, contracts: [{ ...base.contracts[0], obligations_complete: 1 }] }, "CONTRACT_COMPLETE_BUT_DEFERRED");
  has("REG.REVENUE.CONTRACTS", { ...base, contracts: [{ ...base.contracts[0], recognised_to_date: "130000.00", deferred: "0.00" }] }, "CONTRACT_OVER_RECOGNISED");
  // A contract is either an asset or a liability, never both (IFRS 15.105).
  has("REG.REVENUE.CONTRACTS", { ...base, contracts: [{ ...base.contracts[0], contract_asset: "1000.00" }] }, "CONTRACT_ASSET_AND_LIABILITY");
});

test("BE-13 leases: the split adds up, and the exemption needs a policy", () => {
  const base = {
    ...env,
    entity: "Pat Manufacturing B.V.",
    as_of: "2026-03-31",
    leases: [
      { lease_ref: "L-1", lessor: "Rotterdam Port", asset_description: "Warehouse D", start_date: "2026-01-01", end_date: "2031-01-01", term_months: 60, payment_amount: "2000.00", payment_frequency: "monthly", incremental_borrowing_rate: "5.00", rou_asset: "110000.00", lease_liability: "110000.00", current_portion: "20000.00", non_current_portion: "90000.00", interest_expense: "5000.00", depreciation_charge: "22000.00" },
    ],
    totals: { rou_asset: "110000.00", lease_liability: "110000.00", current: "20000.00", non_current: "90000.00", interest: "5000.00" },
    gl_rou_account: "1610",
    gl_liability_account: "2050",
    gl_interest_account: "6300",
    short_term_exemption_applied: 0,
  };
  clean("REG.LEASES", base);
  has("REG.LEASES", { ...base, leases: [{ ...base.leases[0], non_current_portion: "80000.00" }] }, "LEASE_SPLIT_DOES_NOT_ADD_UP");
  has("REG.LEASES", { ...base, leases: [{ ...base.leases[0], rou_asset: "100000.00" }] }, "LEASE_ROU_VS_LIABILITY");
  has("REG.LEASES", { ...base, leases: [{ ...base.leases[0], term_months: 24 }] }, "LEASE_TERM_DISAGREES_WITH_DATES");
  has("REG.LEASES", { ...base, short_term_exemption_applied: 1 }, "LEASE_EXEMPTION_WITHOUT_POLICY");
  clean("REG.LEASES", { ...base, short_term_exemption_applied: 1, exemption_policy: "Leases of 12 months or less are expensed on a straight-line basis (IFRS 16.6)." });
});

test("the registers are listed as Layer-2 types with their registry ids", () => {
  for (const [type, ids] of [
    ["REG.STOCK.LEDGER", ["BE-06"]],
    ["REG.FIXED_ASSETS", ["BE-07"]],
    ["REG.GRNI", ["BE-11"]],
    ["REG.REVENUE.CONTRACTS", ["BE-12"]],
    ["REG.LEASES", ["BE-13"]],
  ]) {
    assert.ok(xdocs.get(type), `${type} must exist`);
    const satisfied = documents.registry.forXdocType(type).map((r) => r.registry_id);
    assert.deepEqual(satisfied, ids, `${type} satisfies ${ids.join(",")}`);
  }
});
