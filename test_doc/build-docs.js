#!/usr/bin/env node
// ============================================================================
// test_doc/build-docs.js — generates the three test documents as PDF.
//
//   node test_doc/build-docs.js
//
// Writes, into test_doc/:
//   PI-2026-0007_proforma.pdf        proforma invoice (offer, posts nothing)
//   INV-2026-0001_invoice.pdf        commercial invoice, full VAT content
//   DSP-2026-0031_packing-list.pdf   packing list for the same shipment
//
// HTML is written alongside (.html) so the layout is reviewable/diffable, then
// printed with headless Chrome (no dependency beyond the browser already on the
// machine — WeasyPrint is broken here: libgobject missing).
//
// The item lines carry BOTH the warehouse `object_id` (UUID, the key) and the
// SKU (the human handle), which is what the intake pipeline has to resolve.
// Master data for these three objects: test_doc/seed-test-bench.sql
// ============================================================================

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const OUT = __dirname;
const CHROME =
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

// --- master data (mirrors test_doc/seed-test-bench.sql) ---------------------
const SELLER = {
  name: "Pat Manufacturing B.V.",
  street: "Waalhaven Z.z. 21",
  city: "3089 JH Rotterdam",
  country: "The Netherlands",
  vat: "NL8234.567.89.B01",
  kvk: "87654321",
  iban: "NL91ABNA0417164300",
  bic: "ABNANL2A",
  phone: "+31 10 429 8800",
  email: "sales@patsystems.eu",
  web: "www.patsystems.eu",
};

const BUYER = {
  name: "Nordwind Mobility B.V.",
  contact: "Attn. Ms J. Visser, Purchasing",
  street: "Schiemond 20",
  city: "3024 EE Rotterdam",
  country: "The Netherlands",
  vat: "NL8612.345.67.B01",
};

const ITEMS = [
  {
    sku: "SC-S1-100",
    object_id: "4695fa1b-4fc3-4785-bb86-adc513329fba",
    description: "PAT Scooter S1 — Complete Vehicle (model S1, 45 km/h, 48V)",
    hs: "87116000",
    qty: "100",
    uom: "EA",
    unit_price: "1225.00",
    amount: "122500.00",
    net_kg: "78.0",
    gross_kg: "86.0",
    packages: "100",
    pack_type: "crate",
  },
  {
    sku: "SC-BAT-48",
    object_id: "5781c103-fb42-4131-ad47-6fe30b10ecc9",
    description: "Battery Pack Li-Ion 48V 30Ah (UN3480, class 9)",
    hs: "85076000",
    qty: "100",
    uom: "EA",
    unit_price: "180.00",
    amount: "18000.00",
    net_kg: "11.5",
    gross_kg: "12.3",
    packages: "25",
    pack_type: "carton of 4",
  },
  {
    sku: "SC-CHG-54",
    object_id: "c99b0a61-876f-4f2d-a769-c0f71f68d118",
    description: "Charger 54.6V 4A — EU plug",
    hs: "85044055",
    qty: "100",
    uom: "EA",
    unit_price: "45.00",
    amount: "4500.00",
    net_kg: "1.2",
    gross_kg: "1.5",
    packages: "4",
    pack_type: "carton of 25",
  },
];

// --- amounts (string arithmetic — no floats touch money) --------------------
const minor = (s) => BigInt(String(s).replace(".", ""));
const fmt = (b) => {
  const neg = b < 0n;
  const v = neg ? -b : b;
  return `${neg ? "-" : ""}${(v / 100n).toLocaleString("en-US")}.${String(v % 100n).padStart(2, "0")}`;
};
const sum = (arr) => arr.reduce((a, s) => a + minor(s), 0n);

const NET = sum(ITEMS.map((i) => i.amount)); // 145000.00
const VAT_RATE = 21; // NL standard rate
const VAT = (NET * BigInt(VAT_RATE) * 10n) / 1000n; // 21.00% — integer math
const GROSS = NET + VAT;

