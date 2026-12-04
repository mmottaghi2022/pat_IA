// import { useState, useMemo, useEffect } from "react"; — CDN: React is global, hooks provided via index.html shim

/* Shared design tokens — same ledger-book language as the accounting dashboard
   Paper #E8E6DC · Surface #F2F0E7 · Ink #1C2B2E · Ink muted #5C6660
   Brass #8A6D3B · Debit red #7A2E2E · Credit green #2E4A3A
   Type: Source Serif 4 (headings) / Inter (UI) / IBM Plex Mono (figures) */

// Points at the server.js backend. The arrays below (ACCOUNTS, RECENT_EVENTS,
// etc.) are now used only as a fallback when the backend isn't reachable —
// each module fetches live data on mount and normalizes it into the same
// shape, so the JSX never has to know which source it came from.
// Same-origin by default: the dashboard is served by the API, and Debug_1 K2/M12
// flagged the hard-coded absolute base (it broke behind any other host and pinned the
// page to one port).
const API_BASE = `${window.location.origin}/api`;

/** Attach the session token and surface a lapsed session as an event, not a blank tab. */
function authHeaders(extra = {}) {
  const token = window.patSession && window.patSession.token;
  return token ? { ...extra, Authorization: `Bearer ${token}` } : extra;
}

function handleUnauthorized(res) {
  if (res.status === 401) {
    window.dispatchEvent(new Event("pat:unauthorized"));
    const err = new Error("session expired");
    err.code = "UNAUTHORIZED";
    throw err;
  }
}

async function apiGet(path, fallback) {
  try {
    const r = await fetch(`${API_BASE}${path}`, { headers: authHeaders() });
    handleUnauthorized(r);
    if (!r.ok) throw new Error("bad response");
    return await r.json();
  } catch (err) {
    if (err && err.code === "UNAUTHORIZED") throw err;
    return fallback;
  }
}

async function apiPost(path, body) {
  const r = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  handleUnauthorized(r);
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || "Request failed");
  return r.json();
}

async function apiDelete(path) {
  const r = await fetch(`${API_BASE}${path}`, { method: "DELETE" });
  if (!r.ok && r.status !== 204) throw new Error("Delete failed");
}

