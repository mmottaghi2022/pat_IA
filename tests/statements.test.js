// ============================================================================
// M5 — financial statements.
//
// Two things are being tested here, and they are different in kind:
//
//   1. the RENDERER: a trial balance goes in, statements come out, and the
//      arithmetic articulates (assets = liabilities + equity, gross profit =
//      revenue - cost of sales, opening + net = closing cash).
//   2. the REFUSALS: a statement must not balance itself by adjustment, must
//      carry the hash of the extract it came from, and must not claim statutory
//      completeness while the registry still shows gaps.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const { setupEnv, freshDb } = require("./helpers");
setupEnv();

const documents = require("../documents");
const xdocs = documents.xdocs;
const S = documents.statements;

const pat = freshDb();
documents.configure({ pat });
xdocs.seed(pat);
documents.registry.seed(pat);

/** A balanced trial balance: debits == credits, with an unclosed period result. */
const TB = [
  { code: "1002", name: "Bank", account_type: "asset", balance: "50000.00" },
  { code: "1200", name: "Raw materials", account_type: "asset", balance: "8325.00" },
  { code: "1500", name: "Equipment", account_type: "asset", balance: "12000.00" },
  { code: "1590", name: "Accumulated depreciation", account_type: "asset", balance: "-2000.00" },
  { code: "2000", name: "Trade payables", account_type: "liability", balance: "-8325.00" },
  { code: "3000", name: "Retained earnings", account_type: "equity", balance: "-50000.00" },
  { code: "4000", name: "Revenue", account_type: "revenue", balance: "-20000.00" },
  { code: "5000", name: "COGS", account_type: "expense", balance: "8000.00" },
  { code: "6000", name: "Overhead", account_type: "expense", balance: "2000.00" },
];

const ENV = { doc_date: "2026-04-15", currency: "USD", posting_period: "2026-03", doc_number: "FS-2026-0001" };

// --- renderer ---------------------------------------------------------------
test("the trial balance given to these tests actually balances", () => {
  const total = TB.reduce((s, r) => s + Number(r.balance), 0);
  assert.equal(total.toFixed(2), "0.00", "fixture TB must net to zero");
});

test("the balance sheet balances because the unclosed period result is in equity", () => {
  const bs = S.renderBalanceSheet(TB);
  assert.equal(bs.subtotals.total_assets, "68325.00");
  assert.equal(bs.subtotals.total_liabilities, "8325.00");
  assert.equal(bs.subtotals.total_equity, "60000.00", "retained 50000 + period result 10000");
  assert.equal(bs.checks[0].ok, true, bs.checks[0].detail);
  assert.ok(bs.sections.equity.some((l) => /Profit for the period/.test(l.name)));
});

test("an imbalanced trial balance is reported, never plugged", () => {
  const broken = TB.map((r) => (r.code === "1002" ? { ...r, balance: "51000.00" } : r));
  const bs = S.renderBalanceSheet(broken);
  assert.equal(bs.checks[0].ok, false);
  assert.match(bs.checks[0].detail, /difference 1000\.00/);
  // No synthetic balancing line was invented.
  assert.equal(bs.sections.equity.filter((l) => l.code === "—").length, 1);
});

test("the income statement articulates revenue to profit", () => {
  const is = S.renderIncomeStatement(TB);
  assert.equal(is.subtotals.revenue, "20000.00");
  assert.equal(is.subtotals.cost_of_sales, "8000.00");
  assert.equal(is.subtotals.gross_profit, "12000.00");
  assert.equal(is.subtotals.operating_expenses, "2000.00");
  assert.equal(is.subtotals.operating_profit, "10000.00");
  assert.equal(is.subtotals.profit_before_tax, "10000.00");
  assert.equal(is.checks[0].ok, true);
});

test("the balance sheet and the income statement agree on the period result", () => {
  const bs = S.renderBalanceSheet(TB);
  const is = S.renderIncomeStatement(TB);
  const equityResult = bs.sections.equity.find((l) => /Profit for the period/.test(l.name));
  assert.equal(equityResult.amount, is.subtotals.profit_before_tax);
});

test("equity and cash flow articulate, and a mismatch is caught", () => {
  const eq = S.renderEquity({ opening_equity: "50000.00", profit_for_period: "10000.00", closing_equity: "60000.00" });
  assert.equal(eq.checks[0].ok, true);

  const cf = S.renderCashFlow({
    net_profit: "10000.00",
    non_cash: [{ description: "Depreciation", amount: "2000.00" }],
    working_capital: [{ description: "Receivables", amount: "-1000.00" }],
    investing: [{ description: "Equipment", amount: "-12000.00" }],
    financing: [],
    opening_cash: "0.00",
    closing_cash: "-1000.00",
  });
  assert.equal(cf.subtotals.operating_activities, "11000.00");
  assert.equal(cf.subtotals.net_change, "-1000.00");
  assert.equal(cf.checks[0].ok, true, cf.checks[0].detail);

  const bad = S.renderCashFlow({ net_profit: "10000.00", opening_cash: "0.00", closing_cash: "9999.00" });
  assert.equal(bad.checks[0].ok, false);
});