const DOC = {
  pi: { number: "PI-2026-0007", date: "2026-11-16", valid_until: "2026-12-16" },
  invoice: { number: "INV-2026-0001", date: "2026-11-24", due: "2026-12-24", tax_point: "2026-11-26" },
  packing: { number: "DSP-2026-0031", date: "2026-11-26" },
  po: "PO-2026-0142",
  order: "SO-2026-0118",
  delivery_date: "2026-11-26",
  incoterm: "DAP Rotterdam, Schiemond 20 (Incoterms® 2020)",
  payment_terms: "30 days net",
};

// --- html ------------------------------------------------------------------
const CSS = `
  @page { size: A4; margin: 13mm 14mm 12mm 14mm; }
  * { box-sizing: border-box; }
  body { font-family: "Helvetica Neue", Helvetica, Arial, sans-serif; font-size: 8.6pt;
         color: #16181d; line-height: 1.38; margin: 0; }
  h1 { font-size: 16pt; letter-spacing: .01em; margin: 0 0 1.5mm 0; font-weight: 700; }
  .sub { font-size: 7.2pt; letter-spacing: .1em; color: #6b7280; text-transform: uppercase; }
  .top { display: flex; justify-content: space-between; gap: 8mm; align-items: flex-start;
         border-bottom: 1.4pt solid #16181d; padding-bottom: 3mm; }
  .seller { font-size: 8pt; flex: 0 0 86mm; }
  .seller .name { font-weight: 700; font-size: 9.6pt; }
  .meta { text-align: right; flex: 1; }
  .meta table { margin-left: auto; border-collapse: collapse; }
  .meta td { padding: .5mm 0 .5mm 3mm; vertical-align: top; font-size: 8pt; }
  .meta td.k { color: #6b7280; text-align: right; white-space: nowrap; }
  .meta td.v { font-weight: 600; text-align: right; }
  .party { display: flex; gap: 8mm; margin: 3mm 0 2mm 0; }
  .party > div { flex: 1; border: .6pt solid #d6dae1; border-radius: 1.2mm; padding: 2.4mm 3mm; }
  .party .label { font-size: 6.8pt; letter-spacing: .12em; text-transform: uppercase; color: #6b7280; margin-bottom: 1mm; }
  .party .name { font-weight: 700; font-size: 9pt; }
  table.lines { width: 100%; border-collapse: collapse; margin-top: 1.5mm; }
  table.lines th { background: #16181d; color: #fff; font-size: 6.9pt; text-transform: uppercase;
                   letter-spacing: .07em; padding: 1.8mm 1.6mm; text-align: left; font-weight: 600; }
  table.lines td { padding: 0.95mm 1.5mm; border-bottom: .5pt solid #e3e6ea; vertical-align: top; }
  table.lines tr:nth-child(even) td { background: #f7f8fa; }
  .num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .mono { font-family: "SF Mono", Menlo, Consolas, monospace; font-size: 7pt; color: #374151; }
  td.oid { font-family: "SF Mono", Menlo, Consolas, monospace; font-size: 6.1pt; color: #111827; white-space: nowrap; }
  .sku { font-weight: 700; font-size: 8.2pt; white-space: nowrap; }
  .totals { margin-top: 2mm; display: flex; justify-content: flex-end; }
  .totals table { border-collapse: collapse; min-width: 74mm; }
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
  .kv { width: 100%; border-collapse: collapse; }
  .kv td { padding: .45mm 0; font-size: 8pt; vertical-align: top; }
  .kv td.k { color: #6b7280; width: 34mm; }
  .kv td.v { font-weight: 600; }
  .words { margin-top: 2mm; font-size: 8pt; color: #374151; }
  .words b { font-weight: 700; }
  .note { margin-top: 1.6mm; font-size: 7.3pt; color: #4b5563; border-left: 1.6pt solid #c7cdd6;
          padding-left: 2.6mm; }
  .note p { margin: 0 0 .8mm 0; }
  .footer { margin-top: 1.4mm; border-top: 1.4pt solid #16181d; padding-top: 1.2mm;
            display: flex; justify-content: space-between; font-size: 6.6pt; color: #6b7280; }
  .data { margin-top: 1.4mm; font-family: "SF Mono", Menlo, Consolas, monospace; font-size: 6pt;
          color: #4b5563; line-height: 1.18; }
  table.datatbl { width: 100%; border-collapse: collapse; }
  table.datatbl td { padding: .2mm 3mm .2mm 0; vertical-align: top; white-space: nowrap; }
  .flag { display: inline-block; border: .8pt solid #b42318; color: #b42318; border-radius: 1mm;
          padding: .3mm 1.6mm; font-size: 6.6pt; letter-spacing: .1em; text-transform: uppercase; }
`;

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function sellerBlock() {
  return `<div class="seller">
      <div class="name">${esc(SELLER.name)}</div>
      <div>${esc(SELLER.street)} · ${esc(SELLER.city)} · ${esc(SELLER.country)}</div>
      <div>Tel ${esc(SELLER.phone)} · ${esc(SELLER.email)} · ${esc(SELLER.web)}</div>
      <div>VAT ${esc(SELLER.vat)} · KvK ${esc(SELLER.kvk)}</div>
      <div>IBAN ${esc(SELLER.iban)} · BIC ${esc(SELLER.bic)}</div>
    </div>`;
}