async function apiPatch(path, body) {
  const r = await fetch(`${API_BASE}${path}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || "Request failed");
  return r.json();
}

const money = (n) => (n === 0 || n == null ? "—" : n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

// Currency-aware formatter: EUR amounts carry €, everything else carries $.
// Never sums across currencies — each balance keeps its own symbol.
const FX = { EUR: 1.10 }; // seed rate (€1 = $1.10)
const fmtMoney = (n, currency) => {
  if (n === 0 || n == null) return "—";
  const sym = currency === "EUR" ? "€" : "$";
  const abs = Math.abs(n);
  const s = abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return (n < 0 ? "-" : "") + sym + s;
};

const ACCOUNTS = [
  { code: "1000", name: "Operating Cash", type: "asset" },
  { code: "1200", name: "Raw Materials Inventory", type: "asset" },
  { code: "1220", name: "Finished Goods Inventory", type: "asset" },
  { code: "2000", name: "Trade Payables", type: "liability" },
  { code: "2100", name: "Goods Received, Not Invoiced", type: "liability" },
  { code: "4000", name: "Product Sales", type: "revenue" },
  { code: "5000", name: "COGS — Finished Goods", type: "expense" },
];

// Chart of Accounts hierarchy: type → group → subgroup → account code range.
// An account belongs to a subgroup when its numeric code falls in the range.
const COA_STRUCTURE = [
  {
    type: "asset", label: "Assets", normal_balance: "debit",
    groups: [
      { label: "Current Assets", subgroups: [
        { label: "Cash & Equivalents", range: [1000, 1030] },
        { label: "Accounts Receivable", range: [1100, 1199] },
        { label: "Inventory", range: [1200, 1299] },
      ] },
      { label: "Fixed Assets", subgroups: [
        { label: "Property & Equipment", range: [1500, 1599] },
      ] },
    ],
  },
  {
    type: "liability", label: "Liabilities", normal_balance: "credit",
    groups: [
      { label: "Current Liabilities", subgroups: [
        { label: "Accounts Payable", range: [2000, 2099] },
        { label: "Accrued Liabilities", range: [2100, 2199] },
      ] },
    ],
  },
  {
    type: "equity", label: "Equity", normal_balance: "credit",
    groups: [
      { label: "Equity", subgroups: [
        { label: "Retained Earnings", range: [3000, 3099] },
        { label: "Revaluation Reserve", range: [3900, 3999] },
      ] },
    ],
  },
  {
    type: "revenue", label: "Revenue", normal_balance: "credit",
    groups: [
      { label: "Sales", subgroups: [
        { label: "Product Sales", range: [4000, 4099] },
      ] },
    ],
  },
  {
    type: "expense", label: "Expenses", normal_balance: "debit",
    groups: [
      { label: "COGS", subgroups: [
        { label: "COGS", range: [5000, 5099] },
        { label: "Inventory Adjustments", range: [5100, 5199] },
      ] },
      { label: "Operating Expenses", subgroups: [
        { label: "Warehouse Operations", range: [6000, 6099] },
        { label: "Depreciation", range: [6100, 6199] },
      ] },
      { label: "Other Income/Expense", subgroups: [
        { label: "Net Monetary Gain/Loss", range: [7100, 7199] },
      ] },
    ],
  },
];

const RECENT_EVENTS = [
  { id: "EVT-0093", displayId: "EVT-0093", type: "sale_shipment", ts: "Sep 3, 11:47", amount: 9400, status: "posted" },
  { id: "EVT-0094", displayId: "EVT-0094", type: "payroll_accrual", ts: "Sep 4, 18:00", amount: 3200, status: "posted" },
  { id: "INV-88213", displayId: "INV-88213", type: "vendor_invoice", ts: "Sep 12, 14:02", amount: 8325, status: "pending_hil" },
];

const MOCK_EVENT_LINES = {
  "EVT-0093": [
    { code: "5000", name: "COGS — Finished Goods", debit: 5100, credit: 0, tags: { customer: "Northwind Co", batch: "B-2201" } },
    { code: "1220", name: "Finished Goods Inventory", debit: 0, credit: 5100, tags: { batch: "B-2201" } },
    { code: "1000", name: "Operating Cash", debit: 9400, credit: 0, tags: { customer: "Northwind Co" } },
    { code: "4000", name: "Product Sales", debit: 0, credit: 9400, tags: { customer: "Northwind Co" } },
  ],
  "EVT-0094": [
    { code: "6000", name: "Warehouse Labor & Overhead", debit: 3200, credit: 0, tags: { department: "warehouse" } },
    { code: "1000", name: "Operating Cash", debit: 0, credit: 3200, tags: { department: "warehouse" } },
  ],
  "INV-88213": [
    { code: "2100", name: "Goods Received, Not Invoiced", debit: 8200, credit: 0, tags: { vendor: "Acme Metals" } },
    { code: "2000", name: "Trade Payables", debit: 0, credit: 8200, tags: { vendor: "Acme Metals" } },
  ],
};

const ITEMS = [
  { sku: "STL-2201", name: "Steel Sheet — 2mm", type: "raw", onHand: 340, costingMethod: "fifo_lot" },
  { sku: "PNL-3390", name: "Finished Panel", type: "finished", onHand: 192, costingMethod: "weighted_average" },
];

const BATCHES = [
  { batch: "B-2291", item: "STL-2201", qty: 300, unitCost: 16.65, received: "Sep 8", status: "confirmed" },
  { batch: "B-2244", item: "STL-2201", qty: 40, unitCost: 16.10, received: "Aug 21", status: "confirmed" },
  { batch: "B-2301", item: "PNL-3390", qty: 192, unitCost: 41.20, received: "Sep 17", status: "estimated" },
];

const MOVEMENTS = [
  { id: "MV-9001", type: "issue", context: "production", item: "STL-2201", qty: -200, ts: "Sep 15" },
  { id: "MV-9002", type: "receipt", context: "production", item: "PNL-3390", qty: 192, ts: "Sep 17" },
  { id: "MV-9003", type: "adjustment", context: "production", item: "STL-2201", qty: -8, ts: "Sep 17" },
];

const FOLLOWUPS = [
  { id: "FU-1", task: "verify_new_vendor_bank_details", role: "Accounting", due: "Sep 2", overdue: true, tag: "Acme Metals" },
  { id: "FU-2", task: "match_vendor_invoice", role: "Accounting", due: "Sep 18", overdue: false, tag: "PO-4471" },
  { id: "FU-3", task: "review_price_variance", role: "Accounting", due: "Sep 15", overdue: true, tag: "INV-88213" },
  { id: "FU-4", task: "review_yield_variance", role: "Production", due: "Sep 19", overdue: false, tag: "PROD-2201" },
];

const INITIAL_ORG_NODES = [
  { id: "n1", name: "Alex Morgan", title: "Founder / CEO", department: "Executive", parentId: null },
  { id: "n2", name: "Jane Lee", title: "Head of Finance", department: "Finance", parentId: "n1" },
  { id: "n3", name: "Tom Reyes", title: "Head of Operations", department: "Operations", parentId: "n1" },
  { id: "n4", name: "Priya Nair", title: "Accountant", department: "Finance", parentId: "n2" },
  { id: "n5", name: "Sam Okafor", title: "Warehouse Supervisor", department: "Operations", parentId: "n3" },
  { id: "n6", name: "Lee Park", title: "Production Supervisor", department: "Operations", parentId: "n3" },
];

const INITIAL_PARTIES = [
  { id: "p1", type: "vendor", name: "Acme Metals", taxId: "US-84-1122334", terms: 30, currency: "USD" },
  { id: "p2", type: "vendor", name: "Northgate Packaging", taxId: "US-91-7723410", terms: 15, currency: "USD" },
  { id: "p3", type: "customer", name: "Northwind Co", taxId: "US-52-9981120", terms: 45, currency: "USD" },
  { id: "p4", type: "customer", name: "Delta Fabrication", taxId: "US-33-4471002", terms: 30, currency: "USD" },
];

const PAT_THREAD = [
  { from: "jane@company.com", text: "Requesting a new PO for 500 units of 2mm steel sheet from Acme Metals, usual terms.", role: "human" },
  { from: "Pat", text: "Recognized: Purchase Requisition. I've matched this to your standard purchasing procedure (last used 14 times). Drafting a PO at the last confirmed unit price ($16.40) — confirm before I send to Acme Metals?", role: "pat" },
  { from: "jane@company.com", text: "Yes, go ahead.", role: "human" },
  { from: "Pat", text: "PO-4472 sent to Acme Metals. I'll flag this thread again once goods arrive or the invoice lands — no action needed from you until then.", role: "pat" },
];

function NavIcon({ id }) {
  const paths = {
    ledger: "M4 4h16v4H4zM4 10h16v10H4z",
    warehouse: "M3 10l9-6 9 6v10H3z",
    documents: "M7 3h7l5 5v13H7zM14 3v5h5M9 12h6M9 16h6",
    followups: "M5 4h14v16H5zM8 9h8M8 13h5",
    pat: "M4 5h16v11H8l-4 4z",
    jurisdiction: "M12 3l8 4v5c0 4-3.4 7.4-8 9-4.6-1.6-8-5-8-9V7z",
    people: "M9 11a4 4 0 100-8 4 4 0 000 8zM2 21c0-3.9 3.1-7 7-7s7 3.1 7 7M17 11a3 3 0 100-6M22 21c0-2.8-1.6-5.2-4-6.3",
    orgchart: "M12 3v5M6 8h12M6 8v4h5M18 8v4h-5M6 12v3h4M18 12v3h-4M8 15h2v3H8zM14 15h2v3h-2z",
    parties: "M8 11a3 3 0 100-6 3 3 0 000 6zM16 11a3 3 0 100-6 3 3 0 000 6zM3 19c0-3 2.5-5 5-5s5 2 5 5M13 19c0-2.5 2-4.5 4.5-4.5S22 16.5 22 19",
    workflows: "M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4",
    treasury: "M4 10h16M4 14h16M9 18h6M4 6h16",
    bom: "M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z",
    pending: "M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2",
    amendments: "M12 4v16M4 8l8-4 8 4M4 16l8 4 8-4",
    approvals: "M9 12l2 2 4-4M12 3l7 4v10l-7 4-7-4V7l7-4z",
    coa: "M4 5h16M4 12h16M4 19h10",
    whstructure: "M3 21h18M5 21V8l7-4 7 4v13M9 21v-5h6v5",
  };
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d={paths[id]} />
    </svg>
  );
}

function Section({ title, subtitle, children }) {
  return (
    <div>
      <h2 className="text-2xl mb-1" style={{ fontFamily: "'Source Serif 4', serif", color: "#1C2B2E" }}>{title}</h2>
      {subtitle && <p className="text-sm mb-6" style={{ color: "#5C6660" }}>{subtitle}</p>}
      {children}
    </div>
  );
}

function LedgerModule() {
  const [balances, setBalances] = useState(ACCOUNTS.map((a) => ({ code: a.code, name: a.name, currency: "USD", amount: null })));
  const [events, setEvents] = useState(RECENT_EVENTS);
  const [isLive, setIsLive] = useState(false);
  const [open, setOpen] = useState(new Set());
  const [linesCache, setLinesCache] = useState({});
  const [isLoading, setIsLoading] = useState(true);
  const [fetchError, setFetchError] = useState(null);

  useEffect(() => {
    setIsLoading(true);
    setFetchError(null);
    Promise.all([
      apiGet("/ledger/trial-balance", null),
      apiGet("/ledger/events", null),
    ]).then(([tb, evts]) => {
      if (tb) {
        setIsLive(true);
        setBalances(tb.map((r) => ({ code: r.code, name: r.name, currency: r.currency || "USD", amount: Number(r.net_debit_balance) })));
      }
      if (evts) {
        setEvents(evts.map((r) => ({
          id: r.event_id,
          displayId: r.event_id.slice(0, 8),
          type: r.event_type,
          ts: new Date(r.event_timestamp).toLocaleString(),
          amount: Number(r.amount),
          currency: r.currency || "USD",
          status: r.status,
        })));
      }
    }).catch((err) => {
      setFetchError(err.message);
    }).finally(() => {
      setIsLoading(false);
    });
  }, []);

  const toggle = async (ev) => {
    setOpen((prev) => {
      const next = new Set(prev);
      next.has(ev.id) ? next.delete(ev.id) : next.add(ev.id);
      return next;
    });
    if (linesCache[ev.id]) return;
    const rows = await apiGet(`/ledger/events/${ev.id}/entries`, null);
    if (rows && rows.length) {
      setLinesCache((prev) => ({ ...prev, [ev.id]: rows.map((r) => ({ code: r.code, name: r.name, debit: Number(r.debit_amount), credit: Number(r.credit_amount), tags: r.tags })) }));
    } else if (MOCK_EVENT_LINES[ev.displayId]) {
      setLinesCache((prev) => ({ ...prev, [ev.id]: MOCK_EVENT_LINES[ev.displayId] }));
    }
  };

  if (isLoading) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading ledger data…</span></div>;
  }
  if (fetchError) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#7A2E2E" }}>Error: {fetchError}</span></div>;
  }
  return (
    <Section title="Ledger" subtitle={isLive ? "Live balances and the most recent posted activity — click an event to see its lines" : "Demo data — backend not reachable, showing sample values"}>
      <div className="grid grid-cols-2 gap-10">
        <div>
          <h3 className="text-sm mb-3" style={{ color: "#8A6D3B" }}>Account balances</h3>
          <table className="w-full text-sm font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
            <tbody>
              {balances.map((a) => (
                <tr key={a.code + "-" + a.currency} style={{ borderBottom: "1px solid #DBD8CB" }}>
                  <td className="py-2" style={{ color: "#8A6D3B" }}>{a.code}</td>
                  <td className="py-2 font-sans" style={{ color: "#1C2B2E" }}>{a.name}{a.currency !== "USD" ? <span className="text-xs ml-1" style={{ color: "#5C6660" }}>{a.currency}</span> : null}</td>
                  <td className="py-2 text-right" style={{ color: "#1C2B2E" }}>{fmtMoney(a.amount, a.currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div>
          <h3 className="text-sm mb-3" style={{ color: "#8A6D3B" }}>Recent events</h3>
          {events.map((e) => {
            const isOpen = open.has(e.id);
            const lines = linesCache[e.id];
            return (
              <div key={e.id} style={{ borderBottom: "1px solid #DBD8CB" }}>
                <button onClick={() => toggle(e)} className="w-full flex items-center justify-between py-2 text-sm text-left">
                  <div>
                    <span className="font-mono mr-3" style={{ color: "#8A6D3B" }}>{e.displayId}</span>
                    <span style={{ color: "#1C2B2E" }}>{e.type.replaceAll("_", " ")}</span>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="text-xs" style={{ color: "#5C6660" }}>{e.ts}</span>
                    <span className="font-mono" style={{ fontVariantNumeric: "tabular-nums", color: "#1C2B2E" }}>{fmtMoney(e.amount, e.currency)}</span>
                    <span className="text-xs px-2 py-0.5 rounded-sm font-mono" style={{
                      color: e.status === "posted" ? "#2E4A3A" : "#8A6D3B",
                      backgroundColor: e.status === "posted" ? "#EAEFE9" : "#F1E9DA",
                    }}>{e.status}</span>
                    <span style={{ color: "#5C6660" }}>{isOpen ? "−" : "+"}</span>
                  </div>
                </button>
                {isOpen && (
                  <table className="w-full text-xs mb-3 font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
                    <tbody>
                      {(lines || []).map((l, i) => (
                        <tr key={i}>
                          <td className="py-1 pl-4" style={{ color: "#8A6D3B" }}>{l.code}</td>
                          <td className="py-1 font-sans" style={{ color: "#1C2B2E" }}>{l.name}</td>
                          <td className="py-1 text-right w-20">{l.debit ? money(l.debit) : ""}</td>
                          <td className="py-1 text-right w-20">{l.credit ? money(l.credit) : ""}</td>
                          <td className="py-1 pl-3 font-sans" style={{ color: "#5C6660" }}>
                            {Object.entries(l.tags || {}).map(([k, v]) => `${k}: ${v}`).join("  ·  ")}
                          </td>
                        </tr>
                      ))}
                      {!lines && <tr><td className="py-1 pl-4 font-sans" style={{ color: "#5C6660" }}>Loading lines…</td></tr>}
                    </tbody>
                  </table>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </Section>
  );
}

function WarehouseModule() {
  const [itemRows, setItemRows] = useState(null);
  const [batchRows, setBatchRows] = useState(null);
  const [moveRows, setMoveRows] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [fetchError, setFetchError] = useState(null);

  useEffect(() => {
    setIsLoading(true);
    setFetchError(null);
    Promise.all([
      apiGet("/warehouse/items", null),
      apiGet("/warehouse/batches", null),
      apiGet("/warehouse/movements", null),
    ]).then(([items, batches, movements]) => {
      setItemRows(items);
      setBatchRows(batches);
      setMoveRows(movements);
    }).catch((err) => {
      setFetchError(err.message);
    }).finally(() => {
      setIsLoading(false);
    });
  }, []);

  const skuFor = (itemId) => itemRows?.find((i) => i.item_id === itemId)?.sku || itemId?.slice(0, 8);

  const items = useMemo(() => {
    if (!itemRows || !batchRows) return ITEMS;
    return itemRows.map((i) => ({
      sku: i.sku,
      name: i.description,
      onHand: batchRows.filter((b) => b.item_id === i.item_id).reduce((s, b) => s + Number(b.quantity_remaining), 0),
    }));
  }, [itemRows, batchRows]);

  const batches = useMemo(() => {
    if (!batchRows) return BATCHES;
    return batchRows.map((b) => ({
      batch: b.batch_id.slice(0, 8),
      item: skuFor(b.item_id),
      qty: Number(b.quantity_remaining),
      unitCost: Number(b.unit_cost),
      received: new Date(b.received_date).toLocaleDateString(),
      status: "confirmed", // pricing_status isn't persisted separately yet — see design doc Section 3
    }));
  }, [batchRows, itemRows]);

  const movements = useMemo(() => {
    if (!moveRows) return MOVEMENTS;
    return moveRows.map((m) => ({
      id: m.movement_id.slice(0, 8),
      type: m.movement_type,
      context: m.tags?.context || "—",
      item: skuFor(m.item_id),
      qty: m.movement_type === "issue" || m.movement_type === "adjustment" ? -Number(m.quantity) : Number(m.quantity),
      ts: new Date(m.movement_timestamp).toLocaleDateString(),
    }));
  }, [moveRows, itemRows]);

  if (isLoading && !itemRows) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading warehouse data…</span></div>;
  }
  if (fetchError) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#7A2E2E" }}>Error: {fetchError}</span></div>;
  }
  return (
    <Section
      title="Warehouse"
      subtitle={
        itemRows && batchRows
          ? "Items, batches, and recent stock movements"
          : "Demo data — backend not reachable, showing sample values"
      }
    >
      <div className="grid grid-cols-2 gap-10">
        <div>
          <h3 className="text-sm mb-3" style={{ color: "#8A6D3B" }}>Items on hand</h3>
          <table className="w-full text-sm">
            <thead>
              <tr style={{ borderBottom: "1px solid #C9C6B8" }}>
                <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>SKU</th>
                <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Name</th>
                <th className="text-right py-2 font-normal text-xs" style={{ color: "#5C6660" }}>On hand</th>
              </tr>
            </thead>
            <tbody className="font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
              {items.map((i) => (
                <tr key={i.sku} style={{ borderBottom: "1px solid #DBD8CB" }}>
                  <td className="py-2" style={{ color: "#8A6D3B" }}>{i.sku}</td>
                  <td className="py-2 font-sans" style={{ color: "#1C2B2E" }}>{i.name}</td>
                  <td className="py-2 text-right" style={{ color: "#1C2B2E" }}>{i.onHand}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <h3 className="text-sm mb-3 mt-8" style={{ color: "#8A6D3B" }}>Batches</h3>
          <table className="w-full text-sm">
            <tbody className="font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
              {batches.map((b) => (
                <tr key={b.batch} style={{ borderBottom: "1px solid #DBD8CB" }}>
                  <td className="py-2" style={{ color: "#8A6D3B" }}>{b.batch}</td>
                  <td className="py-2 font-sans" style={{ color: "#1C2B2E" }}>{b.item}</td>
                  <td className="py-2 text-right">{b.qty} @ {money(b.unitCost)}</td>
                  <td className="py-2 pl-3">
                    <span className="text-xs px-2 py-0.5 rounded-sm" style={{
                      color: b.status === "confirmed" ? "#2E4A3A" : "#8A6D3B",
                      backgroundColor: b.status === "confirmed" ? "#EAEFE9" : "#F1E9DA",
                    }}>{b.status}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div>
          <h3 className="text-sm mb-3" style={{ color: "#8A6D3B" }}>Recent movements</h3>
          {movements.map((m) => (
            <div key={m.id} className="flex items-center justify-between py-2 text-sm" style={{ borderBottom: "1px solid #DBD8CB" }}>
              <div>
                <span className="font-mono mr-3" style={{ color: "#8A6D3B" }}>{m.id}</span>
                <span style={{ color: "#1C2B2E" }}>{m.type} · {m.context}</span>
              </div>
              <div className="flex items-center gap-3">
                <span className="text-xs" style={{ color: "#5C6660" }}>{m.ts}</span>
                <span className="font-mono text-sm" style={{ fontVariantNumeric: "tabular-nums", color: m.qty < 0 ? "#7A2E2E" : "#2E4A3A" }}>
                  {m.qty > 0 ? `+${m.qty}` : m.qty}
                </span>
              </div>
            </div>
          ))}
        </div>
      </div>
    </Section>
  );
}

function FollowupsModule() {
  const [followups, setFollowups] = useState(FOLLOWUPS);
  const [isLoading, setIsLoading] = useState(true);
  const [fetchError, setFetchError] = useState(null);

  useEffect(() => {
    setIsLoading(true);
    setFetchError(null);
    apiGet("/followups?status=open", null)
      .then((rows) => {
        if (!rows) return;
        const today = new Date();
        setFollowups(rows.map((f) => ({
          id: f.followup_id.slice(0, 8),
          task: f.task_type,
          role: f.assigned_role,
          due: f.due_date ? new Date(f.due_date).toLocaleDateString() : "—",
          overdue: f.due_date ? new Date(f.due_date) < today : false,
          tag: f.tags?.vendor || f.tags?.warehouse || f.source_operation_type,
        })));
      })
      .catch((err) => setFetchError(err.message))
      .finally(() => setIsLoading(false));
  }, []);

  if (isLoading) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading followups…</span></div>;
  }
  if (fetchError) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#7A2E2E" }}>Error: {fetchError}</span></div>;
  }
  return (
    <Section title="Followups" subtitle="Exceptions surfaced from the workflow — everything else posted automatically">
      <table className="w-full text-sm">
        <thead>
          <tr style={{ borderBottom: "1px solid #C9C6B8" }}>
            <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Task</th>
            <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Assigned to</th>
            <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Related to</th>
            <th className="text-right py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Due</th>
          </tr>
        </thead>
        <tbody>
          {followups.map((f) => (
            <tr key={f.id} style={{ borderBottom: "1px solid #DBD8CB" }}>
              <td className="py-3" style={{ color: "#1C2B2E" }}>{f.task.replaceAll("_", " ")}</td>
              <td className="py-3 text-sm" style={{ color: "#5C6660" }}>{f.role}</td>
              <td className="py-3 font-mono text-sm" style={{ color: "#8A6D3B" }}>{f.tag}</td>
              <td className="py-3 text-right font-mono text-sm" style={{ color: f.overdue ? "#7A2E2E" : "#5C6660" }}>
                {f.due}{f.overdue ? " · overdue" : ""}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>
  );
}

function DocumentsModule() {
  const [rows, setRows] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [fetchError, setFetchError] = useState(null);

  useEffect(() => {
    setIsLoading(true);
    setFetchError(null);
    Promise.all([
      apiGet("/documents", null),
      apiGet("/warehouse/movements", null),
    ]).then(([docs, moves]) => {
      const ops = [];
      (docs || []).forEach((d) => {
        const p = d.payload || {};
        ops.push({
          id: d.operation_id,
          type: d.operation_type,
          direction: d.direction || p.direction || null,
          party: d.party_name || p.party_name || p.vendor || p.customer || null,
          item: p.item || p.item_name || null,
          amount: p.total_amount ?? p.amount ?? null,
          ts: d.created_at,
          status: d.status,
          ref: p.source_ref || null,
        });
      });
      (moves || []).forEach((m) => {
        ops.push({
          id: m.movement_id,
          type: "stock_movement",
          direction: m.movement_type,
          party: m.tags?.vendor || null,
          item: m.item_name || m.sku || null,
          qty: Number(m.quantity),
          amount: null,
          ts: m.movement_timestamp,
          status: "posted",
          ref: m.source_ref || null,
        });
      });
      ops.sort((a, b) => new Date(b.ts) - new Date(a.ts));
      setRows(ops);
    }).catch((err) => setFetchError(err.message)).finally(() => setIsLoading(false));
  }, []);

  if (isLoading) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading documents…</span></div>;
  }
  if (fetchError) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#7A2E2E" }}>Error: {fetchError}</span></div>;
  }
  return (
    <Section title="Documents" subtitle="The order → receipt → invoice → payment chain, merged with the ledger postings each step produced">
      <table className="w-full text-sm">
        <thead>
          <tr style={{ borderBottom: "1px solid #C9C6B8" }}>
            <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Type</th>
            <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Direction</th>
            <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Party</th>
            <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Item</th>
            <th className="text-right py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Amount</th>
            <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Status</th>
            <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Ref</th>
          </tr>
        </thead>
        <tbody>
          {(rows || []).map((r) => (
            <tr key={r.id} style={{ borderBottom: "1px solid #DBD8CB" }}>
              <td className="py-3" style={{ color: "#1C2B2E" }}>
                {r.type.replaceAll("_", " ")}
                {r.type === "proforma_invoice" && <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded-sm font-mono" style={{ color: "#8A6D3B", backgroundColor: "#F1E9DA" }}>non-posting</span>}
              </td>
              <td className="py-3 text-sm" style={{ color: "#5C6660" }}>{r.direction || "—"}</td>
              <td className="py-3 text-sm" style={{ color: "#5C6660" }}>{r.party || "—"}</td>
              <td className="py-3 text-sm" style={{ color: "#5C6660" }}>{r.item || (r.qty ? `${r.qty} units` : "—")}</td>
              <td className="py-3 text-right font-mono" style={{ fontVariantNumeric: "tabular-nums", color: "#1C2B2E" }}>{r.amount != null ? money(Number(r.amount)) : "—"}</td>
              <td className="py-3">
                <span className="text-xs px-2 py-0.5 rounded-sm font-mono" style={{
                  color: r.status === "posted" ? "#2E4A3A" : "#8A6D3B",
                  backgroundColor: r.status === "posted" ? "#EAEFE9" : "#F1E9DA",
                }}>{r.status}</span>
              </td>
              <td className="py-3 font-mono text-xs" style={{ color: "#8A6D3B" }}>{r.ref || r.id.slice(0, 8)}</td>
            </tr>
          ))}
          {!rows || rows.length === 0 ? (
            <tr><td colSpan={7} className="py-6 text-center font-mono text-sm" style={{ color: "#5C6660" }}>No documents yet — post an order or record an invoice to see the chain here</td></tr>
          ) : null}
        </tbody>
      </table>
    </Section>
  );
}

function OrgNodeRow({ node, byParent, level, onDelete, hasChildren }) {
  const children = byParent[node.id] || [];
  return (
    <div>
      <div
        className="flex items-center justify-between py-2 pr-2 text-sm group"
        style={{ paddingLeft: `${level * 28 + 8}px`, borderBottom: "1px solid #DBD8CB" }}
      >
        <div className="flex items-baseline gap-3">
          <span style={{ color: "#1C2B2E" }}>{node.name}</span>
          <span className="text-xs" style={{ color: "#8A6D3B" }}>{node.title}</span>
          <span className="text-xs" style={{ color: "#5C6660" }}>{node.department}</span>
        </div>
        <button
          onClick={() => onDelete(node.id)}
          disabled={hasChildren}
          title={hasChildren ? "Reassign or remove reports first" : "Remove"}
          className="text-xs opacity-0 group-hover:opacity-100"
          style={{ color: hasChildren ? "#C9C6B8" : "#7A2E2E", cursor: hasChildren ? "not-allowed" : "pointer" }}
        >
          remove
        </button>
      </div>
      {children.map((c) => (
        <OrgNodeRow key={c.id} node={c} byParent={byParent} level={level + 1} onDelete={onDelete} hasChildren={(byParent[c.id] || []).length > 0} />
      ))}
    </div>
  );
}

function OrgChartModule() {
  const [nodes, setNodes] = useState(INITIAL_ORG_NODES);
  const [form, setForm] = useState({ name: "", title: "", department: "", parentId: "" });
  const [error, setError] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [fetchError, setFetchError] = useState(null);

  useEffect(() => {
    setIsLoading(true);
    setFetchError(null);
    apiGet("/org-nodes", null)
      .then((rows) => {
        if (rows && rows.length) {
          setNodes(rows.map((n) => ({ id: n.node_id, name: n.name, title: n.title, department: n.department, parentId: n.parent_id })));
        } else {
          // DB is empty — seed the initial org chart into the backend.
          // Post in dependency order so parent_id references resolve correctly.
          const idMap = {};
          const order = [
            INITIAL_ORG_NODES.filter(n => !n.parentId),              // level 0: root
            INITIAL_ORG_NODES.filter(n => ["n2","n3"].includes(n.id)), // level 1
            INITIAL_ORG_NODES.filter(n => ["n4","n5","n6"].includes(n.id)), // level 2
          ];
          function seedLevel(level) {
            if (!level.length) return Promise.resolve();
            return Promise.all(level.map(n =>
              apiPost("/org-nodes", {
                name: n.name, title: n.title, department: n.department,
                parent_id: n.parentId ? idMap[n.parentId] : null
              }).then(created => { idMap[n.id] = created.node_id; })
            )).then(() => seedLevel(order.shift()));
          }
          return seedLevel(order.shift()).then(() =>
            apiGet("/org-nodes", null)
          ).then((rows) => {
            if (rows && rows.length) {
              setNodes(rows.map((n) => ({ id: n.node_id, name: n.name, title: n.title, department: n.department, parentId: n.parent_id })));
            }
          });
        }
      })
      .catch((err) => setFetchError(err.message))
      .finally(() => setIsLoading(false));
  }, []);

  const byParent = useMemo(() => {
    const map = {};
    nodes.forEach((n) => {
      const key = n.parentId || "root";
      map[key] = map[key] || [];
      map[key].push(n);
    });
    return map;
  }, [nodes]);

  const addNode = async () => {
    if (!form.name || !form.title) return;
    try {
      const created = await apiPost("/org-nodes", { name: form.name, title: form.title, department: form.department || "Unassigned", parent_id: form.parentId || null });
      setNodes([...nodes, { id: created.node_id, name: created.name, title: created.title, department: created.department, parentId: created.parent_id }]);
    } catch {
      // Backend not reachable — fall back to local-only so the chart is still usable offline.
      const id = "n" + (nodes.length + 1) + "-" + Date.now().toString(36);
      setNodes([...nodes, { id, name: form.name, title: form.title, department: form.department || "Unassigned", parentId: form.parentId || null }]);
    }
    setForm({ name: "", title: "", department: "", parentId: "" });
  };

  const removeNode = async (id) => {
    if ((byParent[id] || []).length > 0) return;
    try {
      await apiDelete(`/org-nodes/${id}`);
    } catch { /* fall through and remove locally regardless */ }
    setNodes(nodes.filter((n) => n.id !== id));
    setError(null);
  };

  const roots = byParent["root"] || [];

  if (isLoading) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading org chart…</span></div>;
  }
  if (fetchError) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#7A2E2E" }}>Error: {fetchError}</span></div>;
  }
  return (
    <Section title="Organizational chart" subtitle="Reporting lines — used by Pat to route approvals and followups">
      <div className="grid grid-cols-3 gap-10">
        <div className="col-span-2">
          {error && <p className="text-sm mb-2" style={{ color: "#7A2E2E" }}>{error}</p>}
          {roots.map((r) => (
            <OrgNodeRow key={r.id} node={r} byParent={byParent} level={0} onDelete={removeNode} hasChildren={(byParent[r.id] || []).length > 0} />
          ))}
        </div>
        <div>
          <h3 className="text-sm mb-3" style={{ color: "#8A6D3B" }}>Add a person</h3>
          <div className="flex flex-col gap-2">
            <input placeholder="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })}
              className="px-3 py-2 text-sm border" style={{ borderColor: "#C9C6B8", backgroundColor: "#fff", color: "#1C2B2E" }} />
            <input placeholder="Title" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })}
              className="px-3 py-2 text-sm border" style={{ borderColor: "#C9C6B8", backgroundColor: "#fff", color: "#1C2B2E" }} />
            <input placeholder="Department" value={form.department} onChange={(e) => setForm({ ...form, department: e.target.value })}
              className="px-3 py-2 text-sm border" style={{ borderColor: "#C9C6B8", backgroundColor: "#fff", color: "#1C2B2E" }} />
            <select value={form.parentId} onChange={(e) => setForm({ ...form, parentId: e.target.value })}
              className="px-3 py-2 text-sm border" style={{ borderColor: "#C9C6B8", backgroundColor: "#fff", color: "#1C2B2E" }}>
              <option value="">Reports to (top level)</option>
              {nodes.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
            </select>
            <button onClick={addNode} className="px-3 py-2 text-sm mt-1"
              style={{ backgroundColor: "#1C2B2E", color: "#F2F0E7" }}>
              Add to chart
            </button>
          </div>
        </div>
      </div>
    </Section>
  );
}


// ============================================================================
// Jurisdiction — "on which basis are we working?"
//
// Three bases: US, EU, ES. The platform supports all three; exactly one is active. The panel
// does not only store a choice: it shows what the choice obliges, and — for a basis whose
// national layer is not modelled — exactly which obligations are owed but cannot be resolved
// to a law. That list is the difference between an EU-only model and this one.
// ============================================================================
function JurisdictionModule() {
  const [state, setState] = useState(null);
  const [history, setHistory] = useState([]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [selected, setSelected] = useState("");

  const load = () => {
    apiGet("/settings/jurisdiction", null)
      .then((data) => {
        setState(data);
        if (data?.basis) setSelected(data.basis);
      })
      .catch((err) => setError(err.message));
    apiGet("/settings/jurisdiction/history", null)
      .then((data) => setHistory(data?.history || []))
      .catch(() => {});
  };

  useEffect(load, []);

  const apply = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`${API_BASE}/settings/jurisdiction`, {
        method: "PUT",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ basis: selected, reason }),
      });
      handleUnauthorized(r);
      const body = await r.json();
      if (!r.ok) throw new Error(body.error || "could not set the basis");
      setReason("");
      load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  if (!state) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading jurisdiction…</span></div>;
  }

  const options = state.options || [];
  const current = options.find((o) => o.code === state.basis);

  return (
    <Section
      title="Jurisdiction"
      subtitle="The basis this organisation works on. It decides which accounting and audit obligations the platform reports — US, EU and Spain are all supported, and Spain is not a subset of the EU."
    >
      {!state.configured && (
        <div className="mb-6 px-4 py-3 text-sm" style={{ border: "1px solid #8A6D3B", backgroundColor: "#F6F1E4", color: "#5A4A22" }}>
          No basis has been chosen yet. The platform will not report what this organisation owes until one is set.
        </div>
      )}

      <div className="grid grid-cols-3 gap-6 mb-8">
        {options.map((option) => {
          const active = state.basis === option.code;
          const isSelected = selected === option.code;
          return (
            <button
              key={option.code}
              onClick={() => setSelected(option.code)}
              className="text-left p-4"
              style={{
                border: isSelected ? "2px solid #1C2B2E" : "1px solid #C9C6B8",
                backgroundColor: active ? "#F6F1E4" : "#fff",
              }}
            >
              <div className="flex items-baseline justify-between">
                <span className="text-sm font-semibold" style={{ color: "#1C2B2E" }}>{option.label}</span>
                <span className="text-xs font-mono" style={{ color: "#8A6D3B" }}>{option.code}</span>
              </div>
              <div className="text-xs font-mono mt-1" style={{ color: "#5C6660" }}>{option.tags.join(" · ")}</div>
              <div className="text-xs mt-3" style={{ color: "#1C2B2E" }}>{option.frameworks.accounting}</div>
              <div className="text-xs mt-1" style={{ color: "#5C6660" }}>{option.frameworks.audit}</div>
              <div className="text-xs font-mono mt-3" style={{ color: "#5C6660" }}>
                {option.coverage.applicable} applicable · {option.coverage.unresolved} unresolvable
              </div>
              {active && <div className="text-xs mt-2" style={{ color: "#3F6B45" }}>← current basis</div>}
            </button>
          );
        })}
      </div>

      <div className="grid grid-cols-3 gap-10">
        <div className="col-span-1">
          <div className="text-xs mb-2" style={{ color: "#5C6660" }}>Record a change</div>
          <textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={3}
            placeholder="Why this basis? (required — it decides what the company owes)"
            className="w-full text-sm p-2 mb-3"
            style={{ border: "1px solid #C9C6B8", backgroundColor: "#fff" }}
          />
          <button
            onClick={apply}
            disabled={busy || !selected || reason.trim().length < 8}
            className="px-4 py-2 text-sm rounded-sm"
            style={{
              backgroundColor: busy || !selected || reason.trim().length < 8 ? "#C9C6B8" : "#1C2B2E",
              color: "#fff",
              cursor: busy ? "default" : "pointer",
            }}
          >
            {busy ? "Saving…" : "Set basis"}
          </button>
          {error && <div className="text-xs mt-3" style={{ color: "#7A2E2E" }}>{error}</div>}

          {history.length > 0 && (
            <div className="mt-8">
              <div className="text-xs mb-2" style={{ color: "#5C6660" }}>History (append-only)</div>
              <table className="w-full text-xs font-mono">
                <tbody>
                  {history.map((entry) => (
                    <tr key={entry.version} style={{ borderBottom: "1px solid #DBD8CB" }}>
                      <td className="py-1" style={{ color: "#5C6660" }}>v{entry.version}</td>
                      <td className="py-1">{entry.previousBasis ? `${entry.previousBasis} → ` : ""}{entry.basis}</td>
                      <td className="py-1" style={{ color: "#5C6660" }}>{entry.changedBy}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="col-span-2">
          {state.configured ? (
            <>
              <div className="flex items-baseline justify-between mb-3">
                <div className="text-sm" style={{ color: "#1C2B2E" }}>
                  Obligations under <span className="font-semibold">{current?.label || state.label}</span>
                </div>
                <div className="text-xs font-mono" style={{ color: "#5C6660" }}>
                  {state.coverage.applicable} applicable of {state.coverage.register} · version {state.version}
                </div>
              </div>

              {state.nationalInstrumentModelled === false && (
                <div className="mb-4 px-3 py-2 text-xs" style={{ border: "1px solid #8A6D3B", backgroundColor: "#F6F1E4", color: "#5A4A22" }}>
                  This basis does not model the member state's national instruments. {state.coverage.unresolved} obligation(s)
                  below are owed and cannot be resolved to a law — the platform says so instead of applying Spain's law by default.
                </div>
              )}

              <table className="w-full text-xs">
                <thead>
                  <tr style={{ borderBottom: "1px solid #C9C6B8" }}>
                    <th className="text-left py-2 font-normal" style={{ color: "#5C6660" }}>Obligation</th>
                    <th className="text-left py-2 font-normal" style={{ color: "#5C6660" }}>Jurisdiction</th>
                    <th className="text-left py-2 font-normal" style={{ color: "#5C6660" }}>Outcome</th>
                  </tr>
                </thead>
                <tbody>
                  {(state.unresolved || []).map((row) => (
                    <tr key={row.id} style={{ borderBottom: "1px solid #DBD8CB" }}>
                      <td className="py-1.5" style={{ color: "#1C2B2E" }}>
                        {row.title}
                        <div className="font-mono" style={{ color: "#8A8F89", fontSize: 10 }}>{row.id}</div>
                      </td>
                      <td className="py-1.5 font-mono" style={{ color: "#5C6660" }}>{row.jurisdiction}</td>
                      <td className="py-1.5 font-mono" style={{ color: "#7A2E2E" }}>{row.outcome}</td>
                    </tr>
                  ))}
                  {(state.unresolved || []).length === 0 && (
                    <tr><td colSpan={3} className="py-3 text-xs" style={{ color: "#3F6B45" }}>Every applicable obligation resolves to an instrument this basis models.</td></tr>
                  )}
                </tbody>
              </table>
            </>
          ) : (
            <div className="text-sm" style={{ color: "#5C6660" }}>
              Choose a basis to see what it obliges. The register holds {options[0]?.coverage ? "the annotated accounting and audit documents" : ""} —
              including the Spanish-only ones (DA 11ª declaration, legalización, depósito de cuentas, Verifactu, SII) that an EU-only model would miss.
            </div>
          )}
        </div>
      </div>
    </Section>
  );
}

function PartiesModule() {
  const [parties, setParties] = useState(INITIAL_PARTIES);
  const [tab, setTab] = useState("vendor");
  const [form, setForm] = useState({ name: "", taxId: "", terms: 30, currency: "USD" });
  const [isLoading, setIsLoading] = useState(true);
  const [fetchError, setFetchError] = useState(null);

  useEffect(() => {
    setIsLoading(true);
    setFetchError(null);
    apiGet(`/parties?type=${tab}`, null)
      .then((rows) => {
        if (!rows) return;
        setParties((prev) => [
          ...prev.filter((p) => p.type !== tab),
          ...rows.map((p) => ({ id: p.party_id, type: p.party_type, name: p.name, taxId: p.tax_id, terms: p.payment_terms_days, currency: p.default_currency })),
        ]);
      })
      .catch((err) => setFetchError(err.message))
      .finally(() => setIsLoading(false));
  }, [tab]);

  const addParty = async () => {
    if (!form.name) return;
    try {
      const created = await apiPost("/parties", { party_type: tab, name: form.name, tax_id: form.taxId, payment_terms_days: Number(form.terms) || 30, default_currency: form.currency });
      setParties((prev) => [...prev, { id: created.party_id, type: created.party_type, name: created.name, taxId: created.tax_id, terms: created.payment_terms_days, currency: created.default_currency }]);
    } catch {
      const id = "p" + (parties.length + 1) + "-" + Date.now().toString(36);
      setParties((prev) => [...prev, { id, type: tab, name: form.name, taxId: form.taxId, terms: Number(form.terms) || 30, currency: form.currency }]);
    }
    setForm({ name: "", taxId: "", terms: 30, currency: "USD" });
  };

  const filtered = parties.filter((p) => p.type === tab);

  if (isLoading) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading parties…</span></div>;
  }
  if (fetchError) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#7A2E2E" }}>Error: {fetchError}</span></div>;
  }
  return (
    <Section title="Vendors & customers" subtitle="Party master data — referenced by every order, invoice, and payment">
      <div className="flex gap-1 mb-6">
        {["vendor", "customer"].map((t) => (
          <button key={t} onClick={() => setTab(t)} className="px-4 py-2 text-sm capitalize"
            style={{
              color: tab === t ? "#1C2B2E" : "#5C6660",
              backgroundColor: tab === t ? "#fff" : "transparent",
              border: "1px solid #C9C6B8",
              borderBottom: tab === t ? "1px solid #fff" : "1px solid #C9C6B8",
            }}>
            {t}s
          </button>
        ))}
      </div>
      <div className="grid grid-cols-3 gap-10">
        <div className="col-span-2">
          <table className="w-full text-sm">
            <thead>
              <tr style={{ borderBottom: "1px solid #C9C6B8" }}>
                <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Name</th>
                <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Tax ID</th>
                <th className="text-right py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Terms</th>
                <th className="text-right py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Currency</th>
              </tr>
            </thead>
            <tbody className="font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
              {filtered.map((p) => (
                <tr key={p.id} style={{ borderBottom: "1px solid #DBD8CB" }}>
                  <td className="py-2 font-sans" style={{ color: "#1C2B2E" }}>{p.name}</td>
                  <td className="py-2 text-xs" style={{ color: "#5C6660" }}>{p.taxId}</td>
                  <td className="py-2 text-right">{p.terms}d</td>
                  <td className="py-2 text-right">{p.currency}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div>
          <h3 className="text-sm mb-3" style={{ color: "#8A6D3B" }}>New {tab}</h3>
          <div className="flex flex-col gap-2">
            <input placeholder="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })}
              className="px-3 py-2 text-sm border" style={{ borderColor: "#C9C6B8", backgroundColor: "#fff", color: "#1C2B2E" }} />
            <input placeholder="Tax ID" value={form.taxId} onChange={(e) => setForm({ ...form, taxId: e.target.value })}
              className="px-3 py-2 text-sm border" style={{ borderColor: "#C9C6B8", backgroundColor: "#fff", color: "#1C2B2E" }} />
            <input placeholder="Payment terms (days)" type="number" value={form.terms} onChange={(e) => setForm({ ...form, terms: e.target.value })}
              className="px-3 py-2 text-sm border" style={{ borderColor: "#C9C6B8", backgroundColor: "#fff", color: "#1C2B2E" }} />
            <button onClick={addParty} className="px-3 py-2 text-sm mt-1"
              style={{ backgroundColor: "#1C2B2E", color: "#F2F0E7" }}>
              Add {tab}
            </button>
          </div>
        </div>
      </div>
    </Section>
  );
}

function PatModule() {
  return (
    <Section title="Pat" subtitle="Watching email, recognizing procedures, verifying with a human before anything posts">
      <div className="max-w-xl">
        {PAT_THREAD.map((m, i) => (
          <div key={i} className="mb-4 flex" style={{ justifyContent: m.role === "pat" ? "flex-start" : "flex-end" }}>
            <div className="px-4 py-3 rounded-sm text-sm max-w-md" style={{
              backgroundColor: m.role === "pat" ? "#F2F0E7" : "#E1DFD3",
              border: m.role === "pat" ? "1px solid #8A6D3B" : "1px solid #C9C6B8",
              color: "#1C2B2E",
            }}>
              <div className="text-xs mb-1" style={{ color: m.role === "pat" ? "#8A6D3B" : "#5C6660" }}>{m.from}</div>
              {m.text}
            </div>
          </div>
        ))}
      </div>
    </Section>
  );
}

function WorkflowsModule() {
  const [workflows, setWorkflows] = useState([]);
  const [skills, setSkills] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [fetchError, setFetchError] = useState(null);

  useEffect(() => {
    setIsLoading(true);
    setFetchError(null);
    Promise.all([
      apiGet("/pat/workflows", null),
      apiGet("/pat/skills", null),
    ]).then(([wfRows, skillRows]) => {
      if (wfRows) setWorkflows(wfRows);
      if (skillRows) {
        setSkills(skillRows.map((s) => ({
          ...s,
          stepCount: (JSON.parse(s.steps || "[]")).length,
        })));
      }
    }).catch((err) => {
      setFetchError(err.message);
    }).finally(() => {
      setIsLoading(false);
    });
  }, []);

  const skillName = (id) => skills.find((s) => s.skill_id === id)?.name || id?.slice(0, 8);

  if (isLoading) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading workflows…</span></div>;
  }
  if (fetchError) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#7A2E2E" }}>Error: {fetchError}</span></div>;
  }

  return (
    <Section title="Workflows" subtitle="Active workflow instances and the skill library that drives them">
      <div className="grid grid-cols-2 gap-10">
        <div>
          <h3 className="text-sm mb-3" style={{ color: "#8A6D3B" }}>Active Workflows</h3>
          {workflows.length === 0 ? (
            <p className="text-sm" style={{ color: "#5C6660" }}>No workflows yet.</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr style={{ borderBottom: "1px solid #C9C6B8" }}>
                  <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Instance</th>
                  <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Skill</th>
                  <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Progress</th>
                  <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Status</th>
                  <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Assigned to</th>
                </tr>
              </thead>
              <tbody className="font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
                {workflows.map((w) => (
                  <tr key={w.instance_id} style={{ borderBottom: "1px solid #DBD8CB" }}>
                    <td className="py-2" style={{ color: "#8A6D3B" }}>{w.instance_id.slice(0, 8)}</td>
                    <td className="py-2 font-sans" style={{ color: "#1C2B2E" }}>{skillName(w.skill_id)}</td>
                    <td className="py-2">{w.current_step}/{w.total_steps}</td>
                    <td className="py-2">
                      <span className="text-xs px-2 py-0.5 rounded-sm" style={{
                        color: w.status === "active" ? "#2E4A3A" : "#8A6D3B",
                        backgroundColor: w.status === "active" ? "#EAEFE9" : "#F1E9DA",
                      }}>{w.status}</span>
                    </td>
                    <td className="py-2 font-sans text-xs" style={{ color: "#5C6660" }}>{w.assigned_to || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div>
          <h3 className="text-sm mb-3" style={{ color: "#8A6D3B" }}>Skill Library</h3>
          {skills.length === 0 ? (
            <p className="text-sm" style={{ color: "#5C6660" }}>No skills defined.</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr style={{ borderBottom: "1px solid #C9C6B8" }}>
                  <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Name</th>
                  <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Version</th>
                  <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Status</th>
                  <th className="text-right py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Steps</th>
                </tr>
              </thead>
              <tbody className="font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
                {skills.map((s) => (
                  <tr key={s.skill_id} style={{ borderBottom: "1px solid #DBD8CB" }}>
                    <td className="py-2">
                      <div className="font-sans" style={{ color: "#1C2B2E" }}>{s.name}</div>
                      {s.description && <div className="font-sans text-xs" style={{ color: "#5C6660" }}>{s.description}</div>}
                    </td>
                    <td className="py-2">v{s.version}</td>
                    <td className="py-2">
                      <span className="text-xs px-2 py-0.5 rounded-sm" style={{
                        color: s.status === "approved" ? "#2E4A3A" : s.status === "proposed" ? "#8A6D3B" : "#5C6660",
                        backgroundColor: s.status === "approved" ? "#EAEFE9" : s.status === "proposed" ? "#F1E9DA" : "#E8E6DC",
                      }}>{s.status}</span>
                    </td>
                    <td className="py-2 text-right">{s.stepCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </Section>
  );
}

function TreasuryModule() {
  const [accounts, setAccounts] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [fetchError, setFetchError] = useState(null);

  useEffect(() => {
    setIsLoading(true);
    setFetchError(null);
    apiGet("/ledger/trial-balance", null)
      .then((rows) => {
        if (rows) {
          setAccounts(rows
            .filter((r) => Number(r.code) >= 1000 && Number(r.code) <= 1030 && Number(r.net_debit_balance) !== 0)
            .map((r) => ({ code: r.code, name: r.name, currency: r.currency || "USD", balance: Number(r.net_debit_balance || 0) })));
        }
      })
      .catch((err) => setFetchError(err.message))
      .finally(() => setIsLoading(false));
  }, []);

  const GROUPS = [
    { key: "cash", label: "Cash", codes: ["1000", "1001", "1010", "1030"] },
    { key: "bank", label: "Bank Accounts", codes: ["1002", "1003", "1004", "1005"] },
    { key: "investments", label: "Investments", codes: ["1020"] },
  ];

  if (isLoading) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading treasury…</span></div>;
  }
  if (fetchError) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#7A2E2E" }}>Error: {fetchError}</span></div>;
  }

  const usdTotal = accounts.filter((a) => a.currency !== "EUR").reduce((s, a) => s + a.balance, 0);
  const eurTotal = accounts.filter((a) => a.currency === "EUR").reduce((s, a) => s + a.balance, 0);
  const translatedTotal = usdTotal + eurTotal * FX.EUR;

  return (
    <Section title="Treasury" subtitle="Cash, bank, and investment positions — accounts 1000–1030">
      <div className="grid grid-cols-3 gap-10">
        {GROUPS.map((g) => {
          const rows = accounts.filter((a) => g.codes.includes(a.code));
          return (
            <div key={g.key}>
              <h3 className="text-sm mb-3" style={{ color: "#8A6D3B" }}>{g.label}</h3>
              {rows.length === 0 ? (
                <p className="text-sm" style={{ color: "#5C6660" }}>No posted activity</p>
              ) : (
                <table className="w-full text-sm">
                  <tbody className="font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
                    {rows.map((a) => (
                      <tr key={a.code + "-" + a.currency} style={{ borderBottom: "1px solid #DBD8CB" }}>
                        <td className="py-2" style={{ color: "#8A6D3B" }}>{a.code}</td>
                        <td className="py-2 font-sans" style={{ color: "#1C2B2E" }}>{a.name}</td>
                        <td className="py-2 text-right" style={{ color: a.balance < 0 ? "#7A2E2E" : "#2E4A3A" }}>{fmtMoney(a.balance, a.currency)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          );
        })}
      </div>
      <div className="mt-8 flex flex-col items-end gap-2 text-sm">
        <div className="flex items-center gap-3">
          <span style={{ color: "#5C6660" }}>USD cash &amp; equivalents</span>
          <span className="font-mono text-lg" style={{ fontVariantNumeric: "tabular-nums", color: "#1C2B2E" }}>{fmtMoney(usdTotal, "USD")}</span>
        </div>
        <div className="flex items-center gap-3">
          <span style={{ color: "#5C6660" }}>EUR cash &amp; equivalents</span>
          <span className="font-mono text-lg" style={{ fontVariantNumeric: "tabular-nums", color: "#1C2B2E" }}>{fmtMoney(eurTotal, "EUR")}</span>
        </div>
        <div className="flex items-center gap-3" style={{ borderTop: "1px solid #C9C6B8", paddingTop: "8px" }}>
          <span style={{ color: "#5C6660" }}>Total — USD equivalent @ {FX.EUR}</span>
          <span className="font-mono text-lg" style={{ fontVariantNumeric: "tabular-nums", color: "#1C2B2E" }}>{money(translatedTotal)}</span>
        </div>
      </div>
    </Section>
  );
}

function BomModule() {
  const [boms, setBoms] = useState([]);
  const [selected, setSelected] = useState(null);
  const [item, setItem] = useState(null);
  const [tree, setTree] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [bomLoading, setBomLoading] = useState(false);
  const [fetchError, setFetchError] = useState(null);

  useEffect(() => {
    setIsLoading(true);
    setFetchError(null);
    apiGet("/warehouse/boms", [])
      .then((rows) => {
        if (rows) setBoms(rows);
      })
      .catch((err) => setFetchError(err.message))
      .finally(() => setIsLoading(false));
  }, []);

  const loadBom = async (entry) => {
    setSelected(entry.bom_id);
    setBomLoading(true);
    setItem(null);
    setTree(null);
    const data = await apiGet(`/warehouse/bom/${entry.item_id}`, null);
    if (data) {
      setItem(data.item);
      setTree(data.tree);
    }
    setBomLoading(false);
  };

  if (isLoading) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading production BOMs…</span></div>;
  }
  if (fetchError) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#7A2E2E" }}>Error: {fetchError}</span></div>;
  }

  return (
    <Section title="Bill of Materials" subtitle="Production BOMs — components, quantities, and item types">
      <div className="grid grid-cols-3 gap-10">
        <div>
          <h3 className="text-sm mb-3" style={{ color: "#8A6D3B" }}>Products with BOMs</h3>
          {boms.length === 0 ? (
            <p className="text-sm" style={{ color: "#5C6660" }}>No production BOMs yet.</p>
          ) : (
            boms.map((b) => (
              <button
                key={b.bom_id}
                onClick={() => loadBom(b)}
                className="w-full text-left py-2 text-sm flex items-baseline justify-between"
                style={{ borderBottom: "1px solid #DBD8CB", color: selected === b.bom_id ? "#1C2B2E" : "#5C6660" }}
              >
                <span>{b.description}</span>
                <span className="font-mono text-xs" style={{ color: "#8A6D3B" }}>{b.sku}</span>
              </button>
            ))
          )}
        </div>

        <div className="col-span-2">
          {!selected ? (
            <p className="text-sm" style={{ color: "#5C6660" }}>Select a product to see its BOM.</p>
          ) : bomLoading ? (
            <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading BOM…</span></div>
          ) : item && tree ? (
            <ProdBomNode node={tree} />
          ) : item && !tree ? (
            <p className="text-sm" style={{ color: "#5C6660" }}>No BOM for {item.sku} ({item.description}).</p>
          ) : (
            <p className="text-sm" style={{ color: "#5C6660" }}>No BOM data.</p>
          )}
        </div>
      </div>
    </Section>
  );
}

function PendingTable({ items }) {
  return (
    <table className="w-full text-sm">
      <thead>
        <tr style={{ borderBottom: "1px solid #C9C6B8" }}>
          <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Name</th>
          <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Type</th>
          <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Created by</th>
          <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>When</th>
          <th className="text-right py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Status</th>
        </tr>
      </thead>
      <tbody className="font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
        {items.map((i) => (
          <tr key={i.id + "-" + i.kind} style={{ borderBottom: "1px solid #DBD8CB" }}>
            <td className="py-2 font-sans" style={{ color: "#1C2B2E" }}>{i.name}</td>
            <td className="py-2 text-xs" style={{ color: "#5C6660" }}>{i.type}</td>
            <td className="py-2 font-sans text-xs" style={{ color: "#5C6660" }}>{i.created_by || "—"}</td>
            <td className="py-2 text-xs" style={{ color: "#5C6660" }}>{i.when}</td>
            <td className="py-2 text-right">
              <span className="text-xs px-2 py-0.5 rounded-sm" style={{
                color: i.status === "hil_approved" ? "#2E4A3A" : "#8A6D3B",
                backgroundColor: i.status === "hil_approved" ? "#EAEFE9" : "#F1E9DA",
              }}>{i.status}</span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function PendingModule() {
  const [rows, setRows] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [fetchError, setFetchError] = useState(null);

  useEffect(() => {
    setIsLoading(true);
    setFetchError(null);
    Promise.all([
      apiGet("/pat/objects?status=pending", []),
      apiGet("/pat/objects?status=hil_approved", []),
      apiGet("/pat/pending-parties", []),
    ]).then(([pendingObjs, approvedObjs, parties]) => {
      const norm = (list, kind) => (list || []).map((x) => ({
        id: kind === "object" ? x.object_id : x.pending_id,
        kind,
        name: x.name,
        type: kind === "object" ? x.object_type : x.party_type,
        created_by: x.created_by,
        when: x.created_at ? new Date(x.created_at.replace(" ", "T") + "Z").toLocaleDateString() : "—",
        status: x.promotion_status,
      }));
      setRows([
        ...norm(pendingObjs, "object"),
        ...norm(approvedObjs, "object"),
        ...norm(parties, "party"),
      ]);
    }).catch((err) => setFetchError(err.message)).finally(() => setIsLoading(false));
  }, []);

  if (isLoading) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading pending approvals…</span></div>;
  }
  if (fetchError) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#7A2E2E" }}>Error: {fetchError}</span></div>;
  }

  const hil = rows.filter((r) => r.status === "pending");
  const acct = rows.filter((r) => r.status === "hil_approved");

  return (
    <Section title="Pending Approvals" subtitle="Items discovered by Pat, waiting for HIL or Accounting review">
      <div className="grid grid-cols-2 gap-10">
        <div>
          <h3 className="text-sm mb-3" style={{ color: "#8A6D3B" }}>Awaiting HIL Review</h3>
          {hil.length === 0
            ? <p className="text-sm" style={{ color: "#5C6660" }}>Nothing awaiting HIL review.</p>
            : <PendingTable items={hil} />}
        </div>
        <div>
          <h3 className="text-sm mb-3" style={{ color: "#8A6D3B" }}>Awaiting Accounting</h3>
          {acct.length === 0
            ? <p className="text-sm" style={{ color: "#5C6660" }}>Nothing awaiting accounting.</p>
            : <PendingTable items={acct} />}
        </div>
      </div>
    </Section>
  );
}

function AmendmentsModule() {
  const [rows, setRows] = useState([]);
  const [filter, setFilter] = useState("proposed");
  const [isLoading, setIsLoading] = useState(true);
  const [fetchError, setFetchError] = useState(null);

  const load = () => {
    setIsLoading(true);
    setFetchError(null);
    apiGet(`/pat/workflow-amendments?status=${filter}`, null)
      .then((r) => {
        if (r) setRows(r.map((a) => ({
          id: a.amendment_id,
          type: a.type,
          position: a.position,
          reason: a.reason,
          status: a.status,
          proposedBy: a.proposed_by,
          skillVersion: null,
          diff: a.diff ? JSON.parse(a.diff) : null,
        })));
      })
      .catch((err) => setFetchError(err.message))
      .finally(() => setIsLoading(false));
  };

  useEffect(() => { load(); }, [filter]);

  const review = async (id, decision) => {
    try {
      const r = await apiPatch(`/pat/workflow-amendments/${id}`, { decision, approved_by: "Ink" });
      if (r.promoted) alert(`Promoted → skill v${r.skill_version}`);
      load();
    } catch (err) {
      alert(err.message);
    }
  };

  if (isLoading) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading amendments…</span></div>;
  }
  if (fetchError) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#7A2E2E" }}>Error: {fetchError}</span></div>;
  }
  return (
    <Section title="Amendments" subtitle="Route/policy changes proposed mid-workflow — HIL (Ink) reviews and promotes them to the skill">
      <div className="flex gap-2 mb-6">
        {["proposed", "approved", "rejected"].map((f) => (
          <button key={f} onClick={() => setFilter(f)} className="px-4 py-2 text-sm capitalize" style={{
            color: filter === f ? "#1C2B2E" : "#5C6660",
            backgroundColor: filter === f ? "#fff" : "transparent",
            border: filter === f ? "1px solid #fff" : "1px solid #C9C6B8",
          }}>{f}</button>
        ))}
      </div>
      {rows.length === 0 ? (
        <p className="text-sm" style={{ color: "#5C6660" }}>No {filter} amendments.</p>
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr style={{ borderBottom: "1px solid #C9C6B8" }}>
              <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>ID</th>
              <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Change</th>
              <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Reason</th>
              <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>By</th>
              {filter === "proposed" && <th className="text-right py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Review</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((a) => (
              <tr key={a.id} style={{ borderBottom: "1px solid #DBD8CB" }}>
                <td className="py-3 font-mono text-xs" style={{ color: "#8A6D3B" }}>{a.id.slice(0, 8)}</td>
                <td className="py-3" style={{ color: "#1C2B2E" }}>{a.type.replaceAll("_", " ")} @ step {a.position}</td>
                <td className="py-3 text-sm" style={{ color: "#5C6660" }}>{a.reason || "—"}</td>
                <td className="py-3 text-sm" style={{ color: "#5C6660" }}>{a.proposedBy || "—"}</td>
                {filter === "proposed" && (
                  <td className="py-3 text-right">
                    <button onClick={() => review(a.id, "approved")} className="px-2 py-1 text-xs mr-1" style={{ color: "#2E4A3A", border: "1px solid #2E4A3A" }}>Approve</button>
                    <button onClick={() => review(a.id, "rejected")} className="px-2 py-1 text-xs" style={{ color: "#7A2E2E", border: "1px solid #7A2E2E" }}>Reject</button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Section>
  );
}

function ApprovalsModule() {
  const [approvals, setApprovals] = useState([]);
  const [points, setPoints] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [fetchError, setFetchError] = useState(null);

  useEffect(() => {
    setIsLoading(true);
    setFetchError(null);
    Promise.all([
      apiGet("/pat/approvals", null),
      apiGet("/pat/decision-points", null),
    ]).then(([ap, dp]) => {
      if (ap) setApprovals(ap);
      if (dp) setPoints(dp);
    }).catch((err) => setFetchError(err.message)).finally(() => setIsLoading(false));
  }, []);

  if (isLoading) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading approvals…</span></div>;
  }
  if (fetchError) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#7A2E2E" }}>Error: {fetchError}</span></div>;
  }
  return (
    <Section title="Approvals" subtitle="The immutable, hash-chained decision register + the approval gates">
      <div className="grid grid-cols-2 gap-10">
        <div>
          <h3 className="text-sm mb-3" style={{ color: "#8A6D3B" }}>Decision points</h3>
          {points.length === 0 ? (
            <p className="text-sm" style={{ color: "#5C6660" }}>No decision points defined.</p>
          ) : (
            points.map((p) => (
              <div key={p.decision_point_id} className="mb-3 p-3" style={{ border: "1px solid #DBD8CB", backgroundColor: "#fff" }}>
                <div className="flex items-baseline justify-between">
                  <span className="text-sm" style={{ color: "#1C2B2E" }}>{p.name}</span>
                  <span className="text-xs font-mono" style={{ color: "#8A6D3B" }}>v{p.version} · {p.status}</span>
                </div>
                <div className="text-xs font-mono mt-1" style={{ color: "#5C6660" }}>
                  authority: {p.authority} · step {p.step_index}
                  {p.standing_delegation ? ` · delegates to ${JSON.parse(p.standing_delegation).to}` : ""}
                </div>
                <div className="text-xs mt-1" style={{ color: "#5C6660" }}>
                  {JSON.parse(p.rules || "[]").map((r) => `${r.when?.field || "always"} ${r.when?.op || ""} ${r.when?.value ?? ""} → ${r.mode}`).join(" · ")}
                </div>
              </div>
            ))
          )}
        </div>
        <div>
          <h3 className="text-sm mb-3" style={{ color: "#8A6D3B" }}>Decision register (immutable)</h3>
          {approvals.length === 0 ? (
            <p className="text-sm" style={{ color: "#5C6660" }}>No decisions recorded yet.</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr style={{ borderBottom: "1px solid #C9C6B8" }}>
                  <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Decision</th>
                  <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Mode</th>
                  <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>By</th>
                  <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Chain</th>
                </tr>
              </thead>
              <tbody className="font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
                {approvals.map((a) => (
                  <tr key={a.approval_id} style={{ borderBottom: "1px solid #DBD8CB" }}>
                    <td className="py-2" style={{ color: "#1C2B2E" }}>{a.decision}</td>
                    <td className="py-2 text-xs" style={{ color: "#5C6660" }}>{a.mode}</td>
                    <td className="py-2 font-sans text-sm" style={{ color: "#1C2B2E" }}>{a.decided_by}{a.delegated_from ? ` ← ${a.delegated_from}` : ""}</td>
                    <td className="py-2 text-xs" style={{ color: "#8A6D3B" }}>{a.hash?.slice(0, 10)}…</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </Section>
  );
}

function ChartOfAccountsModule() {
  const [accounts, setAccounts] = useState([]);
  const [balances, setBalances] = useState({});
  const [isLoading, setIsLoading] = useState(true);
  const [fetchError, setFetchError] = useState(null);

  useEffect(() => {
    setIsLoading(true);
    setFetchError(null);
    Promise.all([
      apiGet("/ledger/accounts", []),
      apiGet("/ledger/trial-balance", []),
    ]).then(([accts, tb]) => {
      if (accts) setAccounts(accts);
      if (tb) {
        const map = {};
        tb.forEach((r) => {
          if (!map[r.code]) map[r.code] = { amount: Number(r.net_debit_balance), currency: r.currency || "USD" };
        });
        setBalances(map);
      }
    }).catch((err) => setFetchError(err.message)).finally(() => setIsLoading(false));
  }, []);

  const inRange = (min, max) => accounts.filter((a) => {
    const code = Number(a.code);
    return code >= min && code <= max;
  });

  if (isLoading) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading chart of accounts…</span></div>;
  }
  if (fetchError) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#7A2E2E" }}>Error: {fetchError}</span></div>;
  }

  return (
    <Section title="Chart of Accounts" subtitle="Five account types — asset, liability, equity, revenue, expense — with live balances from the trial balance">
      <div className="grid grid-cols-2 gap-10">
        {COA_STRUCTURE.map((type) => (
          <div key={type.type}>
            <div className="flex items-baseline justify-between" style={{ borderBottom: "1px solid #C9C6B8" }}>
              <h3 className="text-base" style={{ fontFamily: "'Source Serif 4', serif", color: "#1C2B2E" }}>{type.label}</h3>
              <span className="text-xs font-mono" style={{ color: "#5C6660" }}>normal {type.normal_balance === "debit" ? "Dr" : "Cr"}</span>
            </div>
            {type.groups.map((g) => (
              <div key={g.label} className="mt-3">
                <h4 className="text-sm" style={{ color: "#8A6D3B" }}>{g.label}</h4>
                {g.subgroups.map((sg) => {
                  const rows = inRange(sg.range[0], sg.range[1]);
                  return (
                    <div key={sg.label} className="mt-1 mb-2">
                      <div className="text-xs" style={{ color: "#5C6660" }}>{sg.label}</div>
                      <table className="w-full text-sm font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
                        <tbody>
                          {rows.map((a) => {
                            const b = balances[a.code];
                            return (
                              <tr key={a.account_id} style={{ borderBottom: "1px solid #DBD8CB" }}>
                                <td className="py-1" style={{ color: "#8A6D3B" }}>{a.code}</td>
                                <td className="py-1 font-sans" style={{ color: "#1C2B2E" }}>{a.name}</td>
                                <td className="py-1 text-xs" style={{ color: "#5C6660" }}>{a.normal_balance === "debit" ? "Dr" : "Cr"}</td>
                                <td className="py-1 text-right" style={{ color: "#1C2B2E" }}>{b ? fmtMoney(b.amount, b.currency) : "—"}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        ))}
      </div>
    </Section>
  );
}

function ProdBomNode({ node, depth = 0 }) {
  if (!node) return null;
  return (
    <div>
      <div className="flex items-baseline gap-3 py-1 text-sm" style={{ paddingLeft: `${depth * 24}px`, borderBottom: "1px solid #DBD8CB" }}>
        <span className="font-mono" style={{ color: "#8A6D3B" }}>{node.sku}</span>
        <span style={{ color: "#1C2B2E" }}>{node.description}</span>
        <span className="text-xs" style={{ color: "#5C6660" }}>{node.item_type}</span>
        {node.supplier_name && (
          <span className="text-xs font-mono" style={{ color: "#2E4A3A" }}>from {node.supplier_name}</span>
        )}
        {node.quantity_per != null && (
          <span className="font-mono text-xs" style={{ color: "#5C6660" }}>× {node.quantity_per} {node.uom || ""}</span>
        )}
      </div>
      {(node.children || []).map((c, i) => (
        <ProdBomNode key={`${c.item_id}-${i}`} node={c} depth={depth + 1} />
      ))}
    </div>
  );
}

function WarehouseStructureModule() {
  const [warehouses, setWarehouses] = useState([]);
  const [items, setItems] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [fetchError, setFetchError] = useState(null);

  useEffect(() => {
    setIsLoading(true);
    setFetchError(null);
    Promise.all([
      apiGet("/warehouses", []),
      apiGet("/warehouse/items", []),
    ]).then(([whs, its]) => {
      if (whs) setWarehouses(whs);
      if (its) setItems(its);
    }).catch((err) => setFetchError(err.message)).finally(() => setIsLoading(false));
  }, []);

  if (isLoading) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading warehouse structure…</span></div>;
  }
  if (fetchError) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#7A2E2E" }}>Error: {fetchError}</span></div>;
  }

  return (
    <Section title="Warehouse Structure" subtitle="Warehouses and the account coding behind each item">
      <div className="grid grid-cols-2 gap-10">
        <div>
          <h3 className="text-sm mb-3" style={{ color: "#8A6D3B" }}>Warehouses</h3>
          <table className="w-full text-sm">
            <thead>
              <tr style={{ borderBottom: "1px solid #C9C6B8" }}>
                <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Name</th>
                <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Location</th>
                <th className="text-right py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Status</th>
              </tr>
            </thead>
            <tbody>
              {warehouses.map((w) => (
                <tr key={w.warehouse_id} style={{ borderBottom: "1px solid #DBD8CB" }}>
                  <td className="py-2" style={{ color: "#1C2B2E" }}>{w.name}</td>
                  <td className="py-2 text-sm" style={{ color: "#5C6660" }}>{w.location || "—"}</td>
                  <td className="py-2 text-right">
                    <span className="text-xs px-2 py-0.5 rounded-sm" style={{
                      color: w.is_active ? "#2E4A3A" : "#5C6660",
                      backgroundColor: w.is_active ? "#EAEFE9" : "#E8E6DC",
                    }}>{w.is_active ? "active" : "inactive"}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div>
          <h3 className="text-sm mb-3" style={{ color: "#8A6D3B" }}>Items master</h3>
          <table className="w-full text-sm">
            <thead>
              <tr style={{ borderBottom: "1px solid #C9C6B8" }}>
                <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>SKU</th>
                <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Description</th>
                <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Costing</th>
                <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>Inventory</th>
                <th className="text-left py-2 font-normal text-xs" style={{ color: "#5C6660" }}>COGS</th>
              </tr>
            </thead>
            <tbody className="font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
              {items.map((i) => (
                <tr key={i.item_id} style={{ borderBottom: "1px solid #DBD8CB" }}>
                  <td className="py-2" style={{ color: "#8A6D3B" }}>{i.sku}</td>
                  <td className="py-2 font-sans" style={{ color: "#1C2B2E" }}>{i.description}</td>
                  <td className="py-2 text-xs" style={{ color: "#5C6660" }}>{i.costing_method}</td>
                  <td className="py-2 text-xs" style={{ color: "#1C2B2E" }}>
                    {i.inventory_account_code ? `${i.inventory_account_code} ${i.inventory_account_name || ""}` : "—"}
                  </td>
                  <td className="py-2 text-xs" style={{ color: "#1C2B2E" }}>
                    {i.cogs_account_code ? `${i.cogs_account_code} ${i.cogs_account_name || ""}` : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </Section>
  );
}


// ============================================================================
// INGEST — the document harness: what arrived, what it became, what blocks it.
// Read-only by design: uploads happen through POST /api/ingest or the intake
// folder, approvals through the same API. This tab is for seeing the queue.
// ============================================================================
const INGEST_STATUS = {
  uploaded: { label: "uploaded", color: "#5C6660" },
  queued: { label: "queued", color: "#8A6D3B" },
  converting: { label: "converting", color: "#8A6D3B" },
  converted: { label: "converted", color: "#2E4A3A" },
  needs_review: { label: "needs review", color: "#7A2E2E" },
  validated: { label: "validated", color: "#2E4A3A" },
  failed: { label: "failed", color: "#7A2E2E" },
};

function IngestStatusChip({ status }) {
  const meta = INGEST_STATUS[status] || { label: status || "—", color: "#5C6660" };
  return (
    <span className="text-xs px-2 py-0.5 rounded" style={{ color: meta.color, backgroundColor: "#F2F0E7", border: "1px solid #C9C6B8" }}>
      {meta.label}
    </span>
  );
}

function IngestDetail({ id }) {
  const [data, setData] = useState(null);

  useEffect(() => {
    let alive = true;
    setData(null);
    Promise.all([
      apiGet(`/ingest/${id}`, null),
      apiGet(`/ingest/${id}/extraction`, null),
      apiGet(`/ingest/${id}/validation`, null),
      apiGet(`/ingest/${id}/reviews`, null),
      apiGet(`/ingest/${id}/artifacts`, null),
    ]).then(([doc, extraction, validation, reviews, artifacts]) => {
      if (alive) setData({ doc, extraction, validation, reviews, artifacts });
    });
    return () => { alive = false; };
  }, [id]);

  if (!data) return <p className="text-sm" style={{ color: "#5C6660" }}>Loading document…</p>;
  const { doc, extraction, validation, reviews, artifacts } = data;
  if (!doc) return <p className="text-sm" style={{ color: "#7A2E2E" }}>Document not found.</p>;

  const items = (extraction && extraction.line_items) || [];
  const openReviews = ((reviews && reviews.reviews) || []).filter((r) => r.status === "open");

  return (
    <div className="p-5" style={{ backgroundColor: "#F2F0E7", border: "1px solid #C9C6B8" }}>
      <div className="flex items-baseline justify-between mb-3">
        <span className="font-mono text-sm" style={{ color: "#1C2B2E" }}>{doc.original_filename}</span>
        <IngestStatusChip status={doc.status} />
      </div>
      <dl className="grid grid-cols-4 gap-3 text-sm mb-4">
        <div><dt className="text-xs mb-0.5" style={{ color: "#5C6660" }}>type</dt><dd style={{ color: "#1C2B2E" }}>{doc.doc_type}</dd></div>
        <div><dt className="text-xs mb-0.5" style={{ color: "#5C6660" }}>pages</dt><dd className="font-mono" style={{ color: "#1C2B2E" }}>{doc.page_count ?? "—"}</dd></div>
        <div><dt className="text-xs mb-0.5" style={{ color: "#5C6660" }}>converter</dt><dd style={{ color: "#1C2B2E" }}>{doc.converter || "—"}{doc.converter_version ? ` ${doc.converter_version}` : ""}</dd></div>
        <div><dt className="text-xs mb-0.5" style={{ color: "#5C6660" }}>sha256</dt><dd className="font-mono text-xs" style={{ color: "#1C2B2E" }}>{(doc.sha256 || "").slice(0, 16)}…</dd></div>
      </dl>

      {doc.error && (
        <p className="text-sm mb-4 font-mono" style={{ color: "#7A2E2E" }}>{doc.error}</p>
      )}

      {items.length > 0 && (
        <div className="mb-4">
          <h4 className="text-sm mb-2" style={{ color: "#8A6D3B" }}>Line items</h4>
          <table className="w-full text-sm">
            <tbody className="font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
              {items.map((it, i) => (
                <tr key={i} style={{ borderBottom: "1px solid #DBD8CB" }}>
                  <td className="py-1.5" style={{ color: "#5C6660" }}>{it.quantity ?? "—"}</td>
                  <td className="py-1.5 font-sans" style={{ color: "#1C2B2E" }}>{(it.description || "").slice(0, 52)}</td>
                  <td className="py-1.5 text-xs" style={{ color: it.resolved && it.resolved.sku ? "#2E4A3A" : "#7A2E2E" }}>
                    {it.resolved && it.resolved.sku ? it.resolved.sku : "unresolved"}
                  </td>
                  <td className="py-1.5 text-right" style={{ color: "#1C2B2E" }}>{it.amount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {validation && (
        <p className="text-sm mb-3">
          <span style={{ color: "#5C6660" }}>validation: </span>
          <span style={{ color: validation.passed ? "#2E4A3A" : "#7A2E2E" }}>
            {validation.passed ? "passed" : (validation.failures || []).map((f) => f.code).join(", ")}
          </span>
        </p>
      )}

      {openReviews.length > 0 && (
        <div className="mb-3">
          <h4 className="text-sm mb-1" style={{ color: "#8A6D3B" }}>Open reviews</h4>
          {openReviews.map((r) => (
            <p key={r.review_id} className="text-sm" style={{ color: r.severity === "blocking" ? "#7A2E2E" : "#5C6660" }}>
              {r.severity === "blocking" ? "● " : "○ "}{r.code} — {r.reason}
            </p>
          ))}
        </div>
      )}

      {artifacts && (artifacts.artifacts || []).length > 0 && (
        <p className="text-xs font-mono" style={{ color: "#5C6660" }}>
          artifacts: {(artifacts.artifacts || []).map((a) => `${a.kind}${a.bytes ? ` (${Math.round(a.bytes / 1024)}k)` : ""}`).join(" · ")}
        </p>
      )}
    </div>
  );
}

function IngestModule() {
  const [docs, setDocs] = useState([]);
  const [retention, setRetention] = useState(null);
  const [health, setHealth] = useState(null);
  const [selected, setSelected] = useState(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    setIsLoading(true);
    // /health returns 503 when the converter is down, so it is fetched raw: the
    // body is the useful part, and a converter that is not running is the most
    // common reason a document sits in the queue.
    const healthReq = fetch(`${API_BASE}/ingest/health`)
      .then((r) => r.json())
      .catch(() => null);

    Promise.all([apiGet("/ingest", { documents: [] }), apiGet("/ingest/retention", null), healthReq])
      .then(([list, ret, h]) => {
        setDocs((list && list.documents) || []);
        setRetention(ret);
        setHealth(h);
      })
      .finally(() => setIsLoading(false));
  }, []);

  if (isLoading) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading ingest queue…</span></div>;
  }

  const counts = docs.reduce((acc, d) => ({ ...acc, [d.status]: (acc[d.status] || 0) + 1 }), {});

  return (
    <Section
      title="Ingest"
      subtitle="Documents that arrived, what each became, and what is blocking it — original + converted artifacts, kept immutably"
    >
      {health && health.docling && health.docling.reachable === false && (
        <div className="mb-6 px-4 py-3 text-sm" style={{ backgroundColor: "#F2F0E7", borderLeft: "3px solid #7A2E2E" }}>
          <span style={{ color: "#7A2E2E" }}>Converter not reachable</span>
          <span style={{ color: "#5C6660" }}> — {health.docling.error || health.docling.code}. Uploads will queue and fail until Docling Serve is running: </span>
          <span className="font-mono text-xs" style={{ color: "#1C2B2E" }}>npm run docling:start</span>
        </div>
      )}

      <div className="flex flex-wrap gap-3 mb-6 text-sm">
        {Object.keys(INGEST_STATUS).filter((k) => counts[k]).map((k) => (
          <span key={k} className="flex items-center gap-2">
            <IngestStatusChip status={k} />
            <span className="font-mono" style={{ color: "#1C2B2E" }}>{counts[k]}</span>
          </span>
        ))}
        {docs.length === 0 && <span style={{ color: "#5C6660" }}>No documents yet — POST a file to /api/ingest, or drop it in var/intake/.</span>}
      </div>

      {retention && (
        <div className="grid grid-cols-4 gap-8 mb-8 text-sm">
          <div>
            <p className="text-xs mb-1" style={{ color: "#5C6660" }}>retained</p>
            <p className="font-mono text-lg" style={{ color: "#1C2B2E" }}>{retention.total}</p>
          </div>
          <div>
            <p className="text-xs mb-1" style={{ color: "#5C6660" }}>no policy</p>
            <p className="font-mono text-lg" style={{ color: retention.unassigned ? "#7A2E2E" : "#1C2B2E" }}>{retention.unassigned}</p>
          </div>
          <div>
            <p className="text-xs mb-1" style={{ color: "#5C6660" }}>expiring ≤90d</p>
            <p className="font-mono text-lg" style={{ color: "#1C2B2E" }}>{retention.expiringWithin90Days}</p>
          </div>
          <div>
            <p className="text-xs mb-1" style={{ color: "#5C6660" }}>past retention</p>
            <p className="font-mono text-lg" style={{ color: retention.expired ? "#8A6D3B" : "#1C2B2E" }}>{retention.expired}</p>
          </div>
        </div>
      )}

      {docs.length > 0 && (
        <table className="w-full text-sm mb-8">
          <thead>
            <tr className="text-xs" style={{ color: "#5C6660", borderBottom: "1px solid #C9C6B8" }}>
              <th className="text-left py-2 font-normal">document</th>
              <th className="text-left py-2 font-normal">type</th>
              <th className="text-left py-2 font-normal">status</th>
              <th className="text-right py-2 font-normal">pages</th>
              <th className="text-right py-2 font-normal">received</th>
            </tr>
          </thead>
          <tbody>
            {docs.map((d) => (
              <tr
                key={d.document_id}
                onClick={() => setSelected(d.document_id === selected ? null : d.document_id)}
                className="cursor-pointer"
                style={{ borderBottom: "1px solid #DBD8CB", backgroundColor: d.document_id === selected ? "#F2F0E7" : "transparent" }}
              >
                <td className="py-2 font-mono" style={{ color: "#1C2B2E" }}>{d.original_filename}</td>
                <td className="py-2" style={{ color: "#1C2B2E" }}>{d.doc_type}</td>
                <td className="py-2"><IngestStatusChip status={d.status} /></td>
                <td className="py-2 text-right font-mono" style={{ color: "#1C2B2E" }}>{d.page_count ?? "—"}</td>
                <td className="py-2 text-right font-mono text-xs" style={{ color: "#5C6660" }}>{(d.created_at || "").slice(0, 10)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {selected && <IngestDetail id={selected} />}
    </Section>
  );
}

// ============================================================================
// XDOCS — the internal-document catalog and registry coverage.
// "Which documents can the books produce or receive, and which are missing."
// ============================================================================
function XdocsModule() {
  const [catalog, setCatalog] = useState(null);
  const [coverage, setCoverage] = useState(null);
  const [family, setFamily] = useState("all");
  const [selected, setSelected] = useState(null);
  const [detail, setDetail] = useState(null);
  const [showGaps, setShowGaps] = useState(false);

  useEffect(() => {
    Promise.all([apiGet("/ingest/xdocs", null), apiGet("/ingest/registry/coverage", null)])
      .then(([cat, cov]) => { setCatalog(cat); setCoverage(cov); });
  }, []);

  useEffect(() => {
    if (!selected) { setDetail(null); return; }
    apiGet(`/ingest/xdocs/${selected}`, null).then(setDetail);
  }, [selected]);

  if (!catalog || !coverage) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading catalog…</span></div>;
  }

  const families = catalog.families || [];
  const rows = (catalog.xdocs || []).filter((x) => family === "all" || x.family === family);
  const t = coverage.totals || {};
  const gaps = (coverage.gaps || []).slice(0, 40);

  const FAMILY_LABEL = {
    accounting: "Adoc — proves a transaction",
    warehouse: "wrdoc — describes a movement",
    operations: "Xdoc — commitment / approval",
    tax: "taxdoc — declares to an authority",
    reporting: "statements & registers",
  };

  return (
    <Section
      title="Xdocs & Registry"
      subtitle="Internal documents Pat may create, and coverage of the 95 standard accounting documents"
    >
      {/* coverage */}
      <div className="grid grid-cols-5 gap-6 mb-8 text-sm">
        {[["covered", t.covered, "#2E4A3A"], ["partial", t.partial, "#8A6D3B"], ["missing", t.missing, "#7A2E2E"], ["not applicable", t.not_applicable, "#5C6660"], ["weighted", `${coverage.percentCovered}%`, "#1C2B2E"]].map(([label, value, color]) => (
          <div key={label}>
            <p className="text-xs mb-1" style={{ color: "#5C6660" }}>{label}</p>
            <p className="font-mono text-xl" style={{ color }}>{value ?? "—"}</p>
          </div>
        ))}
      </div>

      {/* layers */}
      <div className="mb-8">
        {Object.keys(coverage.byLayer || {}).sort().map((layer) => {
          const l = coverage.byLayer[layer];
          const pct = l.total ? (l.covered / l.total) * 100 : 0;
          return (
            <div key={layer} className="flex items-center gap-3 mb-1.5 text-sm">
              <span className="w-4 font-mono text-xs" style={{ color: "#5C6660" }}>L{layer}</span>
              <div className="flex-1 h-2" style={{ backgroundColor: "#DBD8CB" }}>
                <div className="h-2" style={{ width: `${pct}%`, backgroundColor: "#2E4A3A" }} />
              </div>
              <span className="font-mono text-xs w-28 text-right" style={{ color: "#5C6660" }}>{l.covered}/{l.total} covered</span>
            </div>
          );
        })}
      </div>

      <button
        onClick={() => setShowGaps(!showGaps)}
        className="text-sm mb-4 underline"
        style={{ color: "#8A6D3B" }}
      >
        {showGaps ? "hide" : "show"} {coverage.gaps ? coverage.gaps.length : 0} gaps
      </button>

      {showGaps && (
        <table className="w-full text-sm mb-8">
          <tbody>
            {gaps.map((g) => (
              <tr key={g.registry_id} style={{ borderBottom: "1px solid #DBD8CB" }}>
                <td className="py-1.5 font-mono text-xs w-20" style={{ color: "#5C6660" }}>{g.registry_id}</td>
                <td className="py-1.5" style={{ color: "#1C2B2E" }}>{g.name}</td>
                <td className="py-1.5 text-xs w-16" style={{ color: g.coverage === "missing" ? "#7A2E2E" : "#8A6D3B" }}>{g.coverage}</td>
                <td className="py-1.5 text-xs" style={{ color: "#5C6660" }}>{(g.reason || "").slice(0, 70)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {/* catalog */}
      <div className="flex gap-2 mb-4 flex-wrap">
        {["all", ...families].map((f) => (
          <button
            key={f}
            onClick={() => { setFamily(f); setSelected(null); }}
            className="text-sm px-3 py-1 rounded"
            style={{
              color: family === f ? "#F2F0E7" : "#1C2B2E",
              backgroundColor: family === f ? "#1C2B2E" : "#F2F0E7",
              border: "1px solid #C9C6B8",
            }}
            title={FAMILY_LABEL[f] || "all families"}
          >
            {f}
          </button>
        ))}
      </div>

      <table className="w-full text-sm">
        <thead>
          <tr className="text-xs" style={{ color: "#5C6660", borderBottom: "1px solid #C9C6B8" }}>
            <th className="text-left py-2 font-normal">type</th>
            <th className="text-left py-2 font-normal">document</th>
            <th className="text-left py-2 font-normal">posts</th>
            <th className="text-left py-2 font-normal">gate</th>
            <th className="text-right py-2 font-normal">fields</th>
            <th className="text-right py-2 font-normal">legs</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((x) => (
            <tr
              key={x.type_code}
              onClick={() => setSelected(x.type_code === selected ? null : x.type_code)}
              className="cursor-pointer"
              style={{ borderBottom: "1px solid #DBD8CB", backgroundColor: x.type_code === selected ? "#F2F0E7" : "transparent" }}
            >
              <td className="py-2 font-mono text-xs" style={{ color: "#8A6D3B" }}>{x.type_code}</td>
              <td className="py-2" style={{ color: "#1C2B2E" }}>{x.name}</td>
              <td className="py-2 text-xs" style={{ color: x.requires_ledger ? "#2E4A3A" : "#5C6660" }}>{x.requires_ledger ? "ledger" : "none"}</td>
              <td className="py-2 text-xs" style={{ color: "#5C6660" }}>{x.approval_gate}</td>
              <td className="py-2 text-right font-mono" style={{ color: "#1C2B2E" }}>{x.fields_required}</td>
              <td className="py-2 text-right font-mono" style={{ color: "#1C2B2E" }}>{x.legs}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {detail && (
        <div className="mt-6 p-5" style={{ backgroundColor: "#F2F0E7", border: "1px solid #C9C6B8" }}>
          <div className="flex items-baseline justify-between mb-2">
            <span className="font-mono text-sm" style={{ color: "#8A6D3B" }}>{detail.type_code}</span>
            <span className="text-xs" style={{ color: "#5C6660" }}>{detail.family} · {detail.requires_ledger ? "posts to the ledger" : "posts nothing"}</span>
          </div>
          <p className="text-sm mb-3" style={{ color: "#1C2B2E" }}>{detail.purpose}</p>
          <p className="text-xs mb-4 font-mono" style={{ color: "#5C6660" }}>{detail.standard_ref || ""}</p>

          {detail.legs && detail.legs.length > 0 && (
            <table className="w-full text-sm mb-4">
              <tbody className="font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
                {detail.legs.map((l, i) => (
                  <tr key={i} style={{ borderBottom: "1px solid #DBD8CB" }}>
                    <td className="py-1 w-16 text-xs" style={{ color: l.side === "debit" ? "#7A2E2E" : "#2E4A3A" }}>{l.side}</td>
                    <td className="py-1 w-16" style={{ color: "#1C2B2E" }}>{l.account_code}</td>
                    <td className="py-1 text-xs font-sans" style={{ color: "#5C6660" }}>{l.amount_expr}{l.condition ? ` · if ${l.condition}` : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <div className="grid grid-cols-2 gap-6 text-sm">
            <div>
              <h4 className="text-xs mb-1" style={{ color: "#8A6D3B" }}>required fields</h4>
              <p className="font-mono text-xs" style={{ color: "#1C2B2E" }}>
                {(detail.fields || []).filter((f) => f.required).map((f) => f.field).join(", ") || "—"}
              </p>
            </div>
            <div>
              <h4 className="text-xs mb-1" style={{ color: "#8A6D3B" }}>workflow</h4>
              <p className="text-xs" style={{ color: "#1C2B2E" }}>
                {detail.workflow_binding ? `${detail.workflow_binding.skill_name} — ${detail.workflow_binding.step}` : "no skill bound"}
                {detail.next_move_type ? ` · next: ${detail.next_move_type}` : ""}
              </p>
            </div>
          </div>
        </div>
      )}
    </Section>
  );
}


// ============================================================================
// SECRETARY — the front office register: what came in, what went out, who holds
// it now. Read-only here: filing, forwarding and delivery are the secretary's
// own actions (and are recorded as such), not something Pat clicks through.
// ============================================================================
const HS_STATE = {
  received: "#5C6660", identified: "#5C6660", stored: "#8A6D3B", ingested: "#8A6D3B",
  linked: "#2E4A3A", filed: "#2E4A3A", forwarded: "#8A6D3B", held: "#7A2E2E",
  returned: "#7A2E2E", rejected: "#7A2E2E", closed: "#5C6660", reopened: "#8A6D3B",
};

function SecretaryDetail({ hsId }) {
  const [row, setRow] = useState(null);

  useEffect(() => {
    let alive = true;
    setRow(null);
    apiGet(`/ingest/hs/${hsId}`, null).then((r) => { if (alive) setRow(r); });
    return () => { alive = false; };
  }, [hsId]);

  if (!row) return <p className="text-sm" style={{ color: "#5C6660" }}>Loading register entry…</p>;

  return (
    <div className="p-5" style={{ backgroundColor: "#F2F0E7", border: "1px solid #C9C6B8" }}>
      <div className="flex items-baseline justify-between mb-3">
        <span className="font-mono text-sm" style={{ color: "#1C2B2E" }}>{row.hs_id}</span>
        <span className="text-xs px-2 py-0.5" style={{ color: HS_STATE[row.state] || "#5C6660", border: "1px solid #C9C6B8" }}>{row.state}</span>
      </div>

      <dl className="grid grid-cols-4 gap-3 text-sm mb-4">
        <div><dt className="text-xs mb-0.5" style={{ color: "#5C6660" }}>corridor</dt><dd style={{ color: "#1C2B2E" }}>{row.corridor}</dd></div>
        <div><dt className="text-xs mb-0.5" style={{ color: "#5C6660" }}>holdings</dt><dd style={{ color: "#1C2B2E" }}>{row.assignee || "—"}</dd></div>
        <div><dt className="text-xs mb-0.5" style={{ color: "#5C6660" }}>place</dt><dd style={{ color: "#1C2B2E" }}>{row.place_code || "—"}</dd></div>
        <div><dt className="text-xs mb-0.5" style={{ color: "#5C6660" }}>workflow</dt><dd className="font-mono text-xs" style={{ color: "#1C2B2E" }}>{(row.workflow_instance_id || "").slice(0, 8) || "—"}</dd></div>
      </dl>

      {row.tags && row.tags.xdoc && (
        <p className="text-sm mb-3">
          <span style={{ color: "#5C6660" }}>tagged: </span>
          <span className="font-mono" style={{ color: "#8A6D3B" }}>{row.tags.xdoc}{row.tags.xdoc_no ? `:${row.tags.xdoc_no}` : ""}</span>
          <span className="text-xs" style={{ color: "#5C6660" }}> (v{row.tags.tag_version})</span>
        </p>
      )}

      {row.deliveries && row.deliveries.length > 0 && (
        <div className="mb-3">
          <h4 className="text-xs mb-1" style={{ color: "#8A6D3B" }}>deliveries</h4>
          {row.deliveries.map((d) => (
            <p key={d.delivery_id} className="text-xs font-mono" style={{ color: "#5C6660" }}>
              {d.recipient} · copy {(d.copy_sha256 || "").slice(0, 12)}… · {(d.delivered_at || "").slice(0, 19)}
            </p>
          ))}
        </div>
      )}

      <h4 className="text-xs mb-1" style={{ color: "#8A6D3B" }}>trace</h4>
      <table className="w-full text-xs">
        <tbody className="font-mono">
          {(row.trace || []).map((t) => (
            <tr key={t.trace_id} style={{ borderBottom: "1px solid #DBD8CB" }}>
              <td className="py-1 w-32" style={{ color: "#1C2B2E" }}>{t.event}</td>
              <td className="py-1 w-24" style={{ color: "#5C6660" }}>{t.actor}</td>
              <td className="py-1" style={{ color: "#5C6660" }}>
                {t.detail ? JSON.stringify(t.detail).slice(0, 92) : ""}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function MailModule() {
  const [summary, setSummary] = useState(null);
  const [messages, setMessages] = useState([]);
  const [log, setLog] = useState([]);
  const [report, setReport] = useState(null);
  const [reports, setReports] = useState([]);
  const [validator, setValidator] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));

  const load = () =>
    Promise.all([
      apiGet(`/ingest/mail/summary?date=${date}`, null),
      apiGet("/ingest/mail?limit=40", { messages: [] }),
      apiGet("/ingest/mail/log?limit=20", { decisions: [] }),
      apiGet("/ingest/mail/reports?status=pending_validation&limit=25", { reports: [] }),
    ]).then(([s, m, l, r]) => {
      setSummary(s);
      setMessages(m.messages || []);
      setLog(l.decisions || []);
      setReports(r.reports || []);
    });

  useEffect(() => { load(); }, [date]);

  const openReport = (reportId) => {
    setError(null);
    apiGet(`/ingest/mail/reports/${reportId}`, null)
      .then((r) => { setReport(r); setValidator((r.validators || [])[0] || ""); })
      .catch(() => setError("Report not found"));
  };

  const decide = (decision) => {
    setBusy(true);
    setError(null);
    apiPost(`/ingest/mail/reports/${report.report_id}/validate`, { validator, decision, note })
      .then(() => { setReport(null); setNote(""); return load(); })
      .catch((err) => setError(err.message))
      .finally(() => setBusy(false));
  };

  const pendingReports = (reports || []).filter((r) => r.status === "pending_validation");

  return (
    <Section title="Mail" subtitle="One catch-all mailbox. The sender is the identity; the workstation is named inside the message.">
      <div className="flex items-center gap-4 mb-6 text-sm">
        <input
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          className="px-3 py-1 font-mono text-sm"
          style={{ border: "1px solid #C9C6B8", backgroundColor: "#F2F0E7" }}
        />
        <span className="font-mono text-xs" style={{ color: summary && summary.complete ? "#2E4A3A" : "#7A5C2E" }}>
          {!summary ? "—" : summary.complete ? "day signed off" : `${summary.awaiting_validation} awaiting a signature`}
        </span>
        {summary && summary.plant && (
          <span className="ml-auto font-mono text-xs" style={{ color: "#5C6660" }}>
            validated conversion cost {summary.plant.total_conversion_cost} (minor units)
          </span>
        )}
      </div>

      <div className="grid grid-cols-1 gap-8" style={{ gridTemplateColumns: "1.2fr 1fr" }}>
        <div>
          <Label>Stations</Label>
          {summary && summary.stations.length === 0 && <p className="text-xs" style={{ color: "#5C6660" }}>Nothing reported for this day.</p>}
          {(summary && summary.stations || []).map((s) => (
            <div key={s.work_center} className="py-2 mb-2" style={{ borderBottom: "1px solid #E2DFD2" }}>
              <div className="flex items-center gap-3 text-sm">
                <span className="font-mono">{s.work_center}</span>
                <span style={{ color: "#2E4A3A" }}>{s.validated} validated</span>
                <span style={{ color: "#7A5C2E" }}>{s.pending} pending</span>
                {s.rejected > 0 && <span style={{ color: "#7A2E2E" }}>{s.rejected} rejected</span>}
                <span className="ml-auto font-mono text-xs" style={{ color: "#5C6660" }}>{s.units_produced} units</span>
              </div>
              <div className="text-xs mt-1" style={{ color: "#5C6660" }}>
                machine {s.machine_minutes} min · labour {s.labor_minutes} min · signs off: {(s.validators || []).join(", ") || "nobody provisioned"}
              </div>
            </div>
          ))}

          <div className="mt-6">
            <Label>Awaiting a signature</Label>
            {pendingReports.length === 0 && <p className="text-xs" style={{ color: "#5C6660" }}>Nothing to validate.</p>}
            {pendingReports.map((r) => (
              <button
                key={r.report_id}
                onClick={() => openReport(r.report_id)}
                className="w-full text-left py-2 text-xs"
                style={{ borderBottom: "1px solid #E2DFD2", color: "#1C2B2E" }}
              >
                <span className="font-mono">{r.work_center_code}</span> · {r.report_date} · WO {r.work_order_ref || "—"} ·{" "}
                {r.units_produced} produced · claimed by {r.sender_name}
                <span className="ml-2" style={{ color: "#7A5C2E" }}>needs {r.validators.join(", ") || "a validator"}</span>
              </button>
            ))}
          </div>
        </div>

        <div>
          <Label>Mailbox</Label>
          <div className="max-h-64 overflow-y-auto">
            {messages.length === 0 && <p className="text-xs" style={{ color: "#5C6660" }}>No mail yet. Point a workstation at SMTP 127.0.0.1:2525.</p>}
            {messages.map((m) => (
              <div key={m.message_id} className="py-2" style={{ borderBottom: "1px solid #E2DFD2" }}>
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-mono">{m.from_addr}</span>
                  <span className="ml-auto font-mono" style={{ color: m.classification === "unknown_sender" || m.classification === "other" ? "#7A2E2E" : "#5C6660" }}>
                    {m.classification || "unclassified"}
                  </span>
                </div>
                <div className="text-sm truncate">{m.subject || "(no subject)"}</div>
              </div>
            ))}
          </div>

          <div className="mt-6">
            <Label>Decisions, refusals included</Label>
            <div className="max-h-48 overflow-y-auto">
              {log.map((d) => (
                <div key={d.log_id} className="text-xs py-1 flex items-center gap-2" style={{ borderBottom: "1px solid #E2DFD2" }}>
                  <span className="font-mono" style={{ color: ["not_authorised", "unknown_sender"].includes(d.decision) ? "#7A2E2E" : "#1C2B2E" }}>{d.decision}</span>
                  <span className="font-mono" style={{ color: "#5C6660" }}>{d.sender_addr || "—"}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {error && <p className="text-xs mt-4" style={{ color: "#7A2E2E" }}>{error}</p>}

      {report && (
        <div className="mt-8 p-4" style={{ border: "1px solid #1C2B2E", backgroundColor: "#FAF8F1" }}>
          <div className="flex items-center gap-3 mb-3">
            <span className="font-mono text-sm">{report.work_center_code} · {report.report_date}</span>
            <span className="ml-auto text-xs font-mono" style={{ color: "#5C6660" }}>claimed by {report.sender_name}</span>
          </div>
          <div className="text-xs mb-3 font-mono" style={{ color: "#5C6660" }}>
            WO {report.work_order_ref || "—"} · {report.units_produced} produced · {report.units_scrapped || 0} scrapped ·{" "}
            {report.machine_minutes} machine min · {report.labor_minutes} labour min · operator {report.operator || "—"}
          </div>
          <div className="flex items-center gap-3">
            <input
              placeholder="validator"
              value={validator}
              onChange={(e) => setValidator(e.target.value)}
              className="px-2 py-1 font-mono text-xs"
              style={{ border: "1px solid #C9C6B8", backgroundColor: "#F2F0E7" }}
            />
            <input
              placeholder="note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className="px-2 py-1 text-xs flex-1"
              style={{ border: "1px solid #C9C6B8", backgroundColor: "#F2F0E7" }}
            />
            <button disabled={busy} onClick={() => decide("validated")} className="px-3 py-1 text-xs" style={{ backgroundColor: "#2E4A3A", color: "#F2F0E7" }}>
              Accept
            </button>
            <button disabled={busy} onClick={() => decide("rejected")} className="px-3 py-1 text-xs" style={{ backgroundColor: "#7A2E2E", color: "#F2F0E7" }}>
              Reject
            </button>
          </div>
          <p className="text-xs mt-3" style={{ color: "#5C6660" }}>
            Accepting creates the booking and the cost. The reporter cannot sign their own report.
          </p>
        </div>
      )}
    </Section>
  );
}

function SecretaryModule() {
  const [data, setData] = useState(null);
  const [corridor, setCorridor] = useState("all");
  const [selected, setSelected] = useState(null);
  const [chain, setChain] = useState(null);

  useEffect(() => {
    Promise.all([apiGet("/ingest/hs/registry", null), apiGet("/ingest/hs/trace/verify", null)])
      .then(([reg, c]) => { setData(reg); setChain(c); });
  }, []);

  if (!data) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading register…</span></div>;
  }

  const entries = (data.entries || []).filter((e) => corridor === "all" || e.corridor === corridor);

  return (
    <Section title="House Secretary" subtitle="Every document that entered or left, with its immutable ID, custodian and trace">
      <div className="flex gap-6 items-center mb-6 text-sm">
        {["all", "in", "out", "internal"].map((c) => (
          <button
            key={c}
            onClick={() => { setCorridor(c); setSelected(null); }}
            className="px-3 py-1 rounded text-sm"
            style={{
              color: corridor === c ? "#F2F0E7" : "#1C2B2E",
              backgroundColor: corridor === c ? "#1C2B2E" : "#F2F0E7",
              border: "1px solid #C9C6B8",
            }}
          >
            {c}
          </button>
        ))}
        <span className="ml-auto font-mono text-xs" style={{ color: chain && chain.ok ? "#2E4A3A" : "#7A2E2E" }}>
          trace chain {chain && chain.ok ? `intact (${chain.count})` : "BROKEN"}
        </span>
      </div>

      <p className="text-xs mb-4" style={{ color: "#5C6660" }}>
        places: {(data.places || []).map((p) => p.place_code).join(" · ")}
      </p>

      {entries.length === 0 ? (
        <p className="text-sm" style={{ color: "#5C6660" }}>Nothing in the register yet.</p>
      ) : (
        <table className="w-full text-sm mb-6">
          <thead>
            <tr className="text-xs" style={{ color: "#5C6660", borderBottom: "1px solid #C9C6B8" }}>
              <th className="text-left py-2 font-normal">ID</th>
              <th className="text-left py-2 font-normal">subject</th>
              <th className="text-left py-2 font-normal">state</th>
              <th className="text-left py-2 font-normal">held by</th>
              <th className="text-left py-2 font-normal">tagged</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr
                key={e.hs_id}
                onClick={() => setSelected(e.hs_id === selected ? null : e.hs_id)}
                className="cursor-pointer"
                style={{ borderBottom: "1px solid #DBD8CB", backgroundColor: e.hs_id === selected ? "#F2F0E7" : "transparent" }}
              >
                <td className="py-2 font-mono text-xs" style={{ color: "#1C2B2E" }}>{e.hs_id}</td>
                <td className="py-2" style={{ color: "#1C2B2E" }}>{(e.subject || e.counterparty_name || "—").slice(0, 40)}</td>
                <td className="py-2 text-xs" style={{ color: HS_STATE[e.state] || "#5C6660" }}>{e.state}</td>
                <td className="py-2 text-xs" style={{ color: "#5C6660" }}>{e.assignee || "—"}</td>
                <td className="py-2 font-mono text-xs" style={{ color: "#8A6D3B" }}>
                  {e.tags && e.tags.xdoc ? e.tags.xdoc : "untagged"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {selected && <SecretaryDetail hsId={selected} />}
    </Section>
  );
}


// ============================================================================
// People & Permissions — who exists, what they are, what they may do.
//
// The platform enforced permissions from the first security wave, but they were declared in
// `persons.role` (a seed script) and KERNEL_SCOPE_GRANTS (an env var): a role could not be declared
// in the product and a permission could not be granted without editing .env and restarting.
//
// This screen is that missing layer. Three ideas, and the order on screen follows the model:
//
//   1. the people — declared here, with a role, an optional PIN and optional extra permissions;
//   2. the roles — each holding a set of permissions, editable as a matrix;
//   3. the log — every declaration, by whom, and why, append-only.
//
// What it refuses to do is as important: the last person holding `admin` cannot be deactivated,
// downgraded or stripped, because that would leave a platform nobody can administer.
// ============================================================================
function PeopleModule({ me }) {
  const [state, setState] = useState(null);
  const [audit, setAudit] = useState([]);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ name: "", role: "accounting", email: "", pin: "", scopes: [] });
  const [editing, setEditing] = useState(null); // { person, scopes: [], reason: "" }
  // Deactivated people are kept (a person is never deleted — their declarations and audit trail
  // stay), but they are hidden by default: a list that mixes the roster with history is a list
  // nobody reads.
  const [showInactive, setShowInactive] = useState(false);

  const load = () => {
    apiGet(`/people?include_inactive=${showInactive ? 1 : 0}`, null)
      .then((data) => {
        if (!data) {
          setError("the people list needs the admin permission");
          return;
        }
        setState(data);
      })
      .catch((err) => setError(err.message));
    apiGet("/people/audit?limit=12", null)
      .then((data) => setAudit(data?.entries || []))
      .catch(() => {});
  };
  useEffect(load, [showInactive]);

  const call = async (method, path, body) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const r = await fetch(`${API_BASE}${path}`, {
        method,
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: body ? JSON.stringify(body) : undefined,
      });
      handleUnauthorized(r);
      const payload = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(payload.error || `HTTP ${r.status}`);
      setNotice(payload.note || "Saved.");
      load();
      return payload;
    } catch (err) {
      setError(err.message);
      return null;
    } finally {
      setBusy(false);
    }
  };

  if (error && !state) {
    return <Section title="People & Permissions" subtitle="Declaring people, roles and permissions"><div className="text-sm" style={{ color: "#7A2E2E" }}>{error}</div></Section>;
  }
  if (!state) {
    return <div className="flex items-center justify-center h-32"><span className="text-sm font-mono" style={{ color: "#5C6660" }}>Loading people…</span></div>;
  }

  const scopeByCode = new Map((state.scopes || []).map((scope) => [scope.scope, scope]));
  const declare = async () => {
    const created = await call("POST", "/people", { ...form, reason: "declared in the People screen" });
    if (created) setForm({ name: "", role: "accounting", email: "", pin: "", scopes: [] });
  };
  const saveScopes = async () => {
    const updated = await call("PUT", `/people/${editing.person.person_id}/scopes`, { scopes: editing.scopes, reason: editing.reason });
    if (updated) setEditing(null);
  };

  const cell = { border: "1px solid #C9C6B8", backgroundColor: "#fff", padding: "5px 8px", fontSize: 12 };
  const sectionLabel = { color: "#5C6660", fontSize: 11, textTransform: "uppercase", letterSpacing: "0.06em" };

  return (
    <Section
      title="People & Permissions"
      subtitle="Who exists, which role they hold, and exactly which permissions that gives them. Declared here — not in a seed script or an environment variable."
    >
      {error && <div className="mb-4 px-3 py-2 text-xs" style={{ border: "1px solid #7A2E2E", backgroundColor: "#F3E6E4", color: "#7A2E2E" }}>{error}</div>}
      {notice && <div className="mb-4 px-3 py-2 text-xs" style={{ border: "1px solid #3F6B45", backgroundColor: "#EAF1E9", color: "#2F5434" }}>{notice}</div>}

      <div className="grid grid-cols-3 gap-8">
        <div className="col-span-2">
          <div className="mb-2 flex items-baseline justify-between">
            <span style={sectionLabel}>People</span>
            <label className="text-xs flex items-center gap-1" style={{ color: "#5C6660" }}>
              <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
              show deactivated
            </label>
          </div>
          <table className="w-full text-xs">
            <thead>
              <tr style={{ borderBottom: "1px solid #C9C6B8" }}>
                <th className="text-left py-2 font-normal" style={{ color: "#5C6660" }}>Name</th>
                <th className="text-left py-2 font-normal" style={{ color: "#5C6660" }}>Role</th>
                <th className="text-left py-2 font-normal" style={{ color: "#5C6660" }}>Permissions</th>
                <th className="text-left py-2 font-normal" style={{ color: "#5C6660" }}>Signs in</th>
                <th className="text-right py-2 font-normal" style={{ color: "#5C6660" }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {state.people.map((person) => (
                <tr key={person.person_id} style={{ borderBottom: "1px solid #DBD8CB", opacity: person.active ? 1 : 0.5 }}>
                  <td className="py-2" style={{ color: "#1C2B2E" }}>
                    {person.name}
                    {me && me.name === person.name ? <span className="ml-2 text-xs" style={{ color: "#8A6D3B" }}>(you)</span> : null}
                    <div className="text-xs font-mono" style={{ color: "#8A8F89" }}>{person.email || "no address"}</div>
                  </td>
                  <td className="py-2">
                    <select
                      value={person.role}
                      disabled={busy || !person.active}
                      onChange={(e) => call("PATCH", `/people/${person.person_id}`, { role: e.target.value, reason: "role changed in the People screen" })}
                      style={{ ...cell, padding: "2px 4px" }}
                    >
                      {state.roles.map((role) => (
                        <option key={role.role} value={role.role}>{role.label}</option>
                      ))}
                    </select>
                  </td>
                  <td className="py-2 font-mono" style={{ color: "#5C6660" }}>
                    {person.scopes.join(" · ") || "—"}
                    {person.scopeSources.person.length > 0 && (
                      <div style={{ color: "#8A6D3B" }}>+ extra: {person.scopeSources.person.join(", ")}</div>
                    )}
                    {person.scopeSources.deployment.length > 0 && (
                      <div style={{ color: "#8A8F89" }}>+ deployment: {person.scopeSources.deployment.join(", ")}</div>
                    )}
                  </td>
                  <td className="py-2 text-xs" style={{ color: person.hasCredential ? "#3F6B45" : "#8A8F89" }}>
                    {person.hasCredential ? "yes" : "no PIN"}
                    {person.activeSessions > 0 ? ` · ${person.activeSessions} session(s)` : ""}
                  </td>
                  <td className="py-2 text-right whitespace-nowrap">
                    <button className="text-xs mr-2" style={{ color: "#1C2B2E" }} onClick={() => setEditing({ person, scopes: person.scopeSources.person, reason: "" })}>permissions</button>
                    <button
                      className="text-xs mr-2"
                      style={{ color: "#1C2B2E" }}
                      onClick={() => {
                        const pin = window.prompt(`New PIN for ${person.name} (at least 4 characters)`);
                        if (pin) call("POST", `/people/${person.person_id}/pin`, { pin });
                      }}
                    >
                      PIN
                    </button>
                    <button
                      className="text-xs"
                      style={{ color: person.active ? "#7A2E2E" : "#3F6B45" }}
                      onClick={() => call("PATCH", `/people/${person.person_id}`, { active: !person.active, reason: "changed in the People screen" })}
                    >
                      {person.active ? "deactivate" : "reactivate"}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {editing && (
            <div className="mt-6 p-4" style={{ border: "1px solid #C9C6B8", backgroundColor: "#fff" }}>
              <div className="text-sm mb-3" style={{ color: "#1C2B2E" }}>
                Extra permissions for <span className="font-semibold">{editing.person.name}</span>
                <span className="text-xs ml-2" style={{ color: "#5C6660" }}>on top of the role "{editing.person.roleLabel}"</span>
              </div>
              <div className="flex flex-wrap gap-3 mb-3">
                {state.scopes.map((scope) => {
                  const fromRole = editing.person.scopeSources.role.includes(scope.scope);
                  const checked = editing.scopes.includes(scope.scope);
                  return (
                    <label key={scope.scope} className="text-xs flex items-center gap-1" style={{ color: fromRole ? "#8A8F89" : "#1C2B2E" }}>
                      <input
                        type="checkbox"
                        checked={checked || fromRole}
                        disabled={fromRole}
                        onChange={(e) =>
                          setEditing({
                            ...editing,
                            scopes: e.target.checked ? [...editing.scopes, scope.scope] : editing.scopes.filter((s) => s !== scope.scope),
                          })
                        }
                      />
                      {scope.label}
                      {fromRole ? " (role)" : ""}
                    </label>
                  );
                })}
              </div>
              <input
                value={editing.reason}
                onChange={(e) => setEditing({ ...editing, reason: e.target.value })}
                placeholder="Why? (required — the log is the record of why somebody has the power)"
                className="w-full mb-3"
                style={cell}
              />
              <button
                className="px-3 py-1 text-xs"
                style={{ backgroundColor: editing.reason.trim() ? "#1C2B2E" : "#C9C6B8", color: "#fff" }}
                disabled={busy || !editing.reason.trim()}
                onClick={saveScopes}
              >
                Save permissions
              </button>
              <button className="ml-3 text-xs" style={{ color: "#5C6660" }} onClick={() => setEditing(null)}>cancel</button>
            </div>
          )}
        </div>

        <div>
          <div className="mb-2" style={sectionLabel}>Declare a person</div>
          <div className="grid gap-2 mb-3">
            <input style={cell} placeholder="Full name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <input style={cell} placeholder="Address (optional)" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            <select style={cell} value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
              {state.roles.map((role) => (<option key={role.role} value={role.role}>{role.label}</option>))}
            </select>
            <input style={cell} placeholder="PIN (optional, at least 4 characters)" value={form.pin} onChange={(e) => setForm({ ...form, pin: e.target.value })} />
            <div className="text-xs" style={{ color: "#5C6660" }}>Extra permissions</div>
            <div className="flex flex-wrap gap-2">
              {state.scopes.map((scope) => (
                <label key={scope.scope} className="text-xs flex items-center gap-1" style={{ color: "#1C2B2E" }}>
                  <input
                    type="checkbox"
                    checked={form.scopes.includes(scope.scope)}
                    onChange={(e) =>
                      setForm({ ...form, scopes: e.target.checked ? [...form.scopes, scope.scope] : form.scopes.filter((s) => s !== scope.scope) })
                    }
                  />
                  {scope.label}
                </label>
              ))}
            </div>
            <button
              className="px-3 py-2 text-xs"
              style={{ backgroundColor: form.name.trim() ? "#1C2B2E" : "#C9C6B8", color: "#fff" }}
              disabled={busy || !form.name.trim()}
              onClick={declare}
            >
              {busy ? "Saving…" : "Declare person"}
            </button>
          </div>

          <div className="mt-6 mb-2" style={sectionLabel}>Roles and their permissions</div>
          <div className="grid gap-2">
            {state.roles.map((role) => (
              <div key={role.role} className="text-xs" style={{ borderBottom: "1px solid #DBD8CB", paddingBottom: 6 }}>
                <div className="flex items-baseline justify-between">
                  <span style={{ color: "#1C2B2E" }}>{role.label}</span>
                  <span className="font-mono" style={{ color: "#8A8F89" }}>{role.role} · {role.holders} holder(s)</span>
                </div>
                <div className="flex flex-wrap gap-1 mt-1">
                  {role.scopes.map((scope) => (
                    <button
                      key={scope}
                      title="click to revoke"
                      className="px-1 font-mono"
                      style={{ border: "1px solid #C9C6B8", color: "#5C6660", fontSize: 10 }}
                      onClick={() => call("PUT", `/security/roles/${role.role}/scopes`, { scope, granted: false, reason: "revoked in the People screen" })}
                    >
                      {scope}
                    </button>
                  ))}
                  <select
                    className="font-mono"
                    style={{ border: "1px dashed #C9C6B8", color: "#5C6660", fontSize: 10 }}
                    value=""
                    onChange={(e) => e.target.value && call("PUT", `/security/roles/${role.role}/scopes`, { scope: e.target.value, granted: true, reason: "granted in the People screen" })}
                  >
                    <option value="">+ grant…</option>
                    {state.scopes.filter((scope) => !role.scopes.includes(scope.scope)).map((scope) => (
                      <option key={scope.scope} value={scope.scope}>{scope.scope}</option>
                    ))}
                  </select>
                </div>
              </div>
            ))}
          </div>

          <div className="mt-6 mb-2" style={sectionLabel}>Declaration log</div>
          <table className="w-full text-xs font-mono">
            <tbody>
              {audit.map((entry) => (
                <tr key={entry.audit_id} style={{ borderBottom: "1px solid #DBD8CB" }}>
                  <td className="py-1" style={{ color: "#8A8F89" }}>{String(entry.at).slice(5, 16)}</td>
                  <td className="py-1" style={{ color: "#1C2B2E" }}>{entry.action}</td>
                  <td className="py-1" style={{ color: "#5C6660" }}>{entry.subject}</td>
                  <td className="py-1" style={{ color: "#8A8F89" }}>{entry.actor}</td>
                </tr>
              ))}
              {audit.length === 0 && <tr><td className="py-2" style={{ color: "#8A8F89" }}>nothing declared yet</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </Section>
  );
}


// ============================================================================
// Retrieval & Indexing — read-only observability.
//
// Every value comes from /api/observability/retrieval. Nothing is fabricated: a section the API reports as
// unavailable, not_measured, failed or stale is rendered as such, never as zero or as a green tick.
// ============================================================================
function ObsBadge({ state }) {
  var map = {
    available: "bg-emerald-100 text-emerald-800",
    idle: "bg-slate-200 text-slate-700",
    active: "bg-blue-100 text-blue-800",
    not_measured: "bg-amber-100 text-amber-800",
    unavailable: "bg-slate-200 text-slate-600",
    failed: "bg-rose-100 text-rose-800",
    stale: "bg-amber-100 text-amber-800",
  };
  return (
    <span className={"px-2 py-0.5 rounded text-[10px] font-semibold uppercase " + (map[state] || "bg-slate-100 text-slate-600")}>
      {String(state || "unknown").replace("_", " ")}
    </span>
  );
}

function ObsPanel({ title, state, children, note }) {
  return (
    <div className="border border-slate-200 rounded-lg bg-white">
      <div className="flex items-center justify-between px-4 py-2 border-b border-slate-100">
        <div className="text-sm font-semibold text-slate-800">{title}</div>
        <ObsBadge state={state} />
      </div>
      <div className="p-4 text-sm text-slate-700">{children}{note && <div className="mt-2 text-[11px] text-slate-500">{note}</div>}</div>
    </div>
  );
}

function Metric({ label, value, hint }) {
  return (
    <div className="border border-slate-100 rounded p-3">
      <div className="text-[10px] uppercase tracking-wide text-slate-500">{label}</div>
      <div className="text-lg font-semibold text-slate-900">{value === null || value === undefined ? "n/a" : value}</div>
      {hint && <div className="text-[11px] text-slate-500">{hint}</div>}
    </div>
  );
}

function RetrievalIndexingModule() {
  var [data, setData] = React.useState(null);
  var [error, setError] = React.useState(null);
  var [fetchedAt, setFetchedAt] = React.useState(null);
  var [lang, setLang] = React.useState("en");
  var [config, setConfig] = React.useState("hybrid");

  React.useEffect(function () {
    var alive = true;
    function load() {
      apiGet("/observability/retrieval", null)
        .then(function (d) { if (alive) { setData(d); setError(null); setFetchedAt(Date.now()); } })
        .catch(function (e) { if (alive) setError(e && e.message ? e.message : "request failed"); });
    }
    load();
    var timer = setInterval(load, 5000);
    return function () { alive = false; clearInterval(timer); };
  }, []);

  var ageSec = fetchedAt ? Math.round((Date.now() - fetchedAt) / 1000) : null;
  var stale = ageSec !== null && ageSec > 15;
  var idx = (data && data.index) || { state: "unavailable" };
  var active = (idx.active && idx.active[0]) || null;
  var candidate = (idx.candidate && idx.candidate[0]) || null;
  var pop = (data && data.population) || { state: "unavailable" };
  var jobs = (data && data.jobs) || { state: "unavailable" };
  var worker = (data && data.worker) || { state: "unavailable" };
  var evaluation = (data && data.evaluation) || { state: "unavailable" };

  return (
    <Section title="Retrieval & Indexing" subtitle="Live, read-only view of the indexing pipeline and retrieval evaluation">
      <div className="flex items-center gap-3 mb-4">
        <ObsBadge state={error ? "failed" : stale ? "stale" : "available"} />
        <span className="text-xs text-slate-600">
          {error ? ("Last request failed: " + error) : fetchedAt ? ("Updated " + ageSec + "s ago — refreshes every 5s") : "Loading…"}
        </span>
        <span className="text-xs text-slate-500">Environment: {data ? data.environment : "unknown"}</span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-4">
        <ObsPanel title="Index" state={idx.state}
          note={active ? ("Active version " + active.index_version + (candidate ? ", candidate " + candidate.index_version : ", no candidate")) : "No active index version"}>
          <div className="grid grid-cols-2 gap-2">
            <Metric label="Active version" value={active ? active.index_version : "none"} />
            <Metric label="Candidate" value={candidate ? candidate.index_version : "none"} />
            <Metric label="Embedding model" value={active ? (active.embedding_model_id || "lexical-only") : "n/a"} />
            <Metric label="Vectors" value={active ? active.vector_count : null} />
          </div>
        </ObsPanel>

        <ObsPanel title="Population" state={pop.state}>
          {pop.state === "available" ? (
            <div className="grid grid-cols-2 gap-2">
              <Metric label="Nodes" value={pop.totals.nodes} />
              <Metric label="Embedded" value={pop.totals.embedded} />
              <Metric label="Missing" value={pop.totals.nodes - pop.totals.embedded} />
              <Metric label="Superseded" value={pop.totals.superseded} />
            </div>
          ) : <div className="text-slate-500">Not available for this database.</div>}
        </ObsPanel>

        <ObsPanel title="Worker" state={worker.state}
          note={worker.note}>
          <div className="grid grid-cols-2 gap-2">
            <Metric label="Status" value={worker.status || "unknown"} hint="idle ≠ stopped" />
            <Metric label="Active jobs" value={worker.active_jobs} />
            <Metric label="Queue depth" value={worker.queue_depth} />
            <Metric label="Expired leases" value={worker.expired_leases} />
          </div>
        </ObsPanel>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-4">
        <ObsPanel title="Live indexing activity" state={jobs.state}>
          {jobs.inflight && jobs.inflight.length ? (
            <table className="w-full text-xs">
              <thead className="text-slate-500 text-left">
                <tr><th>Document</th><th>State</th><th>Attempts</th><th>Organisation</th><th>Updated</th></tr>
              </thead>
              <tbody>
                {jobs.inflight.map(function (j) {
                  return (
                    <tr key={j.id} className="border-t border-slate-100">
                      <td className="py-1 font-mono">{j.document_id || "—"}</td>
                      <td>{j.state}</td>
                      <td>{j.attempts}</td>
                      <td className="font-mono">{String(j.organisation_id || "shared").slice(0, 8)}</td>
                      <td>{j.updated_at ? new Date(j.updated_at).toLocaleTimeString() : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : <div className="text-slate-500 text-xs">No pending or processing jobs.</div>}
          <div className="mt-2 flex gap-3 text-[11px] text-slate-500">
            {(jobs.by_state || []).map(function (r) { return <span key={r.state + r.error_class}>{r.state}: {r.n}</span>; })}
          </div>
        </ObsPanel>

        <ObsPanel title="Retrieval performance" state={data ? data.retrieval.state : "unavailable"}
          note="Query latency is not instrumented in this build; the panel states that rather than showing zero.">
          <div className="flex gap-2 mb-2 text-xs">
            <select value={lang} onChange={function (e) { setLang(e.target.value); }} className="border rounded px-2 py-1">
              <option value="en">English</option>
              <option value="es">Spanish</option>
            </select>
            <select value={config} onChange={function (e) { setConfig(e.target.value); }} className="border rounded px-2 py-1">
              <option value="lexical">Lexical</option>
              <option value="semantic">Semantic</option>
              <option value="hybrid">Hybrid</option>
            </select>
            <span className="text-slate-400">filter: {lang}/{config}</span>
          </div>
          <MetricsUnavailable />
        </ObsPanel>
      </div>

      <DocUnderstandingPanels documents={data && data.documents} />

      <ObsPanel title="Evaluation history" state={evaluation.state} note="Persian is excluded from this stage's evaluation scope by authorisation.">
        {evaluation.state === "available" && evaluation.runs && evaluation.runs.length ? (
          <table className="w-full text-xs">
            <thead className="text-slate-500 text-left">
              <tr><th>Run</th><th>Dataset</th><th>Split</th><th>Embedder</th><th>hit@5</th><th>MRR</th><th>P@5</th><th>R@5</th><th>Passed</th></tr>
            </thead>
            <tbody>
              {evaluation.runs.map(function (r) {
                return (
                  <tr key={r.eval_run_id} className="border-t border-slate-100">
                    <td className="py-1">{r.eval_run_id}</td>
                    <td>{r.dataset} {r.dataset_version || ""}</td>
                    <td>{r.split}</td>
                    <td className="font-mono">{r.embedder || "none"}</td>
                    <td>{r.hit_rate_at_5 === null || r.hit_rate_at_5 === undefined ? "n/e" : Number(r.hit_rate_at_5).toFixed(3)}</td>
                    <td>{r.mrr === null || r.mrr === undefined ? "n/e" : Number(r.mrr).toFixed(3)}</td>
                    <td>{r.precision_at_5 === null || r.precision_at_5 === undefined ? "n/e" : Number(r.precision_at_5).toFixed(3)}</td>
                    <td>{r.recall_at_5 === null || r.recall_at_5 === undefined ? "n/e" : Number(r.recall_at_5).toFixed(3)}</td>
                    <td>{r.passed === null || r.passed === undefined ? "n/e" : (r.passed ? "yes" : "no")}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : <div className="text-slate-500 text-xs">No evaluation runs recorded in this database.</div>}
      </ObsPanel>
    </Section>
  );
}

function DocUnderstandingPanels({ documents }) {
  var d = documents || { state: "unavailable" };
  var byStatus = d.documents_by_status || [];
  var failures = d.failures || { by_class: [], pending_review: null, recurring: [] };
  var total = byStatus.reduce(function (a, r) { return a + r.n; }, 0);
  return (
    <div className="mt-4">
      <div className="text-sm font-semibold text-slate-800 mb-2">Document Understanding &amp; Xdocs Diagnostics</div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-4">
        <ObsPanel title="Pipeline" state={d.state}
          note={d.state === "available" ? d.note : null}>
          <div className="grid grid-cols-2 gap-2">
            <Metric label="Documents" value={d.state === "available" ? total : null} />
            <Metric label="Failures recorded" value={d.state === "available" ? failures.by_class.reduce(function (a, r) { return a + r.n; }, 0) : null} />
            <Metric label="Awaiting HIL" value={failures.pending_review} />
            <Metric label="Recurring classes" value={failures.recurring ? failures.recurring.length : null} />
          </div>
          <div className="mt-2 text-[11px] text-slate-500">
            {byStatus.length ? byStatus.map(function (r) { return r.status + ": " + r.n; }).join(" · ") : "No documents in the workflow store."}
          </div>
        </ObsPanel>

        <ObsPanel title="Failure distribution" state={d.state}>
          {failures.by_class && failures.by_class.length ? (
            <table className="w-full text-xs">
              <thead className="text-slate-500 text-left"><tr><th>Class</th><th>Count</th></tr></thead>
              <tbody>
                {failures.by_class.map(function (r) {
                  return <tr key={r.classification} className="border-t border-slate-100">
                    <td className="py-1">{r.classification}</td><td>{r.n}</td></tr>;
                })}
              </tbody>
            </table>
          ) : <div className="text-slate-500 text-xs">No failures recorded. An empty table is not evidence that the pipeline is correct.</div>}
        </ObsPanel>

        <ObsPanel title="Extraction experiments" state={(d.experiments && d.experiments.state) || "unavailable"}
          note="Measured against independently transcribed ground truth by scripts/audit-documents.js. Experimental rows are not active configuration.">
          {d.experiments && d.experiments.state === "available" && d.experiments.rows.length ? (
            <table className="w-full text-xs">
              <thead className="text-slate-500 text-left">
                <tr><th>Extractor</th><th>Vendor</th><th>Items</th><th>False</th><th>Tables</th><th>Mode</th></tr>
              </thead>
              <tbody>
                {d.experiments.rows.slice(0, 4).map(function (r) {
                  var m = {};
                  try { m = JSON.parse(r.metrics); } catch (e) { m = {}; }
                  var experimental = r.extractor !== "heuristic-v1";
                  return (
                    <tr key={r.experiment_id} className="border-t border-slate-100">
                      <td className="py-1">{r.extractor}{experimental ? <span className="ml-1 text-[9px] text-amber-700">experimental</span> : null}</td>
                      <td>{m.vendor_correct}/{m.vendor_total}</td>
                      <td>{m.item_completeness === null || m.item_completeness === undefined ? "n/e" : Number(m.item_completeness).toFixed(3)}</td>
                      <td>{m.false_items}</td>
                      <td>{m.tables_detected}</td>
                      <td>{r.docling_mode}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : <div className="text-xs text-slate-500">No experiment recorded yet.</div>}
        </ObsPanel>
      </div>
    </div>
  );
}

// ============================================================================
// Mail Log — every message the loop has seen, read-only. There is no mail client in this view on purpose:
// the mailbox is the transcript, and the dashboard is where the operator watches it.
// ============================================================================
function MailLogModule() {
  var [data, setData] = React.useState(null);
  var [error, setError] = React.useState(null);
  var [at, setAt] = React.useState(null);
  var [openId, setOpenId] = React.useState(null);
  var [detail, setDetail] = React.useState(null);
  var [detailError, setDetailError] = React.useState(null);

  // Clicking a row fetches the full message. The list only carries a snippet; the body is a separate read so the
  // log stays cheap to poll.
  function openMessage(id) {
    if (openId === id) { setOpenId(null); setDetail(null); return; }
    setOpenId(id); setDetail(null); setDetailError(null);
    apiGet("/mail/message/" + encodeURIComponent(id), null)
      .then(function (d) { if (d) setDetail(d); else setDetailError("could not load this message"); })
      .catch(function () { setDetailError("could not load this message"); });
  }

  React.useEffect(function () {
    var alive = true;
    function load() {
      apiGet("/mail/log?limit=100", null)
        .then(function (d) { if (alive && d) { setData(d); setError(null); setAt(Date.now()); } })
        .catch(function () { if (alive) setError("request failed"); });
    }
    load();
    var t = setInterval(load, 5000);
    return function () { alive = false; clearInterval(t); };
  }, []);

  var age = at ? Math.round((Date.now() - at) / 1000) : null;
  var msgs = (data && data.messages) || [];
  return (
    <Section title="Mail Log" subtitle="Read-only transcript of the catch-all mailbox: inbound, outbound and Pat's replies">
      <div className="flex items-center gap-3 mb-3">
        <ObsBadge state={error ? "failed" : !data ? "unavailable" : (age > 15 ? "stale" : "available")} />
        <span className="text-xs text-slate-600">
          {error ? error : at ? "Updated " + age + "s ago — refreshes every 5s" : "Loading…"}
        </span>
        {data ? (
          <span className="text-xs text-slate-500">
            {data.totals.messages} messages · {data.totals.inbound} inbound · {data.totals.outbound} from Pat · {data.totals.unprocessed} unprocessed
          </span>
        ) : null}
      </div>

      {data && data.by_classification && data.by_classification.length ? (
        <div className="mb-3 text-[11px] text-slate-600">
          {data.by_classification.map(function (c) { return <span key={c.classification} className="mr-3">{c.classification}: {c.n}</span>; })}
        </div>
      ) : null}

      <div className="border border-slate-200 rounded-lg overflow-hidden">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 text-slate-500 text-left">
            <tr>
              <th className="px-3 py-2">Received</th><th className="px-3 py-2">From</th><th className="px-3 py-2">To</th>
              <th className="px-3 py-2">Subject</th><th className="px-3 py-2">Class</th><th className="px-3 py-2">State</th><th className="px-3 py-2">Body</th>
            </tr>
          </thead>
          <tbody>
            {msgs.map(function (m) {
              var isPat = m.from_addr === "pat@pat.local";
              return (
                <tr key={m.message_id} onClick={function () { openMessage(m.message_id); }}
                    className={"border-t border-slate-100 cursor-pointer hover:bg-slate-50 " +
                      (isPat ? "bg-emerald-50/40 " : "") + (openId === m.message_id ? "ring-1 ring-inset ring-slate-300" : "")}>
                  <td className="px-3 py-1 text-slate-500 whitespace-nowrap">{String(m.received_at || "").slice(0, 19)}</td>
                  <td className="px-3 py-1 font-mono">{m.from_addr}</td>
                  <td className="px-3 py-1 font-mono">{m.to_addr}</td>
                  <td className="px-3 py-1">{m.subject || "(no subject)"}</td>
                  <td className="px-3 py-1">{m.classification || "—"}</td>
                  <td className="px-3 py-1">{m.processed ? "processed" : "pending"}{m.attachment_count ? " · " + m.attachment_count + " att" : ""}</td>
                  <td className="px-3 py-1 text-slate-600">{String(m.snippet || "").replace(/\s+/g, " ").slice(0, 90)}</td>
                </tr>
              );
            })}
            {msgs.length === 0 ? (
              <tr><td colSpan="7" className="px-3 py-6 text-center text-slate-500">
                {error ? "Could not load the mailbox: " + error + ". Are you signed in?"
                       : !data ? "Loading the mailbox…"
                       : "No mail recorded yet. Send one with: node scripts/mail-send.js --from you@pat.local --to intake@pat.local --subject test --body hello"}
              </td></tr>
            ) : null}
          </tbody>
        </table>
      </div>
      {openId ? (
        <div className="mt-4 border border-slate-300 rounded-lg bg-white">
          <div className="flex items-center justify-between px-4 py-2 border-b border-slate-100">
            <div className="text-sm font-semibold text-slate-800">
              {detail ? (detail.message.subject || "(no subject)") : "Loading message…"}
            </div>
            <button onClick={function () { setOpenId(null); setDetail(null); }} className="text-xs text-slate-500 hover:text-slate-800">close ✕</button>
          </div>
          <div className="p-4">
            {detailError ? <div className="text-xs text-rose-700">{detailError}</div> : null}
            {detail ? (
              <div>
                <div className="text-[11px] text-slate-500 mb-2">
                  <span className="font-mono">{detail.message.from_addr}</span> → <span className="font-mono">{detail.message.to_addr}</span>
                  {" · "}{String(detail.message.received_at || "").slice(0, 19)}
                  {" · "}{detail.message.classification || "—"}
                  {" · "}{detail.message.processed ? "processed" : "pending"}
                  {" · "}{detail.message.size_bytes} bytes
                </div>
                <pre className="text-xs text-slate-800 whitespace-pre-wrap bg-slate-50 border border-slate-100 rounded p-3 max-h-96 overflow-auto">
{detail.message.body_text || "(no body)"}
                </pre>
                {detail.attachments && detail.attachments.length ? (
                  <div className="mt-2 text-[11px] text-slate-600">
                    attachments: {detail.attachments.map(function (a) { return a.filename + " (" + a.mime_type + ", " + a.size_bytes + " B)"; }).join(", ")}
                  </div>
                ) : null}
                {detail.intake && detail.intake.length ? (
                  <div className="mt-2 text-[11px] text-slate-600">
                    intake: {detail.intake.map(function (i) { return (i.decision || "?") + " — " + String(i.detail || "").slice(0, 80); }).join(" | ")}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="mt-2 text-[11px] text-slate-500">
        Click a row to read the whole message. Green rows are messages Pat sent. Nothing here can be edited or deleted.
      </div>
    </Section>
  );
}

function MetricsUnavailable() {
  return (
    <div className="grid grid-cols-3 gap-2">
      {["P50", "P95", "Candidates"].map(function (k) {
        return <Metric key={k} label={k} value="not measured" hint="pending instrumentation" />;
      })}
    </div>
  );
}

function MainPlatform() {
  const [module, setModule] = useState("ledger");
  // Who is signed in, and what they may do. Read from the session at mount and refreshed when a
  // permission change could have happened (a role the shell itself can change).
  const [me, setMe] = useState(null);
  const [overdueCount, setOverdueCount] = useState(FOLLOWUPS.filter((f) => f.overdue).length);

  useEffect(() => {
    apiGet("/session", null)
      .then((data) => {
        if (!data?.person) return;
        setMe({
          name: data.person.name,
          role: data.person.role,
          scopes: data.permissions?.scopes || [],
          declared: data.permissions?.sources?.declared || [],
          deployment: data.permissions?.sources?.deployment || [],
        });
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    apiGet("/followups?status=open", null).then((rows) => {
      if (!rows) return;
      const today = new Date();
      setOverdueCount(rows.filter((f) => f.due_date && new Date(f.due_date) < today).length);
    });
  }, [module]);

  const modules = [
    { id: "ledger", label: "Ledger" },
    { id: "coa", label: "Chart of Accounts" },
    { id: "treasury", label: "Treasury" },
    { id: "warehouse", label: "Warehouse" },
    { id: "whstructure", label: "Warehouse Structure" },
    { id: "documents", label: "Documents" },
    { id: "ingest", label: "Ingest" },
    { id: "secretary", label: "Secretary" },
    { id: "mail", label: "Mail" },
    { id: "maillog", label: "Mail Log" },
    { id: "xdocs", label: "Xdocs & Registry" },
    { id: "jurisdiction", label: "Jurisdiction" },
    { id: "people", label: "People & Permissions" },
    { id: "retrieval", label: "Retrieval & Indexing" },
    { id: "bom", label: "BOM" },
    { id: "pending", label: "Pending" },
    { id: "orgchart", label: "Org Chart" },
    { id: "parties", label: "Vendors & Customers" },
    { id: "followups", label: "Followups" },
    { id: "workflows", label: "Workflows" },
    { id: "amendments", label: "Amendments" },
    { id: "approvals", label: "Approvals" },
    { id: "pat", label: "Pat" },
  ];
  const openFollowups = overdueCount;

  return (
    <div className="min-h-screen w-full flex flex-col" style={{ backgroundColor: "#E8E6DC", fontFamily: "Inter, sans-serif" }}>
      <div className="flex items-center justify-between px-8 py-5" style={{ borderBottom: "1px solid #C9C6B8" }}>
        <div className="flex items-baseline gap-3">
          <img src="/pats-icon.png" alt="" className="w-[125px] h-[125px]" style={{ marginTop: "-4px" }} />
          <span className="text-xl" style={{ fontFamily: "'Source Serif 4', serif", color: "#1C2B2E" }}>Pat</span>
          <span className="text-sm" style={{ color: "#5C6660" }}>ERP core — prototype</span>
        </div>
        {me && (
          <div className="flex items-center gap-3 text-xs">
            <div className="text-right">
              <div style={{ color: "#1C2B2E" }}>{me.name}</div>
              <div className="font-mono" style={{ color: "#5C6660" }}>
                {me.role} · {me.scopes.length} permission{me.scopes.length === 1 ? "" : "s"}
              </div>
            </div>
            <div
              className="px-2 py-1 font-mono"
              title={me.scopes.join(", ") || "no permissions declared"}
              style={{ border: "1px solid #C9C6B8", color: "#5C6660" }}
            >
              {me.scopes.slice(0, 4).join(" · ")}{me.scopes.length > 4 ? ` +${me.scopes.length - 4}` : ""}
            </div>
          </div>
        )}
        {openFollowups > 0 && (
          <div className="px-3 py-1 border rounded-sm text-sm font-mono" style={{ color: "#7A2E2E", borderColor: "#7A2E2E", backgroundColor: "#F3E6E4" }}>
            {openFollowups} overdue followup{openFollowups > 1 ? "s" : ""}
          </div>
        )}
        <button
          onClick={async () => {
            if (!confirm('Reset all panes, conversations, and workflows? This clears everything.')) return;
            try {
              await fetch('/api/reset', { method: 'POST' });
              alert('Reset done — panes restarting. Give them ~5 seconds.');
            } catch(e) { alert('Reset failed: ' + e.message); }
          }}
          className="px-3 py-1 border rounded-sm text-sm font-mono"
          style={{ color: "#5C6660", borderColor: "#C9C6B8", backgroundColor: "transparent" }}
        >
          ↻ Reset
        </button>
      </div>

      <div className="flex flex-1">
        <div className="flex flex-col py-6" style={{ borderRight: "1px solid #C9C6B8", minWidth: "180px" }}>
          {modules.filter((m) => m.id !== "people" || (me && me.scopes.includes("admin"))).map((m) => (
            <button
              key={m.id}
              onClick={() => setModule(m.id)}
              className="flex items-center gap-3 text-left px-6 py-3 text-sm"
              style={{
                color: module === m.id ? "#1C2B2E" : "#5C6660",
                backgroundColor: module === m.id ? "#F2F0E7" : "transparent",
                borderLeft: module === m.id ? "3px solid #8A6D3B" : "3px solid transparent",
                fontWeight: module === m.id ? 600 : 400,
              }}
            >
              <NavIcon id={m.id} />
              {m.label}
            </button>
          ))}
        </div>

        <div className="flex-1 px-10 py-8" style={{ backgroundColor: "#F2F0E7" }}>
          {module === "ledger" && <LedgerModule />}
          {module === "coa" && <ChartOfAccountsModule />}
          {module === "treasury" && <TreasuryModule />}
          {module === "warehouse" && <WarehouseModule />}
          {module === "whstructure" && <WarehouseStructureModule />}
          {module === "documents" && <DocumentsModule />}
          {module === "ingest" && <IngestModule />}
          {module === "mail" && <MailLogModule />}
          {module === "secretary" && <SecretaryModule />}
          {module === "xdocs" && <XdocsModule />}
          {module === "jurisdiction" && <JurisdictionModule />}
          {module === "people" && <PeopleModule me={me} />}
          {module === "retrieval" && <RetrievalIndexingModule />}
          {module === "maillog" && <MailLogModule />}
          {module === "bom" && <BomModule />}
          {module === "pending" && <PendingModule />}
          {module === "orgchart" && <OrgChartModule />}
          {module === "parties" && <PartiesModule />}
          {module === "followups" && <FollowupsModule />}
          {module === "workflows" && <WorkflowsModule />}
          {module === "amendments" && <AmendmentsModule />}
          {module === "approvals" && <ApprovalsModule />}
          {module === "pat" && <PatModule />}
        </div>
      </div>
    </div>
  );
}

window.MainPlatform = MainPlatform;
