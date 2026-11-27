#!/usr/bin/env node
// ============================================================================
// test_doc/build-purchase-docs.js — purchase side of the scooter test bench.
//
//   node test_doc/build-purchase-docs.js
//
// Writes, into test_doc/:
//   PO-2026-0151_purchase-order.pdf        XDOC.PO            (commitment, posts nothing)
//   GRN-2026-0088_goods-receipt.pdf        WRDOC.GRN          (Dr 1200 / Cr 2100)
//   SINV-2026-0417_supplier-invoice.pdf    ADOC.PUR.INVOICE   (Dr 2100 + Dr 2200 / Cr 2000)
//
// 200 × SC-S1-100 + 200 × SC-CHG-54 from Meridian Mobility Manufacturing GmbH (DE),
// intra-EU acquisition → VAT reverse charge, so the vendor invoice carries 0.00 VAT
// and the recipient self-assesses (Art 196 / Art 200 of Directive 2006/112/EC).
//
// Master data: test_doc/seed-purchase-vendor.sql + test_doc/seed-test-bench.sql
// Vendor: 61c1a968-1b37-4df5-8d9b-9b087fbba157
// ============================================================================

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const OUT = __dirname;
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

// --- parties ---------------------------------------------------------------
const BUYER = {
  name: "Pat Manufacturing B.V.",
  street: "Waalhaven Z.z. 21",
  city: "3089 JH Rotterdam",
  country: "The Netherlands",
  vat: "NL8234.567.89.B01",
  kvk: "87654321",
  iban: "NL91ABNA0417164300",
  bic: "ABNANL2A",
  phone: "+31 10 429 8800",
  email: "purchasing@patsystems.eu",
};

const VENDOR = {
  name: "Meridian Mobility Manufacturing GmbH",
  contact: "Attn. Mr K. Brandt, Key Accounts",
  street: "Industriestraße 14",
  city: "34117 Kassel",
  country: "Germany",
  vat: "DE814729301",
  hrb: "HRB 4417 Amtsgericht Kassel",
  iban: "DE89370400440532013000",
  bic: "COBADEFFXXX",
  phone: "+49 561 7004 118",
  email: "orders@meridian-mobility.de",
};

const DELIVER_TO = {
  name: "Pat Manufacturing B.V. — Warehouse D",
  contact: "Receiving desk · dock 3",
  street: "Waalhaven Z.z. 21",
  city: "3089 JH Rotterdam",
  country: "The Netherlands",
  vat: BUYER.vat,
};

// --- line items (purchase prices from the vendor quotation Q-2026-311) ------
const ITEMS = [
  {
    sku: "SC-S1-100",
    object_id: "4695fa1b-4fc3-4785-bb86-adc513329fba",
    vendor_part: "MM-S1/EU-2026",
    description: "PAT Scooter S1 — Complete Vehicle (battery pack 48V 30Ah included)",
    hs: "87116000",
    qty: "200",
    uom: "EA",
    unit_price: "1100.00",
    amount: "220000.00",
    net_kg: "78.0",
    gross_kg: "86.0",
    packages: "200",
    pack_type: "crate",
  },
  {
    sku: "SC-CHG-54",
    object_id: "c99b0a61-876f-4f2d-a769-c0f71f68d118",
    vendor_part: "MM-CHG54-EU",
    description: "Charger 54.6V 4A — EU plug",
    hs: "85044055",
    qty: "200",
    uom: "EA",
    unit_price: "61.00",
    amount: "12200.00",
    net_kg: "1.2",
    gross_kg: "1.5",
    packages: "8",
    pack_type: "carton of 25",
  },
];

// --- money: integer minor units only ---------------------------------------
const minor = (s) => BigInt(String(s).replace(".", ""));
const fmt = (b) => {
  const neg = b < 0n;
  const v = neg ? -b : b;
  return `${neg ? "-" : ""}${(v / 100n).toLocaleString("en-US")}.${String(v % 100n).padStart(2, "0")}`;
};
const sum = (arr) => arr.reduce((a, s) => a + minor(s), 0n);

const NET = sum(ITEMS.map((i) => i.amount)); // 232,200.00
const VAT = 0n; // intra-EU acquisition, reverse charge
const GROSS = NET + VAT;