function metaBlock(rows) {
  return `<div class="meta"><table>${rows
    .map(([k, v]) => `<tr><td class="k">${esc(k)}</td><td class="v">${esc(v)}</td></tr>`)
    .join("")}</table></div>`;
}

const WAREHOUSE = {
  name: "Pat Manufacturing B.V.",
  contact: "Dispatch desk · warehouse D",
  street: "Waalhaven Z.z. 21",
  city: "3089 JH Rotterdam",
  country: "The Netherlands",
  vat: SELLER.vat,
};

function partyCard(label, p, extra = []) {
  return `<div><div class="label">${esc(label)}</div>
      <div class="name">${esc(p.name)}</div>
      ${p.contact ? `<div>${esc(p.contact)}</div>` : ""}
      <div>${esc(p.street)} · ${esc(p.city)} · ${esc(p.country)}</div>
      <div>VAT ${esc(p.vat)}</div>
      ${extra.map((e) => `<div>${esc(e)}</div>`).join("")}
    </div>`;
}

function partyBlock(leftLabel, leftParty, rightLabel, rightParty) {
  return `<div class="party">
    ${partyCard(leftLabel, leftParty)}
    ${partyCard(rightLabel, rightParty, [
      "Receiving hours: Mon–Fri 07:00–15:00 CET",
      `Dock booking ref: ${DOC.order}`,
    ])}
  </div>`;
}

const LINE_ROW = (i) => `<tr>
    <td><span class="sku">${esc(i.sku)}</span></td>
    <td>${esc(i.description)}<div class="mono">HS ${esc(i.hs)}</div></td>
    <td class="oid">${esc(i.object_id)}</td>
    <td class="num">${esc(i.qty)}</td>
    <td>${esc(i.uom)}</td>
    <td class="num">${esc(i.unit_price)}</td>
    <td class="num">${esc(i.amount)}</td>
  </tr>`;

function docBlock(extra) {
  const money = extra.money !== false;
  const base = [
    `Document type: ${extra.type}`,
    `Document number: ${extra.number}`,
    `Document date: ${extra.date}`,
    `Currency: EUR`,
    ...(money
      ? [
          `Net amount: ${fmt(NET)}`,
          `VAT amount: ${fmt(VAT)}`,
          `Amount payable: ${fmt(GROSS)}`,
          `Total due: ${fmt(GROSS)}`,
        ]
      : []),
    `Chargeable event date: ${DOC.delivery_date}`,
    `Delivery date: ${DOC.delivery_date}`,
    `Delivery term: ${DOC.incoterm}`,
    `Payment due date: ${extra.due}`,
    `Payment terms: ${DOC.payment_terms}`,
    `PO number: ${DOC.po}`,
    `Seller: ${SELLER.name}`,
    `Customer: ${BUYER.name}`,
    ...ITEMS.map((i) => `Object ${i.sku} = ${i.object_id}`),
  ];
  // ONE key per line. A multi-column block gets flattened by PDF text extraction
  // into "Customer: X Object SC-S1-100 = ..." and poisons the extractor's greedy
  // label: value patterns. Single column keeps every pair on its own line.
  return `<div class="data">${base.map(esc).join("<br>")}</div>`;
}

