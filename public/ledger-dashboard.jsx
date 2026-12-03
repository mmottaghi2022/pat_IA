// import { useState, useMemo, useEffect } from "react"; — CDN: React is global, hooks provided via index.html shim

/*
  DESIGN TOKENS
  Paper:        #E8E6DC (cool aged ledger paper)
  Surface:      #F2F0E7 (panel on paper)
  Ink:          #1C2B2E (deep ink teal-black — body/headers)
  Ink muted:    #5C6660
  Brass:        #8A6D3B (section accents, tab rail)
  Debit red:    #7A2E2E ("in the red")
  Credit green: #2E4A3A ("in the black")
  Type: Source Serif 4 (headings) / Inter (UI) / IBM Plex Mono (all figures, tabular-nums)
*/

// Same-origin, and every call carries the session token (Debug_1 K1/K2/M12).
const API_BASE = `${window.location.origin}/api`;

async function apiGet(path) {
  const token = window.patSession && window.patSession.token;
  const r = await fetch(`${API_BASE}${path}`, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
  if (r.status === 401) {
    window.dispatchEvent(new Event("pat:unauthorized"));
    throw new Error("session expired");
  }
  if (!r.ok) throw new Error(`API error: ${r.status}`);
  return r.json();
}

/**
 * Tiny static group mapping for the Reports component.
 * The trial-balance API does not expose a "group" column; this maps
 * specific expense accounts to COGS vs Operating Expenses so the
 * income statement can split them.  This is a frontend presentation
 * concern, not persisted data.
 */
const ACCOUNT_GROUP = {
  "5000": "COGS",
  "5100": "COGS",
  "6000": "Operating Expenses",
};

const money = (n) =>
  n === 0 ? "—" : n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const FX = { EUR: 1.10 };
const fmtMoney = (n, currency) => {
  if (n === 0 || n == null) return "—";
  const sym = currency === "EUR" ? "€" : "$";
  const abs = Math.abs(n);
  return (n < 0 ? "-" : "") + sym + abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

/**
 * Derive per-account debit/credit totals from the trial-balance response.
 * No longer iterates events — uses the pre-aggregated view from the API,
 * which is much cheaper and avoids pulling every entry line.
 */
function useTotals(trialBalanceRows) {
  return useMemo(() => {
    const byAccount = {};
    trialBalanceRows.forEach((r) => {
      const key = `${r.code}:${r.currency || "USD"}`;
      byAccount[key] = { debit: Number(r.total_debit), credit: Number(r.total_credit), currency: r.currency || "USD" };
    });
    return byAccount;
  }, [trialBalanceRows]);
}

function StatusStamp({ balanced }) {
  return (
    <div
      className="px-3 py-1 border rounded-sm text-sm font-mono tracking-tight"
      style={{
        color: balanced ? "#2E4A3A" : "#7A2E2E",
        borderColor: balanced ? "#2E4A3A" : "#7A2E2E",
        backgroundColor: balanced ? "#EAEFE9" : "#F3E6E4",
      }}
    >
      {balanced ? "● balanced" : "● out of balance"}
    </div>
  );
}

function TrialBalance({ accounts, totals }) {
  const rows = accounts.map((a) => ({ ...a, ...(totals[`${a.code}:${a.currency}`] || { debit: 0, credit: 0 }) }));
  const usdRows = rows.filter((r) => r.currency !== "EUR");
  const eurRows = rows.filter((r) => r.currency === "EUR");
  const usdDebit = usdRows.reduce((s, r) => s + r.debit, 0);
  const usdCredit = usdRows.reduce((s, r) => s + r.credit, 0);
  const eurDebit = eurRows.reduce((s, r) => s + r.debit, 0);
  const eurCredit = eurRows.reduce((s, r) => s + r.credit, 0);

  return (
    <div>
      <h2 className="text-2xl mb-1" style={{ fontFamily: "'Source Serif 4', serif", color: "#1C2B2E" }}>
        Trial balance
      </h2>
      <p className="text-sm mb-6" style={{ color: "#5C6660" }}>All posted entries, grouped by account and currency</p>
      <table className="w-full text-sm">
        <thead>
          <tr style={{ borderBottom: "1px solid #C9C6B8" }}>
            <th className="text-left py-2 font-normal" style={{ color: "#5C6660" }}>Code</th>
            <th className="text-left py-2 font-normal" style={{ color: "#5C6660" }}>Account</th>
            <th className="text-left py-2 font-normal" style={{ color: "#5C6660" }}>Cur</th>
            <th className="text-right py-2 font-normal" style={{ color: "#5C6660" }}>Debit</th>
            <th className="text-right py-2 font-normal" style={{ color: "#5C6660" }}>Credit</th>
          </tr>
        </thead>
        <tbody className="font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
          {rows.map((r) => (
            <tr key={r.code + "-" + r.currency} style={{ borderBottom: "1px solid #DBD8CB" }}>
              <td className="py-2" style={{ color: "#8A6D3B" }}>{r.code}</td>
              <td className="py-2 font-sans" style={{ color: "#1C2B2E" }}>{r.name}</td>
              <td className="py-2 text-xs" style={{ color: "#5C6660" }}>{r.currency}</td>
              <td className="py-2 text-right">{fmtMoney(r.debit, r.currency)}</td>
              <td className="py-2 text-right">{fmtMoney(r.credit, r.currency)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot className="font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
          <tr style={{ borderTop: "2px solid #1C2B2E" }}>
            <td className="py-3 font-sans" colSpan={3} style={{ color: "#1C2B2E" }}>USD totals</td>
            <td className="py-3 text-right">{fmtMoney(usdDebit, "USD")}</td>
            <td className="py-3 text-right">{fmtMoney(usdCredit, "USD")}</td>
          </tr>
          {eurRows.length > 0 && (
            <tr style={{ borderTop: "1px solid #DBD8CB" }}>
              <td className="py-3 font-sans" colSpan={3} style={{ color: "#1C2B2E" }}>EUR totals</td>
              <td className="py-3 text-right">{fmtMoney(eurDebit, "EUR")}</td>
              <td className="py-3 text-right">{fmtMoney(eurCredit, "EUR")}</td>
            </tr>
          )}
        </tfoot>
      </table>
    </div>
  );
}

function GeneralLedger({ accounts, events }) {
  const [open, setOpen] = useState(new Set());
  const [linesCache, setLinesCache] = useState({});
  const [linesLoading, setLinesLoading] = useState(null);

  const toggle = async (ev) => {
    const id = ev.event_id;
    const willBeOpen = !open.has(id);
    setOpen((prev) => {
      const next = new Set(prev);
      willBeOpen ? next.add(id) : next.delete(id);
      return next;
    });

    // Fetch entries lazily on first open
    if (willBeOpen && !linesCache[id]) {
      setLinesLoading(id);
      try {
        const rows = await apiGet(`/ledger/events/${id}/entries`);
        setLinesCache((prev) => ({
          ...prev,
          [id]: rows.map((r) => ({
            code: r.code,
            name: r.name,
            debit: Number(r.debit_amount),
            credit: Number(r.credit_amount),
            currency: r.currency || "USD",
            tags: r.tags || {},
          })),
        }));
      } catch {
        setLinesCache((prev) => ({ ...prev, [id]: [] }));
      }
      setLinesLoading(null);
    }
  };

  return (
    <div>
      <h2 className="text-2xl mb-1" style={{ fontFamily: "'Source Serif 4', serif", color: "#1C2B2E" }}>
        General ledger
      </h2>
      <p className="text-sm mb-6" style={{ color: "#5C6660" }}>Every event, in the order it was posted</p>
      <div>
        {events.map((e) => {
          const isOpen = open.has(e.event_id);
          const lines = linesCache[e.event_id];
          const loading = linesLoading === e.event_id;
          return (
            <div key={e.event_id} style={{ borderBottom: "1px solid #DBD8CB" }}>
              <button
                onClick={() => toggle(e)}
                className="w-full flex items-center justify-between py-3 text-left"
              >
                <div className="flex items-center gap-4">
                  <span className="font-mono text-sm" style={{ color: "#8A6D3B" }}>
                    {e.event_id.slice(0, 8)}
                  </span>
                  <span className="text-sm" style={{ color: "#1C2B2E" }}>{e.event_type.replaceAll("_", " ")}</span>
                  <span className="text-xs font-mono" style={{ color: "#5C6660" }}>{e.source_ref || e.event_id.slice(0, 8)}</span>
                </div>
                <div className="flex items-center gap-4">
                  <span
                    className="text-xs px-2 py-0.5 rounded-sm font-mono"
                    style={{
                      color: e.status === "posted" ? "#2E4A3A" : "#8A6D3B",
                      backgroundColor: e.status === "posted" ? "#EAEFE9" : "#F1E9DA",
                    }}
                  >
                    {e.status}
                  </span>
                  <span className="font-mono text-sm" style={{ fontVariantNumeric: "tabular-nums", color: "#1C2B2E" }}>
                    {fmtMoney(Number(e.amount), e.currency || "USD")}
                  </span>
                  <span style={{ color: "#5C6660" }}>{isOpen ? "−" : "+"}</span>
                </div>
              </button>
              {isOpen && (
                <table className="w-full text-sm mb-4">
                  <tbody className="font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
                    {loading && (
                      <tr><td className="py-1 pl-8 font-sans" style={{ color: "#5C6660" }}>Loading entries…</td></tr>
                    )}
                    {!loading && lines && lines.length === 0 && (
                      <tr><td className="py-1 pl-8 font-sans" style={{ color: "#5C6660" }}>No entries found</td></tr>
                    )}
                    {!loading && lines && lines.map((l, i) => {
                      return (
                        <tr key={i}>
                          <td className="py-1 pl-8" style={{ color: "#8A6D3B" }}>{l.code}</td>
                          <td className="py-1 font-sans" style={{ color: "#1C2B2E" }}>{l.name}</td>
                          <td className="py-1 text-right w-24">{l.debit ? fmtMoney(l.debit, l.currency) : ""}</td>
                          <td className="py-1 text-right w-24">{l.credit ? fmtMoney(l.credit, l.currency) : ""}</td>
                          <td className="py-1 pl-4 text-xs font-sans" style={{ color: "#5C6660" }}>
                            {Object.entries(l.tags || {}).map(([k, v]) => `${k}: ${v}`).join("  ·  ")}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Reports({ accounts, totals }) {
  /**
   * `groups` is optional — when provided, filters by ACCOUNT_GROUP;
   * otherwise includes all accounts of the given types.
   */
  const sum = (types, groups) =>
    accounts.filter((a) => {
      if (a.currency === "EUR") return false; // EUR reported separately
      if (!types.includes(a.type)) return false;
      if (!groups) return true;
      return groups.includes(ACCOUNT_GROUP[a.code]);
    }).reduce((s, a) => {
      const t = totals[`${a.code}:${a.currency}`] || { debit: 0, credit: 0 };
      return s + (a.type === "revenue" || a.type === "liability" || a.type === "equity" ? t.credit - t.debit : t.debit - t.credit);
    }, 0);

  const revenue = sum(["revenue"]);
  const cogs = sum(["expense"], ["COGS"]);
  const opex = sum(["expense"], ["Operating Expenses"]);
  const netIncome = revenue - cogs - opex;

  const assets = sum(["asset"]);
  const liabilities = sum(["liability"]);
  const equity = sum(["equity"]) + netIncome;

  const Line = ({ label, value, bold }) => (
    <div className="flex justify-between py-1.5" style={{ borderBottom: bold ? "2px solid #1C2B2E" : "1px solid #DBD8CB" }}>
      <span className={bold ? "" : ""} style={{ color: "#1C2B2E" }}>{label}</span>
      <span className="font-mono" style={{ fontVariantNumeric: "tabular-nums", color: value < 0 ? "#7A2E2E" : "#1C2B2E" }}>
        {money(value)}
      </span>
    </div>
  );

  return (
    <div>
      <h2 className="text-2xl mb-6" style={{ fontFamily: "'Source Serif 4', serif", color: "#1C2B2E" }}>
        Reports
      </h2>
      <div className="grid grid-cols-2 gap-10">
        <div>
          <h3 className="text-sm mb-3" style={{ color: "#8A6D3B" }}>Income statement</h3>
          <Line label="Revenue" value={revenue} />
          <Line label="Cost of goods sold" value={-cogs} />
          <Line label="Operating expenses" value={-opex} />
          <Line label="Net income" value={netIncome} bold />
        </div>
        <div>
          <h3 className="text-sm mb-3" style={{ color: "#8A6D3B" }}>Balance sheet check</h3>
          <Line label="Assets" value={assets} />
          <Line label="Liabilities" value={liabilities} />
          <Line label="Equity (incl. net income)" value={equity} />
          <Line label="Assets − (Liabilities + Equity)" value={assets - (liabilities + equity)} bold />
          <p className="text-xs mt-3" style={{ color: "#5C6660" }}>USD only — EUR balances (€25,000 bank + €25,000 equity offset) net to zero separately.</p>
        </div>
      </div>
    </div>
  );
}

function LedgerDashboard() {
  const [tab, setTab] = useState("trial");

  // --- Data fetching ---
  const [trialBalanceRows, setTrialBalanceRows] = useState([]);
  const [events, setEvents] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [fetchError, setFetchError] = useState(null);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const [tbResult, eventsResult] = await Promise.all([
          apiGet("/ledger/trial-balance"),
          apiGet("/ledger/events"),
        ]);

        if (cancelled) return;

        setTrialBalanceRows(tbResult || []);
        setEvents(eventsResult || []);
        setFetchError(null);
      } catch (err) {
        if (!cancelled) setFetchError(err.message);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    }

    load();
    return () => { cancelled = true; };
  }, []);

  // Build accounts array from trial-balance rows (code, name, type, currency).
  // The trial_balance view returns account_type which maps to the `type` field.
  const accounts = useMemo(() => {
    return trialBalanceRows.map((r) => ({
      code: r.code,
      name: r.name,
      type: r.account_type,
      currency: r.currency || "USD",
    }));
  }, [trialBalanceRows]);

  const totals = useTotals(trialBalanceRows);

  // Balanced check is per-currency: each currency must net to zero on its own.
  const byCurrency = {};
  Object.values(totals).forEach((t) => {
    byCurrency[t.currency] = byCurrency[t.currency] || { debit: 0, credit: 0 };
    byCurrency[t.currency].debit += t.debit;
    byCurrency[t.currency].credit += t.credit;
  });
  const balanced = Object.keys(byCurrency).length > 0 && Object.values(byCurrency).every((c) => Math.abs(c.debit - c.credit) < 0.01);

  const tabs = [
    { id: "trial", label: "Trial Balance" },
    { id: "gl", label: "General Ledger" },
    { id: "reports", label: "Reports" },
  ];

  return (
    <div className="min-h-screen w-full flex flex-col" style={{ backgroundColor: "#E8E6DC", fontFamily: "Inter, sans-serif" }}>
      <div className="flex items-center justify-between px-8 py-5" style={{ borderBottom: "1px solid #C9C6B8" }}>
        <div className="flex items-baseline gap-3">
          <span className="text-xl" style={{ fontFamily: "'Source Serif 4', serif", color: "#1C2B2E" }}>
            Pat Ledger
          </span>
          <span className="text-sm" style={{ color: "#5C6660" }}>Q3 2026</span>
        </div>
        <StatusStamp balanced={balanced} />
      </div>

      <div className="flex flex-1">
        <div className="flex flex-col py-6" style={{ borderRight: "1px solid #C9C6B8", minWidth: "160px" }}>
          {tabs.map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className="text-left px-6 py-3 text-sm"
              style={{
                color: tab === t.id ? "#1C2B2E" : "#5C6660",
                backgroundColor: tab === t.id ? "#F2F0E7" : "transparent",
                borderLeft: tab === t.id ? "3px solid #8A6D3B" : "3px solid transparent",
                fontWeight: tab === t.id ? 600 : 400,
              }}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="flex-1 px-10 py-8" style={{ backgroundColor: "#F2F0E7" }}>
          {isLoading && (
            <div className="flex items-center justify-center h-48">
              <span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading ledger data…</span>
            </div>
          )}
          {fetchError && (
            <div className="flex items-center justify-center h-48">
              <span className="text-sm font-mono" style={{ color: "#7A2E2E" }}>Error: {fetchError}</span>
            </div>
          )}
          {!isLoading && !fetchError && tab === "trial" && <TrialBalance accounts={accounts} totals={totals} />}
          {!isLoading && !fetchError && tab === "gl" && <GeneralLedger accounts={accounts} events={events} />}
          {!isLoading && !fetchError && tab === "reports" && <Reports accounts={accounts} totals={totals} />}
        </div>
      </div>
    </div>
  );
}

window.LedgerDashboard = LedgerDashboard;