const DOC = {
  po: { number: "PO-2026-0151", date: "2026-11-02", confirm_by: "2026-11-06" },
  grn: { number: "GRN-2026-0088", date: "2026-11-25" },
  invoice: { number: "SINV-2026-0417", date: "2026-11-26", due: "2026-12-26", tax_point: "2026-11-25" },
  delivery_note: "DNOTE-88421",
  quotation: "Q-2026-311",
  carrier: "Rhein-Neckar Fracht GmbH · trailer KAS-4417",
  incoterm: "DAP Rotterdam, Waalhaven Z.z. 21 (Incoterms® 2020)",
  payment_terms: "30 days net",
  buyer_ref: "Priya Nair (accounting) · pip (procurement)",
};

// --- css -------------------------------------------------------------------
const CSS = `
  @page { size: A4; margin: 13mm 14mm 12mm 14mm; }
  * { box-sizing: border-box; }
  body { font-family: "Helvetica Neue", Helvetica, Arial, sans-serif; font-size: 8.6pt;
         color: #16181d; line-height: 1.38; margin: 0; }
  h1 { font-size: 16pt; letter-spacing: .01em; margin: 3mm 0 1.5mm 0; font-weight: 700; }
  .sub { font-size: 7.2pt; letter-spacing: .04em; color: #6b7280; text-transform: uppercase; }
  .top { display: flex; justify-content: space-between; gap: 8mm; align-items: flex-start;
         border-bottom: 1.4pt solid #16181d; padding-bottom: 3mm; }
  .seller { font-size: 8pt; flex: 0 0 86mm; }
  .seller .name { font-weight: 700; font-size: 9.6pt; }
  .meta { text-align: right; flex: 1; }
  .meta table { margin-left: auto; border-collapse: collapse; }
  .meta td { padding: .5mm 0 .5mm 3mm; vertical-align: top; font-size: 8pt; }
  .meta td.k { color: #6b7280; text-align: right; white-space: nowrap; }
  .meta td.v { font-weight: 600; text-align: right; white-space: nowrap; }
  .party { display: flex; gap: 8mm; margin: 3mm 0 2mm 0; }
  .party > div { flex: 1; border: .6pt solid #d6dae1; border-radius: 1.2mm; padding: 2.4mm 3mm; }
  .party .label { font-size: 6.8pt; letter-spacing: .04em; text-transform: uppercase; color: #6b7280; margin-bottom: 1mm; }
  .party .name { font-weight: 700; font-size: 9pt; }
  table.lines { width: 100%; border-collapse: collapse; margin-top: 1.5mm; }
  table.lines th { background: #16181d; color: #fff; font-size: 6.9pt; text-transform: uppercase;
                   letter-spacing: .02em; padding: 1.8mm 1.6mm; text-align: left; font-weight: 600; }
  table.lines td { padding: .95mm 1.5mm; border-bottom: .5pt solid #e3e6ea; vertical-align: top; }
  table.lines tr:nth-child(even) td { background: #f7f8fa; }
  .num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .mono { font-family: "SF Mono", Menlo, Consolas, monospace; font-size: 7pt; color: #374151; }
  td.oid { font-family: "SF Mono", Menlo, Consolas, monospace; font-size: 6.1pt; color: #111827; white-space: nowrap; }
  .sku { font-weight: 700; font-size: 8.2pt; white-space: nowrap; }
  .totals { margin-top: 2mm; display: flex; justify-content: flex-end; }
  .totals table { border-collapse: collapse; min-width: 80mm; }
  .totals td { padding: 1.3mm 2mm; font-size: 8.6pt; }
  .totals td.k { color: #4b5563; text-align: right; white-space: nowrap; }
  .totals td.v { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .totals tr.grand td { border-top: 1.2pt solid #16181d; font-weight: 700; font-size: 10.5pt; }
  .grid { display: flex; gap: 5mm; margin-top: 2.2mm; }
  .grid > div { flex: 1; }
  .block { border-top: .6pt solid #d6dae1; padding-top: 1.8mm; }
  .block h3 { font-size: 7pt; letter-spacing: .02em; text-transform: uppercase; color: #6b7280;
              margin: 0 0 1.2mm 0; font-weight: 700; }
  .block p { margin: 0 0 1mm 0; }
  .words { margin-top: 2mm; font-size: 8pt; color: #374151; }
  .note { margin-top: 1.6mm; font-size: 7.3pt; color: #4b5563; border-left: 1.6pt solid #c7cdd6;
          padding-left: 2.6mm; }
  .note p { margin: 0 0 .8mm 0; }
  .flag { display: inline-block; border: .8pt solid #b42318; color: #b42318; border-radius: 1mm;
          padding: .3mm 1.6mm; font-size: 6.6pt; letter-spacing: .06em; text-transform: uppercase; }
  .ok { display: inline-block; border: .8pt solid #067647; color: #067647; border-radius: 1mm;
        padding: .3mm 1.6mm; font-size: 6.6pt; letter-spacing: .06em; text-transform: uppercase; }
  .sign { margin-top: 2mm; display: flex; gap: 8mm; }
  .sign > div { flex: 1; border-top: .6pt solid #16181d; padding-top: 1.2mm; font-size: 7.4pt; }
  .sign .role { color: #6b7280; font-size: 6.6pt; text-transform: uppercase; letter-spacing: .04em; }
  .footer { margin-top: 1.4mm; border-top: 1.4pt solid #16181d; padding-top: 1.2mm;
            display: flex; justify-content: space-between; font-size: 6.6pt; color: #6b7280; }
  .data { margin-top: 1.4mm; font-family: "SF Mono", Menlo, Consolas, monospace; font-size: 6pt;
          color: #4b5563; line-height: 1.18; }
`;

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const block = (p) => `<div class="seller">
    <div class="name">${esc(p.name)}</div>
    ${p.contact ? `<div>${esc(p.contact)}</div>` : ""}
    <div>${esc(p.street)} · ${esc(p.city)} · ${esc(p.country)}</div>
    ${p.vat ? `<div>VAT ${esc(p.vat)}${p.kvk ? ` · KvK ${esc(p.kvk)}` : ""}${p.hrb ? ` · ${esc(p.hrb)}` : ""}</div>` : ""}
    ${p.iban ? `<div>IBAN ${esc(p.iban)} · BIC ${esc(p.bic)}</div>` : ""}
    ${p.phone ? `<div>Tel ${esc(p.phone)} · ${esc(p.email)}</div>` : ""}
  </div>`;