function footer(extra) {
  return `<div class="footer">
      <div>${esc(SELLER.name)} · VAT ${esc(SELLER.vat)} · KvK ${esc(SELLER.kvk)}</div>
      <div>${esc(extra.number)} · page 1 of 1</div>
    </div>`;
}

// --- proforma invoice -------------------------------------------------------
function proformaHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Proforma Invoice ${DOC.pi.number}</title>
<style>${CSS}</style></head><body>
  <div class="top">
    ${sellerBlock()}
    ${metaBlock([
      ["Proforma Invoice No", DOC.pi.number],
      ["Date", DOC.pi.date],
      ["Valid until", DOC.pi.valid_until],
      ["Buyer reference", DOC.po],
      ["Delivery date", DOC.delivery_date],
      ["Delivery term", "DAP Rotterdam"],
    ])}
  </div>
  <h1 style="margin-top:3mm">PROFORMA INVOICE</h1>
  <div class="sub">Offer and payment instruction · not a tax document · does not transfer ownership</div>
  ${partyBlock("Buyer", BUYER, "Deliver to", BUYER)}
  <table class="lines">
    <colgroup><col style="width:19mm"><col style="width:58mm"><col style="width:44mm"><col style="width:11mm"><col style="width:9mm"><col style="width:18mm"><col style="width:20mm"></colgroup>
    <thead><tr><th>Item</th><th>Description</th><th>Seller object ID</th><th class="num">Qty</th><th>UOM</th><th class="num">Unit price</th><th class="num">Amount</th></tr></thead>
    <tbody>${ITEMS.map(LINE_ROW).join("")}</tbody>
  </table>
  <div class="totals"><table>
    <tr><td class="k">Net Amount</td><td class="v">EUR ${fmt(NET)}</td></tr>
    <tr><td class="k">VAT</td><td class="v">EUR ${fmt(VAT)} (${VAT_RATE}.00%)</td></tr>
    <tr class="grand"><td class="k">Total Due</td><td class="v">EUR ${fmt(GROSS)}</td></tr>
  </table></div>
  <div class="words">Amount in words: <b>One hundred seventy-five thousand four hundred fifty euro</b></div>
  <div class="grid">
    <div class="block"><h3>Delivery</h3>
      <p>Delivery term: ${esc(DOC.incoterm)}</p>
      <p>Delivery date: ${esc(DOC.delivery_date)}</p>
      <p>Partial deliveries: not permitted without written consent.</p>
    </div>
    <div class="block"><h3>Payment</h3>
      <p>Payment terms: ${esc(DOC.payment_terms)}</p>
      <p>Payment due date: 2026-12-24 (30 days after delivery)</p>
      <p>Bank: ${esc(SELLER.iban)} · ${esc(SELLER.bic)} · reference ${esc(DOC.pi.number)}</p>
    </div>
    <div class="block"><h3>Validity</h3>
      <p>Offer valid until ${esc(DOC.pi.valid_until)}.</p>
      <p>Prices in EUR, exclusive of any import charges.</p>
      <p>Order becomes binding on written confirmation.</p>
    </div>
  </div>
  <div class="note">
    <p><span class="flag">Not an invoice</span> This proforma invoice is an offer and a payment instruction only.
    It is not a demand for payment, creates no receivable, and must not be posted to the ledger.</p>
    <p>Line 1 unit price already includes the agreed 2% volume discount.</p>
  </div>
  ${docBlock({ type: "proforma_invoice", number: DOC.pi.number, date: DOC.pi.date, due: "2026-12-24" })}
  ${footer(DOC.pi)}
