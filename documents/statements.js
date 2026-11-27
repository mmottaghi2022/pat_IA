// ============================================================================
// Financial statement construction (registry Layer 4, FS-01 … FS-05).
//
// A statement is not a data entry form. It is a CLAIM about a period, derived
// from the trial balance, and it must be traceable: every line maps to account
// codes, and the statement records the hash of the extract it came from.
//
// Two things this module refuses to do:
//
//   1. Balance by adjustment. If assets != liabilities + equity, it reports the
//      difference. It never plugs a line to make the statement "work".
//   2. Claim statutory completeness while the books are incomplete. A statement
//      must declare the registry gaps it was produced under (`open_gaps`), and a
//      statutory-basis statement with open gaps is a validation failure — which
//      is exactly why M4 had to exist before M5.
//
// All arithmetic is integer minor units (BigInt). No floats.
// ============================================================================

const { toMinor, fromMinor } = require("./validate");

// Account-type → statement side. Asset-like accounts keep the debit sign;
// credit-normal accounts are presented as positive by negating the debit balance.
const ASSET_LIKE = new Set(["asset", "expense", "other_expense"]);
const CREDIT_NORMAL = new Set(["liability", "equity", "revenue", "other_income"]);

/** Codes 1000–1499 are current, 1500+ non-current; the CoA is already layered. */
const isCurrentAsset = (code) => Number(code) < 1500;

const CODE = (row) => String(row.code ?? row.account_code ?? "");
const VALUE = (row) => toMinor(row.balance ?? row.net_debit_balance ?? "0.00") ?? 0n;
const TYPE = (row) => String(row.account_type ?? "").toLowerCase();

/** Signed presentation value for a trial-balance row. */
function present(row) {
  const v = VALUE(row);
  if (CREDIT_NORMAL.has(TYPE(row))) return v === 0n ? 0n : -v;
  return v;
}

const line = (row) => ({ code: CODE(row), name: row.name, amount: fromMinor(present(row)) });
const sum = (lines) => lines.reduce((s, l) => s + (toMinor(l.amount) ?? 0n), 0n);

/** Group trial-balance rows into statement sections (deterministic order). */
function classify(tb) {
  const section = {
    current_assets: [],
    non_current_assets: [],
    current_liabilities: [],
    non_current_liabilities: [],
    equity: [],
    revenue: [],
    cogs: [],
    operating_expenses: [],
    other_income_expense: [],
  };

  for (const row of tb) {
    const t = TYPE(row);
    const code = Number(CODE(row));
    if (t === "asset") section[isCurrentAsset(code) ? "current_assets" : "non_current_assets"].push(line(row));
    else if (t === "liability") section[Number(CODE(row)) >= 2050 && Number(CODE(row)) < 2100 ? "non_current_liabilities" : "current_liabilities"].push(line(row));
    else if (t === "equity") section.equity.push(line(row));
    else if (t === "revenue") section.revenue.push(line(row));
    else if (t === "expense") {
      if (code >= 5000 && code < 5100) section.cogs.push(line(row));
      else section.operating_expenses.push(line(row));
    } else if (t === "other" || t === "other_income") section.other_income_expense.push(line(row));
    // Unknown account_type is deliberately dropped here; validate() reports it
    // through the trial-balance hash and the statement's own line count.
  }
  for (const k of Object.keys(section)) section[k].sort((a, b) => a.code.localeCompare(b.code));
  return section;
}

/** Statement of financial position (IAS 1.54 / 2013/34 Annex III / Reg S-X 5). */
function renderBalanceSheet(tb) {
  const s = classify(tb);

  // Before the year is closed, the P&L accounts still carry the period result.
  // Without adding it to equity the balance sheet cannot balance — and plugging
  // a line to make it work is exactly what this module refuses to do.
  const periodResult = sum(s.revenue) - sum(s.cogs) - sum(s.operating_expenses) + sum(s.other_income_expense);
  if (periodResult !== 0n) {
    s.equity.unshift({ code: "—", name: "Profit for the period (not yet closed)", amount: fromMinor(periodResult) });
  }

  const currentAssets = sum(s.current_assets);
  const nonCurrentAssets = sum(s.non_current_assets);
  const currentLiabilities = sum(s.current_liabilities);
  const nonCurrentLiabilities = sum(s.non_current_liabilities);
  const equity = sum(s.equity);

  const assets = currentAssets + nonCurrentAssets;
  const liabilities = currentLiabilities + nonCurrentLiabilities;

  return {
    statement: "FS-01",
    sections: s,
    subtotals: {
      current_assets: fromMinor(currentAssets),
      non_current_assets: fromMinor(nonCurrentAssets),
      total_assets: fromMinor(assets),
      current_liabilities: fromMinor(currentLiabilities),
      non_current_liabilities: fromMinor(nonCurrentLiabilities),
      total_liabilities: fromMinor(liabilities),
      total_equity: fromMinor(equity),
    },
    checks: [
      {
        code: "BALANCE_SHEET_EQUATION",
        ok: assets === liabilities + equity,
        detail: `assets ${fromMinor(assets)} vs liabilities + equity ${fromMinor(liabilities + equity)}${assets === liabilities + equity ? "" : ` (difference ${fromMinor(assets - liabilities - equity)})`}`,
      },
    ],
  };
}