const meta = (rows) => `<div class="meta"><table>${rows
  .map(([k, v]) => `<tr><td class="k">${esc(k)}</td><td class="v">${esc(v)}</td></tr>`)
  .join("")}</table></div>`;

const card = (label, p, extra = []) => `<div>
    <div class="label">${esc(label)}</div>
    <div class="name">${esc(p.name)}</div>
    ${p.contact ? `<div>${esc(p.contact)}</div>` : ""}
    <div>${esc(p.street)} · ${esc(p.city)} · ${esc(p.country)}</div>
    ${p.vat ? `<div>VAT ${esc(p.vat)}</div>` : ""}
    ${extra.map((e) => `<div>${esc(e)}</div>`).join("")}
  </div>`;

const dataBlock = (lines) =>
  `<div class="data">${lines.map(esc).join("<br>")}</div>`;

const footer = (number) => `<div class="footer">
    <div>${esc(BUYER.name)} · VAT ${esc(BUYER.vat)} · KvK ${esc(BUYER.kvk)}</div>
    <div>${esc(number)} · page 1 of 1</div>
  </div>`;

// --- purchase order --------------------------------------------------------
function poHtml() {
  const row = (i, n) => `<tr>
      <td class="num">${n}</td>
      <td><span class="sku">${esc(i.sku)}</span><div class="mono">Vendor part ${esc(i.vendor_part)}</div></td>
      <td>${esc(i.description)}<div class="mono">HS ${esc(i.hs)}</div></td>
      <td class="oid">${esc(i.object_id)}</td>
      <td class="num">${esc(i.qty)}</td>
      <td>${esc(i.uom)}</td>
      <td class="num">${esc(i.unit_price)}</td>
      <td class="num">${esc(i.amount)}</td>
    </tr>`;

  return `<!doctype html><html><head><meta charset="utf-8"><title>Purchase Order ${DOC.po.number}</title>
<style>${CSS}</style></head><body>
  <div class="top">
    ${block(BUYER)}
    ${meta([
      ["Purchase Order No", DOC.po.number],
      ["Order Date", DOC.po.date],
      ["Confirmation due", DOC.po.confirm_by],
      ["Quotation reference", DOC.quotation],
      ["Required delivery date", DOC.grn.date],
      ["Delivery term", "DAP Rotterdam"],
    ])}
  </div>
  <h1>PURCHASE ORDER</h1>
  <div class="sub">Commitment to buy · posts no ledger entry until goods and invoice arrive</div>
  <div class="party">
    ${card("Supplier", VENDOR, ["USt-IdNr. DE814729301", "Payment terms: 30 days net"])}
    ${card("Deliver to", DELIVER_TO, ["Receiving hours: Mon–Fri 07:00–15:00 CET", "Dock 3 · gate B"])}
  </div>
  <table class="lines">
    <colgroup><col style="width:8mm"><col style="width:30mm"><col style="width:52mm"><col style="width:44mm"><col style="width:11mm"><col style="width:9mm"><col style="width:17mm"><col style="width:20mm"></colgroup>
    <thead><tr><th class="num">Pos</th><th>Item</th><th>Description</th><th>Buyer object ID</th><th class="num">Qty</th><th>UOM</th><th class="num">Unit price</th><th class="num">Amount</th></tr></thead>
    <tbody>${ITEMS.map((i, n) => row(i, n + 1)).join("")}</tbody>
  </table>
  <div class="totals"><table>
    <tr><td class="k">Net Amount</td><td class="v">EUR ${fmt(NET)}</td></tr>
    <tr><td class="k">VAT</td><td class="v">EUR ${fmt(VAT)} (reverse charge)</td></tr>
    <tr class="grand"><td class="k">Total Due</td><td class="v">EUR ${fmt(GROSS)}</td></tr>
  </table></div>
  <div class="words">Amount in words: <b>Two hundred thirty-two thousand two hundred euro</b></div>
  <div class="grid">
    <div class="block"><h3>Delivery</h3>
      <p>Delivery term: ${esc(DOC.incoterm)}</p>
      <p>Required delivery date: ${esc(DOC.grn.date)}</p>
      <p>Carrier: ${esc(DOC.carrier)}</p>
      <p>Partial deliveries and over-shipments are not permitted.</p>
    </div>
    <div class="block"><h3>Payment</h3>
      <p>Payment terms: ${esc(DOC.payment_terms)} from the later of invoice date and receipt of goods.</p>
      <p>Invoice to: ${esc(BUYER.name)}, ${esc(BUYER.city)}</p>
      <p>Every invoice must quote ${esc(DOC.po.number)} and the delivery note number.</p>
    </div>
    <div class="block"><h3>Tax</h3>
      <p>Intra-Community acquisition of goods; VAT to be accounted for by the recipient (Art 200).</p>
      <p>Vendor VAT ID ${esc(VENDOR.vat)} · buyer VAT ID ${esc(BUYER.vat)}</p>
      <p>Prices in EUR, exclusive of VAT.</p>
    </div>
  </div>
  <div class="note">
    <p>Supplier confirms acceptance by signing and returning this order within 3 working days; delivery
    of the goods is deemed acceptance of these terms. Goods remain the buyer's property on delivery;
    title passes on payment of the purchase price.</p>
    <p>Line 1 includes one battery pack per vehicle. Batteries are not shipped as separate line items.</p>
  </div>
  <div class="sign">
    <div><div class="role">Procurement</div>pip — 2026-11-02</div>
    <div><div class="role">Approved (CEO)</div>Alex Morgan — 2026-11-02</div>
    <div><div class="role">Supplier confirmation</div>name, date, stamp</div>
  </div>
  ${dataBlock([
    "Document type: purchase_order",
    `Document number: ${DOC.po.number}`,
    `Document date: ${DOC.po.date}`,
    "Currency: EUR",
    `Net amount: ${fmt(NET)}`,
    `VAT amount: ${fmt(VAT)}`,
    `Total due: ${fmt(GROSS)}`,
    `Expected delivery date: ${DOC.grn.date}`,
    `Delivery term: ${DOC.incoterm}`,
    `Payment terms: ${DOC.payment_terms}`,
    `Supplier: ${VENDOR.name}`,
    `Seller: ${VENDOR.name}`,
    `Customer: ${BUYER.name}`,
    `Quotation reference: ${DOC.quotation}`,
    ...ITEMS.map((i) => `Object ${i.sku} = ${i.object_id}`),
  ])}
  ${footer(DOC.po.number)}
</body></html>`;
}