</body></html>`;
}

// --- invoice ---------------------------------------------------------------
function invoiceHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Invoice ${DOC.invoice.number}</title>
<style>${CSS}</style></head><body>
  <div class="top">
    ${sellerBlock()}
    ${metaBlock([
      ["Invoice No", DOC.invoice.number],
      ["Invoice Date", DOC.invoice.date],
      ["Chargeable event date", DOC.invoice.tax_point],
      ["Due Date", DOC.invoice.due],
      ["PO Number", DOC.po],
      ["Order reference", DOC.order],
      ["Proforma reference", DOC.pi.number],
    ])}
  </div>
  <h1 style="margin-top:3mm">INVOICE</h1>
  <div class="sub">Commercial invoice · VAT invoice per Directive 2006/112/EC Art 226</div>
  ${partyBlock("Bill To", BUYER, "Ship To", BUYER)}
  <table class="lines">
    <colgroup><col style="width:19mm"><col style="width:58mm"><col style="width:44mm"><col style="width:11mm"><col style="width:9mm"><col style="width:18mm"><col style="width:20mm"></colgroup>
    <thead><tr><th>Item</th><th>Description</th><th>Seller object ID</th><th class="num">Qty</th><th>UOM</th><th class="num">Unit price</th><th class="num">Amount</th></tr></thead>
    <tbody>${ITEMS.map(LINE_ROW).join("")}</tbody>
  </table>
  <div class="totals"><table>
    <tr><td class="k">Net Amount</td><td class="v">EUR ${fmt(NET)}</td></tr>
    <tr><td class="k">VAT</td><td class="v">EUR ${fmt(VAT)} (${VAT_RATE}.00%)</td></tr>
    <tr class="grand"><td class="k">Total Due</td><td class="v">EUR ${fmt(GROSS)}</td></tr>
  </table></div>
  <div class="words">Amount in words: <b>One hundred seventy-five thousand four hundred fifty euro</b></div>
  <div class="grid">
    <div class="block"><h3>Delivery</h3>
      <p>Delivery term: ${esc(DOC.incoterm)}</p>
      <p>Delivery date: ${esc(DOC.delivery_date)}</p>
      <p>Packing list: ${esc(DOC.packing.number)} (129 packages)</p>
    </div>
    <div class="block"><h3>Payment</h3>
      <p>Payment terms: ${esc(DOC.payment_terms)}</p>
      <p>Due date: 2026-12-24</p>
      <p>IBAN ${esc(SELLER.iban)} · BIC ${esc(SELLER.bic)}</p>
      <p>Payment reference: ${esc(DOC.invoice.number)}</p>
    </div>
    <div class="block"><h3>Tax notes</h3>
      <p>Domestic supply, VAT charged at the standard rate.</p>
      <p>VAT id seller ${esc(SELLER.vat)} · buyer ${esc(BUYER.vat)}</p>
      <p>No reverse charge applies to this supply.</p>
    </div>
  </div>
  <div class="note">
    <p>Title passes on full payment. Late payment bears interest at the ECB rate plus 8 points
    (Directive 2011/7/EU). Goods remain the seller's property until paid in full.</p>
    <p>Line 1 unit price already includes the agreed 2% volume discount.</p>
  </div>
  ${docBlock({ type: "invoice", number: DOC.invoice.number, date: DOC.invoice.date, due: DOC.invoice.due })}
  ${footer(DOC.invoice)}
</body></html>`;
}