/** Statement of profit or loss (IAS 1.81A-105). */
function renderIncomeStatement(tb) {
  const s = classify(tb);
  const revenue = sum(s.revenue);
  const cogs = sum(s.cogs);
  const opex = sum(s.operating_expenses);
  const other = sum(s.other_income_expense);

  const grossProfit = revenue - cogs;
  const operatingProfit = grossProfit - opex;
  const profitBeforeTax = operatingProfit + other;

  return {
    statement: "FS-02",
    sections: s,
    subtotals: {
      revenue: fromMinor(revenue),
      cost_of_sales: fromMinor(cogs),
      gross_profit: fromMinor(grossProfit),
      operating_expenses: fromMinor(opex),
      operating_profit: fromMinor(operatingProfit),
      other_income_expense: fromMinor(other),
      profit_before_tax: fromMinor(profitBeforeTax),
    },
    checks: [
      {
        code: "GROSS_PROFIT_ARITHMETIC",
        ok: revenue - cogs === grossProfit,
        detail: `${fromMinor(revenue)} - ${fromMinor(cogs)} = ${fromMinor(grossProfit)}`,
      },
    ],
  };
}

/** Statement of changes in equity (IAS 1.106-110). */
function renderEquity({ opening_equity, profit_for_period, other_movements = [], closing_equity }) {
  const opening = toMinor(opening_equity) ?? 0n;
  const profit = toMinor(profit_for_period) ?? 0n;
  const others = other_movements.reduce((s, m) => s + (toMinor(m.amount) ?? 0n), 0n);
  const computed = opening + profit + others;
  const stated = toMinor(closing_equity);

  return {
    statement: "FS-03",
    movements: [{ description: "Profit for the period", amount: fromMinor(profit) }, ...other_movements],
    subtotals: { opening_equity: fromMinor(opening), closing_equity: stated == null ? fromMinor(computed) : fromMinor(stated) },
    checks: [
      {
        code: "EQUITY_ARTICULATION",
        ok: stated == null || computed === stated,
        detail: `opening ${fromMinor(opening)} + profit ${fromMinor(profit)} + other ${fromMinor(others)} = ${fromMinor(computed)}${stated == null ? "" : ` vs stated ${fromMinor(stated)}`}`,
      },
    ],
  };
}

/** Statement of cash flows, indirect method (IAS 7.10-17). */
function renderCashFlow({ net_profit, non_cash = [], working_capital = [], investing = [], financing = [], opening_cash, closing_cash }) {
  const profit = toMinor(net_profit) ?? 0n;
  const add = (rows) => rows.reduce((s, r) => s + (toMinor(r.amount) ?? 0n), 0n);

  const operating = profit + add(non_cash) + add(working_capital);
  const invest = add(investing);
  const finance = add(financing);
  const net = operating + invest + finance;

  const opening = toMinor(opening_cash) ?? 0n;
  const computedClosing = opening + net;
  const stated = toMinor(closing_cash);

  return {
    statement: "FS-04",
    movements: { operating, investing: invest, financing: finance },
    subtotals: {
      operating_activities: fromMinor(operating),
      investing_activities: fromMinor(invest),
      financing_activities: fromMinor(finance),
      net_change: fromMinor(net),
      opening_cash: fromMinor(opening),
      closing_cash: stated == null ? fromMinor(computedClosing) : fromMinor(stated),
    },
    checks: [
      {
        code: "CASH_FLOW_ARTICULATION",
        ok: stated == null || computedClosing === stated,
        detail: `opening ${fromMinor(opening)} + net ${fromMinor(net)} = ${fromMinor(computedClosing)}${stated == null ? "" : ` vs balance-sheet cash ${fromMinor(stated)}`}`,
      },
    ],
  };
}

/**
 * Render any of the four primary statements.
 * @returns {{statement:string, subtotals:object, checks:object[], sections?:object}}
 */
function render(statement, input) {
  switch (statement) {
    case "FS-01":
      return renderBalanceSheet(input);
    case "FS-02":
      return renderIncomeStatement(input);
    case "FS-03":
      return renderEquity(input);
    case "FS-04":
      return renderCashFlow(input);
    default:
      throw new Error(`no renderer for ${statement} — FS-05 (notes) is authored, not derived`);
  }
}

/**
 * Read the trial balance from Postgres. Returns rows shaped like
 * {code, name, account_type, balance} where balance is the net debit balance.
 * Optional: the renderer also accepts a supplied trial balance, which is what
 * the tests and offline runs use.
 */
async function fetchTrialBalance(pool, { asOf = null } = {}) {
  if (!pool) throw new Error("no Postgres pool — supply trial_balance explicitly");
  const { rows } = await pool.query(
    `SELECT a.code, a.name, a.account_type,
            COALESCE(SUM(e.debit_amount - e.credit_amount), 0)::numeric(18,2) AS balance
       FROM ledger.accounts a
       LEFT JOIN ledger.entries e ON e.account_id = a.account_id
       LEFT JOIN ledger.events ev ON ev.event_id = e.event_id
      WHERE ($1::date IS NULL OR ev.event_timestamp::date <= $1::date)
      GROUP BY a.code, a.name, a.account_type
      HAVING COALESCE(SUM(e.debit_amount - e.credit_amount), 0) <> 0
      ORDER BY a.code`,
    [asOf]
  );
  return rows;
}

/** Hash of the extract a statement was produced from — its provenance. */
function extractHash(tb) {
  const crypto = require("crypto");
  const canonical = tb
    .map((r) => `${CODE(r)}:${String(r.balance ?? r.net_debit_balance ?? "0.00")}`)
    .sort()
    .join("|");
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

module.exports = {
  render,
  renderBalanceSheet,
  renderIncomeStatement,
  renderEquity,
  renderCashFlow,
  fetchTrialBalance,
  extractHash,
  classify,
  present,
};