// --- goods receipt note ----------------------------------------------------
function grnHtml() {
  const net = ITEMS.reduce((a, i) => a + Number(i.net_kg) * Number(i.qty), 0);
  const gross = ITEMS.reduce((a, i) => a + Number(i.gross_kg) * Number(i.qty), 0);
  const pkgs = ITEMS.reduce((a, i) => a + Number(i.packages), 0);

  const row = (i) => `<tr>
      <td><span class="sku">${esc(i.sku)}</span></td>
      <td>${esc(i.description)}<div class="mono">vendor ${esc(i.vendor_part)}</div></td>
      <td class="oid">${esc(i.object_id)}</td>
      <td class="num">${esc(i.qty)}</td>
      <td class="num">${esc(i.qty)}</td>
      <td class="num">${esc(i.qty)}</td>
      <td class="num">${esc(i.unit_price)}</td>
      <td class="num">${esc(i.amount)}</td>
    </tr>`;

  return `<!doctype html><html><head><meta charset="utf-8"><title>Goods Receipt ${DOC.grn.number}</title>
<style>${CSS}</style></head><body>
  <div class="top">
    ${block(BUYER)}
    ${meta([
      ["Goods Receipt No", DOC.grn.number],
      ["Receipt date", DOC.grn.date],
      ["Purchase Order", DOC.po.number],
      ["Delivery note", DOC.delivery_note],
      ["Carrier", "Rhein-Neckar Fracht"],
      ["Warehouse", "D · dock 3"],
    ])}
  </div>
  <h1>GOODS RECEIPT NOTE</h1>
  <div class="sub">Receipt against purchase order · Dr 1200 inventory / Cr 2100 goods received not invoiced</div>
  <div class="party">
    ${card("Received from", VENDOR, ["Delivery note " + DOC.delivery_note])}
    ${card("Received into", DELIVER_TO, ["Bin rows D-12 to D-18", "Quarantine bay Q-2 cleared"])}
  </div>
  <table class="lines">
    <colgroup><col style="width:19mm"><col style="width:47mm"><col style="width:42mm"><col style="width:13mm"><col style="width:13mm"><col style="width:13mm"><col style="width:16mm"><col style="width:19mm"></colgroup>
    <thead><tr><th>Item</th><th>Description</th><th>Buyer object ID</th><th class="num">Ordered</th><th class="num">Received</th><th class="num">Accepted</th><th class="num">Unit cost</th><th class="num">Amount</th></tr></thead>
    <tbody>${ITEMS.map(row).join("")}</tbody>
  </table>
  <div class="totals"><table>
    <tr><td class="k">Receipt value at cost</td><td class="v">EUR ${fmt(NET)}</td></tr>
    <tr><td class="k">Rejections</td><td class="v">none</td></tr>
    <tr class="grand"><td class="k">Received value</td><td class="v">EUR ${fmt(GROSS)}</td></tr>
  </table></div>
  <div class="grid">
    <div class="block"><h3>Condition and inspection</h3>
      <p>Packaging intact on all ${pkgs} packages; no transit damage recorded.</p>
      <p>QC sample check 10 units: serial numbers readable, chargers plug-tested, batteries at 62% SoC.</p>
      <p>Batch codes: S1-2611-A (vehicles), CHG-2611-B (chargers).</p>
    </div>
    <div class="block"><h3>Quantities</h3>
      <p>Packages received: ${pkgs} (200 crates + 8 cartons).</p>
      <p>Net weight: ${net.toLocaleString("en-US", { minimumFractionDigits: 1 })} kg · gross weight: ${gross.toLocaleString("en-US", { minimumFractionDigits: 1 })} kg.</p>
      <p>No shortfall, no over-delivery. No back-order remains open.</p>
    </div>
    <div class="block"><h3>Matching</h3>
      <p>PO ${esc(DOC.po.number)} — quantities match.</p>
      <p>Supplier invoice ${esc(DOC.invoice.number)} — <span class="ok">matched 3-way</span></p>
      <p>GRNI clears on invoice posting; price variance tolerance ±2%.</p>
    </div>
  </div>
  <div class="note">
    <p>This receipt creates the inventory and the GRNI liability at the receipt cost stated above. It does
    not create a payable: the payable arises when the supplier invoice is posted against this receipt.</p>
    <p>Warehouse copy · accounting copy · supplier copy (signed on request).</p>
  </div>
  <div class="sign">
    <div><div class="role">Received by (warehouse)</div>Sam Okafor — ${esc(DOC.grn.date)}</div>
    <div><div class="role">QC inspection</div>Lee Park — ${esc(DOC.grn.date)}</div>
    <div><div class="role">Posted to ledger (accounting)</div>Priya Nair — ${esc(DOC.grn.date)}</div>
  </div>
  ${dataBlock([
    "Document type: goods_receipt",
    `Document number: ${DOC.grn.number}`,
    `Document date: ${DOC.grn.date}`,
    "Currency: EUR",
    `Net amount: ${fmt(NET)}`,
    `Purchase order: ${DOC.po.number}`,
    `Delivery note: ${DOC.delivery_note}`,
    `Supplier: ${VENDOR.name}`,
    ...ITEMS.map((i) => `Object ${i.sku} = ${i.object_id}`),
  ])}
  ${footer(DOC.grn.number)}
</body></html>`;
}