test("the extract hash is order-independent and changes with the figures", () => {
  const a = S.extractHash(TB);
  const b = S.extractHash([...TB].reverse());
  assert.equal(a, b, "row order must not change the provenance hash");
  const changed = S.extractHash(TB.map((r) => (r.code === "4000" ? { ...r, balance: "-21000.00" } : r)));
  assert.notEqual(a, changed);
  assert.equal(a.length, 64);
});

test("FS-05 has no renderer: notes are authored, not derived", () => {
  assert.throws(() => S.render("FS-05", {}), /no renderer for FS-05/);
});

// --- the statement as a document -------------------------------------------
const bsPayload = () => {
  const bs = S.renderBalanceSheet(TB);
  return {
    ...ENV,
    entity: "Pat Industries",
    presentation_basis: "management",
    period_end: "2026-03-31",
    trial_balance_hash: S.extractHash(TB),
    totals: {
      total_assets: bs.subtotals.total_assets,
      total_liabilities: bs.subtotals.total_liabilities,
      total_equity: bs.subtotals.total_equity,
    },
    sections: bs.sections,
    open_gaps: [],
  };
};

test("a rendered balance sheet validates and posts nothing", () => {
  const r = xdocs.validate("FS-01", bsPayload());
  assert.equal(r.ok, true, JSON.stringify(r.failures));
  assert.deepEqual(r.legs, []);
  assert.equal(xdocs.get("FS-01").requires_ledger, false);
});

test("a statement that does not balance is refused", () => {
  const p = bsPayload();
  p.totals.total_equity = "59000.00";
  const r = xdocs.validate("FS-01", p);
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "BALANCE_SHEET_DOES_NOT_BALANCE"), JSON.stringify(r.failures));
});

test("a balance sheet must carry the hash of its own extract", () => {
  const p = bsPayload();
  delete p.trial_balance_hash;
  const r = xdocs.validate("FS-01", p);
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.field === "trial_balance_hash"));
});

test("a statutory statement cannot be issued while the registry has gaps", () => {
  const gaps = documents.registry.coverage().gaps.map((g) => g.registry_id);
  assert.ok(gaps.length > 0, "the registry still has gaps (that is why this rule matters)");

  const p = { ...bsPayload(), presentation_basis: "ifrs", comparative_period: "2025-03", open_gaps: gaps };
  const r = xdocs.validate("FS-01", p);
  assert.equal(r.ok, false);
  const gapFailure = r.failures.find((f) => f.code === "STATUTORY_STATEMENT_WITH_GAPS");
  assert.ok(gapFailure, JSON.stringify(r.failures));
  assert.match(gapFailure.message, /cannot claim ifrs completeness/);

  // The same statement on a management basis is allowed — it is honest, and
  // it says so.
  const mgmt = xdocs.validate("FS-01", { ...bsPayload(), open_gaps: gaps });
  assert.equal(mgmt.ok, true, JSON.stringify(mgmt.failures));
});

test("a statutory statement needs a comparative period", () => {
  const p = { ...bsPayload(), presentation_basis: "eu_2013_34", open_gaps: [] };
  const r = xdocs.validate("FS-01", p);
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === "COMPARATIVE_MISSING"));
});

test("the registry now records the statements as documents", () => {
  const c = documents.registry.coverage();
  // FS-01/FS-02 are derived; FS-03..05 are partial (they need the prior-year
  // column); FS-06..10 became documents in the registry fill.
  assert.equal(c.byLayer[4].covered, 7);
  assert.equal(c.byLayer[4].partial, 3, "FS-03, FS-04, FS-05");
  assert.equal(c.byLayer[4].missing, 0, "FS-06 … FS-10 are now types");
  assert.ok(c.percentCovered > 85);
  assert.deepEqual(documents.registry.get("FS-01").xdoc_types, ["FS-01"]);
});

// --- the tool: derive, then propose ----------------------------------------
test("the render tool returns a payload ready for proposal, with its checks", async () => {
  const tools = documents.tools;
  const r = await tools.run("render_financial_statement", {
    statement: "FS-01",
    entity: "Pat Industries",
    period_end: "2026-03-31",
    trial_balance: TB,
  });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(r.statement, "FS-01");
  assert.equal(r.source, "supplied");
  assert.equal(r.articulated, true);
  assert.equal(r.suggested_payload.totals.total_assets, "68325.00");
  assert.ok(r.open_gaps.length > 0, "the tool reports the registry gaps the statement was produced under");
  assert.equal(r.suggested_payload.posting_period, "2026-03");

  const bad = await tools.run("render_financial_statement", {
    statement: "FS-02",
    trial_balance: TB.map((row) => (row.code === "5000" ? { ...row, balance: "9000.00" } : row)),
  });
  assert.equal(bad.articulated, true, "FS-02 only checks its own arithmetic");
  assert.equal(bad.subtotals.gross_profit, "11000.00");

  const notes = await tools.run("render_financial_statement", { statement: "FS-05" });
  assert.equal(notes.success, false);
  assert.equal(notes.code, "BAD_STATEMENT");
});

test("without a trial balance and with no core DB, the tool refuses rather than inventing figures", async () => {
  const r = await documents.tools.run("render_financial_statement", { statement: "FS-01" });
  assert.equal(r.success, false);
  assert.equal(r.code, "NO_TRIAL_BALANCE");
});