// --- packing list ----------------------------------------------------------
function packingHtml() {
  const totals = {
    packages: ITEMS.reduce((a, i) => a + Number(i.packages), 0),
    net: ITEMS.reduce((a, i) => a + Number(i.net_kg) * Number(i.qty), 0),
    gross: ITEMS.reduce((a, i) => a + Number(i.gross_kg) * Number(i.qty), 0),
  };
  const row = (i) => `<tr>
      <td class="num">${esc(i.packages)}</td>
      <td><span class="sku">${esc(i.sku)}</span></td>
      <td>${esc(i.description)}<div class="mono">HS ${esc(i.hs)} · ${esc(i.pack_type)}</div></td>
      <td class="oid">${esc(i.object_id)}</td>
      <td class="num">${esc(i.qty)} ${esc(i.uom)}</td>
      <td class="num">${(Number(i.net_kg) * Number(i.qty)).toLocaleString("en-US", { minimumFractionDigits: 1 })}</td>
      <td class="num">${(Number(i.gross_kg) * Number(i.qty)).toLocaleString("en-US", { minimumFractionDigits: 1 })}</td>
    </tr>`;

  return `<!doctype html><html><head><meta charset="utf-8"><title>Packing List ${DOC.packing.number}</title>
<style>${CSS}</style></head><body>
  <div class="top">
    ${sellerBlock()}
    ${metaBlock([
      ["Packing List No", DOC.packing.number],
      ["Date", DOC.packing.date],
      ["PO Number", DOC.po],
      ["Order reference", DOC.order],
      ["Dispatch date", DOC.delivery_date],
      ["Delivery term", "DAP Rotterdam"],
    ])}
  </div>
  <h1 style="margin-top:3mm">PACKING LIST</h1>
  <div class="sub">Dispatch documents · 129 packages · road freight</div>
  ${partyBlock("Ship from", WAREHOUSE, "Ship to", BUYER)}
  <table class="lines">
    <colgroup><col style="width:15mm"><col style="width:20mm"><col style="width:62mm"><col style="width:44mm"><col style="width:18mm"><col style="width:14mm"><col style="width:14mm"></colgroup>
    <thead><tr><th class="num">Packages</th><th>Item</th><th>Description</th><th>Seller object ID</th><th class="num">Quantity</th><th class="num">Net kg</th><th class="num">Gross kg</th></tr></thead>
    <tbody>${ITEMS.map(row).join("")}
      <tr><td class="num"><b>${totals.packages}</b></td><td colspan="3"><b>Shipment summary</b></td>
          <td class="num"><b>300 EA</b></td>
          <td class="num"><b>${totals.net.toLocaleString("en-US", { minimumFractionDigits: 1 })}</b></td>
          <td class="num"><b>${totals.gross.toLocaleString("en-US", { minimumFractionDigits: 1 })}</b></td></tr>
    </tbody>
  </table>
  <div class="grid">
    <div class="block"><h3>Handling</h3>
      <p>Battery packs: lithium-ion, UN 3480, class 9, 100 units, 1,230 kg gross.</p>
      <p>Keep upright. Do not stack more than 3 crates high.</p>
      <p>Temperature range −10 °C to +40 °C. No air freight.</p>
    </div>
    <div class="block"><h3>Marks and numbers</h3>
      <p>NWM/ROT/${esc(DOC.po)} · crate 1–100</p>
      <p>NWM/ROT/${esc(DOC.po)} · carton B1–B25</p>
      <p>NWM/ROT/${esc(DOC.po)} · carton C1–C4</p>
    </div>
    <div class="block"><h3>Delivery</h3>
      <p>Delivery term: ${esc(DOC.incoterm)}</p>
      <p>Delivery date: ${esc(DOC.delivery_date)}</p>
      <p>Volume 169.24 m³ · carrier Pat Logistics, plate 42-BD-PT</p>
    </div>
  </div>
  <div class="note">
    <p>Counted and packed by: R. de Boer (warehouse). Checked by: M. Yilmaz (dispatch).</p>
    <p>Received in good order and condition (signature and company stamp):
       ______________________________________________ .</p>
  </div>
  ${docBlock({ type: "packing_list", number: DOC.packing.number, date: DOC.packing.date, due: "n/a", money: false })}
  ${footer(DOC.packing)}
</body></html>`;
}

// --- render ----------------------------------------------------------------
const DOCS = [
  { file: "PI-2026-0007_proforma", html: proformaHtml() },
  { file: "INV-2026-0001_invoice", html: invoiceHtml() },
  { file: "DSP-2026-0031_packing-list", html: packingHtml() },
];

const chromeAvailable = fs.existsSync(CHROME);
const written = [];

for (const d of DOCS) {
  const htmlPath = path.join(OUT, `${d.file}.html`);
  const pdfPath = path.join(OUT, `${d.file}.pdf`);
  fs.writeFileSync(htmlPath, d.html, "utf8");

  if (chromeAvailable) {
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
  written.push({ file: path.basename(pdfPath), html: path.basename(htmlPath), bytes: fs.existsSync(pdfPath) ? fs.statSync(pdfPath).size : 0 });
}

console.log(JSON.stringify({ net: fmt(NET), vat: fmt(VAT), gross: fmt(GROSS), docs: written }, null, 2));