// --- supplier invoice ------------------------------------------------------
function invoiceHtml() {
  const row = (i, n) => `<tr>
      <td class="num">${n}</td>
      <td><span class="sku">${esc(i.sku)}</span><div class="mono">vendor ${esc(i.vendor_part)}</div></td>
      <td>${esc(i.description)}<div class="mono">HS ${esc(i.hs)}</div></td>
      <td class="oid">${esc(i.object_id)}</td>
      <td class="num">${esc(i.qty)}</td>
      <td>${esc(i.uom)}</td>
      <td class="num">${esc(i.unit_price)}</td>
      <td class="num">${esc(i.amount)}</td>
    </tr>`;

  return `<!doctype html><html><head><meta charset="utf-8"><title>Invoice ${DOC.invoice.number}</title>
<style>${CSS}</style></head><body>
  <div class="top">
    ${block(VENDOR)}
    ${meta([
      ["Invoice No", DOC.invoice.number],
      ["Invoice Date", DOC.invoice.date],
      ["Delivery date", DOC.invoice.tax_point],
      ["Due Date", DOC.invoice.due],
      ["Purchase Order", DOC.po.number],
      ["Delivery note", DOC.delivery_note],
      ["Your reference", DOC.po.number],
    ])}
  </div>
  <h1>INVOICE</h1>
  <div class="sub">Commercial invoice · intra-Community supply · reverse charge (Art 196, Dir. 2006/112/EC)</div>
  <div class="party">
    ${card("Invoice to", BUYER, ["CoC " + BUYER.kvk])}
    ${card("Ship to", DELIVER_TO, ["Delivery note " + DOC.delivery_note])}
  </div>
  <table class="lines">
    <colgroup><col style="width:8mm"><col style="width:30mm"><col style="width:54mm"><col style="width:44mm"><col style="width:11mm"><col style="width:9mm"><col style="width:17mm"><col style="width:20mm"></colgroup>
    <thead><tr><th class="num">Pos</th><th>Item</th><th>Description</th><th>Buyer object ID</th><th class="num">Qty</th><th>UOM</th><th class="num">Unit price</th><th class="num">Amount</th></tr></thead>
    <tbody>${ITEMS.map((i, n) => row(i, n + 1)).join("")}</tbody>
  </table>
  <div class="totals"><table>
    <tr><td class="k">Net Amount</td><td class="v">EUR ${fmt(NET)}</td></tr>
    <tr><td class="k">VAT</td><td class="v">EUR ${fmt(VAT)} (0.00%, reverse charge)</td></tr>
    <tr class="grand"><td class="k">Total Due</td><td class="v">EUR ${fmt(GROSS)}</td></tr>
  </table></div>
  <div class="words">Amount in words: <b>Two hundred thirty-two thousand two hundred euro</b></div>
  <div class="grid">
    <div class="block"><h3>Delivery</h3>
      <p>Delivery term: ${esc(DOC.incoterm)}</p>
      <p>Delivery date: ${esc(DOC.invoice.tax_point)}</p>
      <p>Delivery note: ${esc(DOC.delivery_note)} · 208 packages · 17,500.0 kg gross</p>
    </div>
    <div class="block"><h3>Payment</h3>
      <p>Payment terms: ${esc(DOC.payment_terms)}</p>
      <p>Due date: ${esc(DOC.invoice.due)}</p>
      <p>IBAN ${esc(VENDOR.iban)} · BIC ${esc(VENDOR.bic)}</p>
      <p>Payment reference: ${esc(DOC.invoice.number)}</p>
    </div>
    <div class="block"><h3>Tax notes</h3>
      <p><span class="flag">Reverse charge</span></p>
      <p>Intra-Community supply exempt under Art 138; VAT to be accounted for by the recipient under Art 196.</p>
      <p>Supplier VAT ID ${esc(VENDOR.vat)} · recipient VAT ID ${esc(BUYER.vat)}</p>
    </div>
  </div>
  <div class="note">
    <p>Supply exempt from VAT — no VAT is charged by the supplier. The recipient self-assesses acquisition
    VAT and deducts it in the same period, subject to the right of deduction.</p>
    <p>Payment of this invoice implies acceptance of the goods received under ${esc(DOC.delivery_note)}.</p>
  </div>
  ${dataBlock([
    "Document type: supplier_invoice",
    `Document number: ${DOC.invoice.number}`,
    `Document date: ${DOC.invoice.date}`,
    "Currency: EUR",
    `Net amount: ${fmt(NET)}`,
    `VAT amount: ${fmt(VAT)}`,
    `Total due: ${fmt(GROSS)}`,
    `Chargeable event date: ${DOC.invoice.tax_point}`,
    `Delivery date: ${DOC.invoice.tax_point}`,
    `Delivery term: ${DOC.incoterm}`,
    `Payment due date: ${DOC.invoice.due}`,
    `Payment terms: ${DOC.payment_terms}`,
    `Purchase order: ${DOC.po.number}`,
    `Delivery note: ${DOC.delivery_note}`,
    `Supplier: ${VENDOR.name}`,
    `Vendor part no: ${ITEMS.map((i) => i.vendor_part).join(" / ")}`,
    ...ITEMS.map((i) => `Object ${i.sku} = ${i.object_id}`),
  ])}
  ${footer(DOC.invoice.number)}
</body></html>`;
}

// --- render ----------------------------------------------------------------
const DOCS = [
  { file: "PO-2026-0151_purchase-order", html: poHtml() },
  { file: "GRN-2026-0088_goods-receipt", html: grnHtml() },
  { file: "SINV-2026-0417_supplier-invoice", html: invoiceHtml() },
];

const chrome = fs.existsSync(CHROME);
const written = [];
for (const d of DOCS) {
  const htmlPath = path.join(OUT, `${d.file}.html`);
  const pdfPath = path.join(OUT, `${d.file}.pdf`);
  fs.writeFileSync(htmlPath, d.html, "utf8");
  if (chrome) {
    execFileSync(
      CHROME,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--no-pdf-header-footer",
        "--print-to-pdf-no-header",
        `--print-to-pdf=${pdfPath}`,
        "--virtual-time-budget=3000",
        `file://${htmlPath}`,
      ],
      { stdio: "ignore" },
    );
  }
  written.push({
    pdf: path.basename(pdfPath),
    pages: null,
    bytes: fs.existsSync(pdfPath) ? fs.statSync(pdfPath).size : 0,
  });
}

console.log(JSON.stringify({ net: fmt(NET), vat: fmt(VAT), total: fmt(GROSS), docs: written }, null, 2));
