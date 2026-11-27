#!/usr/bin/env node
// ============================================================================
// Corpus generator — synthetic but realistic finance documents + a golden
// retrieval set.
//
//   node scripts/make-corpus.js
//
// For every document it writes three things under tests/fixtures/corpus/:
//   pdf/<name>.pdf    a real, text-extractable PDF (valid xref, multi-page)
//   json/<name>.json  the DoclingDocument shape the harness consumes
//                     (pages / texts[].prov[].page_no / self_ref / tables)
//   md/<name>.md      the Markdown derivative
//
// and a manifest.json + golden.json. The corpus is committed so retrieval
// quality is reproducible without a converter running; tests feed the JSON/MD
// through the pipeline via a fake Docling server.
//
// It is deliberately adversarial in places: multi-page line items, a table that
// continues on page 2, near-duplicate invoice numbers across vendors, a
// contract full of "penalty"/"termination" clauses, and a scan-like page with
// no text layer.
// ============================================================================

const fs = require("fs");
const path = require("path");

const OUT = path.join(__dirname, "..", "tests", "fixtures", "corpus");

// --- PDF writer -------------------------------------------------------------
function buildPdfPages(pages) {
  const esc = (s) => String(s).replace(/[\\()]/g, "\\$&");
  const obj = [];
  const pageRefs = [];
  let next = 5; // 1 catalog, 2 pages, 3 font, then per-page objects

  obj[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  obj[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";

  pages.forEach((lines, i) => {
    const pageId = next++;
    const contentId = next++;
    pageRefs.push(`${pageId} 0 R`);
    const stream =
      "BT\n/F1 11 Tf\n72 740 Td\n" +
      lines.map((l, idx) => (idx === 0 ? `(${esc(l)}) Tj` : `0 -16 Td\n(${esc(l)}) Tj`)).join("\n") +
      "\nET\n";
    obj[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
      `/Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`;
    obj[contentId] = `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}endstream`;
    void i;
  });

  obj[2] = `<< /Type /Pages /Kids [${pageRefs.join(" ")}] /Count ${pages.length} >>`;

  let out = "%PDF-1.4\n";
  const offsets = [0];
  for (let i = 1; i < obj.length; i++) {
    if (!obj[i]) continue;
    offsets[i] = Buffer.byteLength(out, "latin1");
    out += `${i} 0 obj\n${obj[i]}\nendobj\n`;
  }
  const xrefStart = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${obj.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < obj.length; i++) {
    out += offsets[i] ? `${String(offsets[i]).padStart(10, "0")} 00000 n \n` : "0000000000 65535 f \n";
  }
  out += `trailer\n<< /Size ${obj.length} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

// --- Docling JSON builder ---------------------------------------------------
function buildDocling(pages, tables = []) {
  const texts = [];
  pages.forEach((lines, p) => {
    lines.forEach((line) => {
      if (!line.trim()) return;
      texts.push({
        self_ref: `#/texts/${texts.length}`,
        label: /^[A-Z][A-Z0-9 &.,()/-]{3,}$/.test(line) && line.length < 60 ? "section_header" : "text",
        text: line,
        prov: [{ page_no: p + 1, bbox: { l: 72, t: 740, r: 540, b: 710 } }],
      });
    });
  });
  return {
    schema_name: "DoclingDocument",
    version: "1.9.0",
    pages: Object.fromEntries(pages.map((_, p) => [String(p + 1), { page_no: p + 1, size: { width: 612, height: 792 } }])),
    body: { self_ref: "#/body", children: [] },
    texts,
    tables: tables.map((t, i) => ({
      self_ref: `#/tables/${i}`,
      label: "table",
      prov: [{ page_no: t.page, bbox: { l: 72, t: 400, r: 540, b: 200 } }],
      data: { table_cells: t.rows.flat().map((text) => ({ text })) },
    })),
    pictures: [],
  };
}

// --- document definitions ---------------------------------------------------
// Each: { name, type, pages: [[lines]], tables?: [{page, rows}] }
const DOCS = [];

const invoice = (name, { vendor, address, number, date, due, currency, items, taxRate = 0.08, multiPage }) => {
  const sub = items.reduce((s, it) => s + it.qty * it.unit, 0);
  const tax = Math.round(sub * taxRate * 100) / 100;
  const total = Math.round((sub + tax) * 100) / 100;
  const money = (n) => `${n.toFixed(2)} ${currency}`;
  const row = (it) => `${it.desc.padEnd(28)} ${String(it.qty).padStart(4)} ${it.unit.toFixed(2).padStart(9)} ${(it.qty * it.unit).toFixed(2).padStart(11)}`;

  const head = [vendor, address, "", "INVOICE", `Invoice No. ${number}`, `Invoice Date: ${date}`, `Due Date: ${due}`, "", `Vendor: ${vendor}`, "Bill To: Pat Industries", "", "Description                  Qty      Unit       Amount"];
  const rows = items.map(row);
  const tail = ["", `Subtotal: ${money(sub)}`, `Tax: ${money(tax)}`, `Total: ${money(total)}`, "", "Payment terms: Net 30", "Bank: First Local Bank  IBAN US00 1234 5678 9012"];

  const pages = multiPage ? [head.concat(rows.slice(0, 2)), rows.slice(2).concat(tail)] : [head.concat(rows, tail)];
  DOCS.push({
    name,
    type: "invoice",
    pages,
    tables: multiPage
      ? [{ page: 1, rows: [["Description", "Qty", "Unit", "Amount"], ...items.slice(0, 2).map((i) => [i.desc, String(i.qty), i.unit.toFixed(2), (i.qty * i.unit).toFixed(2)])] },
         { page: 2, rows: [["Description", "Qty", "Unit", "Amount"], ...items.slice(2).map((i) => [i.desc, String(i.qty), i.unit.toFixed(2), (i.qty * i.unit).toFixed(2)])] }]
      : [{ page: 1, rows: [["Description", "Qty", "Unit", "Amount"], ...items.map((i) => [i.desc, String(i.qty), i.unit.toFixed(2), (i.qty * i.unit).toFixed(2)])] }],
    facts: { vendor, number, total: money(total), currency, date },
  });
};

invoice("acme-inv-1001", {
  vendor: "Acme Metals", address: "120 Foundry Road, Sheffield", number: "INV-1001",
  date: "2026-03-04", due: "2026-04-03", currency: "USD",
  items: [
    { desc: "Steel bracket 40mm", qty: 100, unit: 4.0 },
    { desc: "Mounting plate", qty: 50, unit: 8.0 },
    { desc: "Fastener kit", qty: 50, unit: 2.5 },
  ],
});

invoice("acme-inv-1002-multipage", {
  vendor: "Acme Metals", address: "120 Foundry Road, Sheffield", number: "INV-1002",
  date: "2026-03-19", due: "2026-04-18", currency: "USD", multiPage: true,
  items: [
    { desc: "Steel bracket 60mm", qty: 120, unit: 5.25 },
    { desc: "Reinforced hinge", qty: 40, unit: 12.5 },
    { desc: "Powder coat finish", qty: 160, unit: 1.75 },
    { desc: "Assembly labour", qty: 8, unit: 45.0 },
  ],
});

invoice("bosch-inv-77120", {
  vendor: "Bosch Inc", address: "2800 Auto Drive, Detroit", number: "INV-77120",
  date: "2026-02-11", due: "2026-03-13", currency: "EUR",
  items: [
    { desc: "Halogen bulb H4", qty: 400, unit: 2.1 },
    { desc: "Relay module 12V", qty: 60, unit: 9.4 },
  ],
});

invoice("continental-inv-20841", {
  vendor: "Continental Tires GmbH", address: "Vahrenwalder Str. 9, Hannover", number: "INV-20841",
  date: "2026-01-28", due: "2026-02-27", currency: "EUR",
  items: [
    { desc: "All-season tyre 205/55R16", qty: 80, unit: 61.5 },
    { desc: "Tyre valve kit", qty: 80, unit: 1.2 },
  ],
});

// Near-duplicate number, different vendor — the duplicate check must NOT fire.
invoice("northwind-inv-1001", {
  vendor: "Northwind Co", address: "44 Harbour Way, Portland", number: "INV-1001",
  date: "2026-03-06", due: "2026-04-05", currency: "USD",
  items: [{ desc: "Cable harness 3m", qty: 200, unit: 3.35 }],
});

invoice("acme-inv-0998-late", {
  vendor: "Acme Metals", address: "120 Foundry Road, Sheffield", number: "INV-0998",
  date: "2025-11-02", due: "2025-12-02", currency: "USD",
  items: [
    { desc: "Steel plate 3mm", qty: 300, unit: 6.1 },
    { desc: "Cutting service", qty: 1, unit: 120.0 },
  ],
});

// Receipts
DOCS.push({
  name: "receipt-harbour-supplies",
  type: "receipt",
  pages: [[
    "HARBOUR SUPPLIES", "Unit 7, Dock Estate", "", "RECEIPT", "Receipt No. R-5521",
    "Date: 2026-03-02", "Vendor: Harbour Supplies", "",
    "Packing tape              4     2.50      10.00",
    "Boxes 40x30               2    18.00      36.00",
    "", "Subtotal: 46.00", "Tax: 3.68", "Total: 49.68 USD",
    "", "Thank you for your payment",
  ]],
  tables: [],
  facts: { vendor: "Harbour Supplies", number: "R-5521", total: "49.68 USD", currency: "USD" },
});

DOCS.push({
  name: "receipt-fuel-card",
  type: "receipt",
  pages: [[
    "CITY FUEL CARD", "", "RECEIPT", "Receipt No. R-9910", "Date: 2026-03-08",
    "Vendor: City Fuel", "", "Diesel 62L             1    96.40      96.40",
    "", "Subtotal: 96.40", "Tax: 7.71", "Total: 104.11 USD",
    "", "Thank you for your payment",
  ]],
  tables: [],
  facts: { vendor: "City Fuel", number: "R-9910", total: "104.11 USD", currency: "USD" },
});

DOCS.push({
  name: "receipt-courier",
  type: "receipt",
  pages: [[
    "RAPID COURIER", "", "RECEIPT", "Receipt No. R-3344", "Date: 2026-03-11",
    "Vendor: Rapid Courier", "", "Same-day delivery        1    22.00      22.00",
    "", "Subtotal: 22.00", "Tax: 1.76", "Total: 23.76 USD",
    "", "Thank you for your payment",
  ]],
  tables: [],
  facts: { vendor: "Rapid Courier", number: "R-3344", total: "23.76 USD", currency: "USD" },
});

// Bank statements
DOCS.push({
  name: "statement-checking-march",
  type: "bank_statement",
  pages: [[
    "FIRST LOCAL BANK", "ACCOUNT STATEMENT", "Account Number: 12345678",
    "Statement Period: 2026-03-01 to 2026-03-31", "Currency: USD", "",
    "Date        Description                    Amount",
    "2026-03-01  Opening balance                        41,675.00",
    "2026-03-04  Payment Acme Metals INV-1001            -1,000.00",
    "2026-03-09  Deposit Pat Industries                 12,000.00",
    "2026-03-19  Payment Acme Metals INV-1002            -1,860.00",
    "2026-03-31  Closing balance                        50,815.00",
  ]],
  tables: [{ page: 1, rows: [["Date", "Description", "Amount"], ["2026-03-04", "Payment Acme Metals INV-1001", "-1000.00"], ["2026-03-09", "Deposit Pat Industries", "12000.00"], ["2026-03-19", "Payment Acme Metals INV-1002", "-1860.00"]] }],
  facts: { number: "12345678", total: "50,815.00 USD", currency: "USD" },
});

DOCS.push({
  name: "statement-savings-q1",
  type: "bank_statement",
  pages: [[
    "FIRST LOCAL BANK", "ACCOUNT STATEMENT", "Account Number: 99887766",
    "Statement Period: 2026-01-01 to 2026-03-31", "Currency: USD", "",
    "2026-01-01  Opening balance                       100,000.00",
    "2026-02-15  Interest credit                           240.00",
    "2026-03-31  Closing balance                       100,240.00",
  ]],
  tables: [{ page: 1, rows: [["Date", "Description", "Amount"], ["2026-02-15", "Interest credit", "240.00"]] }],
  facts: { number: "99887766", total: "100,240.00 USD", currency: "USD" },
});

// Contract — dense in clause language so semantic/lexical retrieval differ.
DOCS.push({
  name: "contract-supply-acme-2026",
  type: "contract",
  pages: [[
    "SUPPLY AGREEMENT", "This agreement is made between Pat Industries and Acme Metals.",
    "Effective Date: 2026-01-01", "Term: 24 months", "",
    "1. SCOPE", "Supplier shall deliver steel brackets and mounting plates per schedule.",
    "2. PRICE", "Prices are fixed for the first twelve months.",
    "3. LATE DELIVERY PENALTY", "A penalty of 2% of the order value applies per week of delay,",
    "capped at 10% of the total order value.",
    "4. LIABILITY", "Supplier liability is capped at the value of the affected order.",
    "5. TERMINATION", "Either party may terminate for material breach with 30 days written notice.",
  ], [
    "6. CONFIDENTIALITY", "Both parties shall keep pricing and volumes confidential.",
    "7. FORCE MAJEURE", "Neither party is liable for delays caused by events beyond control.",
    "8. GOVERNING LAW", "This agreement is governed by the laws of the State of Delaware.",
    "9. ASSIGNMENT", "Neither party may assign this agreement without written consent.",
  ]],
  tables: [],
  facts: { vendor: "Acme Metals", currency: "USD" },
});

DOCS.push({
  name: "contract-lease-forklift",
  type: "contract",
  pages: [[
    "EQUIPMENT LEASE AGREEMENT", "Between Pat Industries and Lift Solutions.",
    "Effective Date: 2026-02-01", "Term: 36 months", "",
    "1. EQUIPMENT", "One counterbalance forklift, 2.5 tonne capacity.",
    "2. MONTHLY RENT", "Rent is 850.00 USD per month, payable in advance.",
    "3. MAINTENANCE", "Lessor is responsible for scheduled maintenance.",
    "4. EARLY TERMINATION", "Early termination requires a fee equal to three months rent.",
    "5. INSURANCE", "Lessee shall insure the equipment for full replacement value.",
  ]],
  tables: [],
  facts: { vendor: "Lift Solutions", currency: "USD" },
});

DOCS.push({
  name: "contract-nda-northwind",
  type: "contract",
  pages: [[
    "NON-DISCLOSURE AGREEMENT", "Between Pat Industries and Northwind Co.",
    "Effective Date: 2026-03-01", "Term: 12 months", "",
    "1. CONFIDENTIAL INFORMATION", "Includes designs, volumes, pricing and customer lists.",
    "2. OBLIGATIONS", "Receiving party shall not disclose information to third parties.",
    "3. PENALTIES", "Breach of confidentiality incurs liquidated damages of 25,000.00 USD.",
    "4. TERMINATION", "Obligations survive termination for a period of three years.",
  ]],
  tables: [],
  facts: { vendor: "Northwind Co", currency: "USD" },
});

// Report
DOCS.push({
  name: "report-q1-spend",
  type: "report",
  pages: [[
    "QUARTERLY PROCUREMENT REPORT", "Period: 2026-01-01 to 2026-03-31", "",
    "Total spend by vendor:",
    "Acme Metals                 4,120.00 USD",
    "Bosch Inc                     812.00 EUR",
    "Continental Tires GmbH       5,016.00 EUR",
    "Northwind Co                  670.00 USD",
    "", "Commentary:", "Steel prices increased 6% versus the previous quarter.",
    "Tyre spend is concentrated in a single supplier, which is a concentration risk.",
    "Recommendation: qualify a second tyre supplier before Q3.",
  ]],
  tables: [{ page: 1, rows: [["Vendor", "Spend"], ["Acme Metals", "4120.00 USD"], ["Bosch Inc", "812.00 EUR"], ["Continental Tires GmbH", "5016.00 EUR"], ["Northwind Co", "670.00 USD"]] }],
  facts: { currency: "USD" },
});

// Scan-like page: a document whose page 1 has no text layer (image only).
DOCS.push({
  name: "scan-no-text-layer",
  type: "unknown",
  pages: [["[scanned image, no text layer]"]],
  tables: [],
  facts: { currency: null },
  imageOnly: true,
});

// --- golden retrieval set ---------------------------------------------------
// expect_doc is required; expect_page is asserted when present.
const GOLDEN = [
  { q: "INV-1001", expect_doc: ["acme-inv-1001", "northwind-inv-1001", "statement-checking-march"], note: "AMBIGUOUS BY DESIGN: two vendors use INV-1001 and the statement references it — any of the three is a correct hit" },
  { q: "INV-1001 Northwind", expect_doc: "northwind-inv-1001", expect_page: 1, note: "disambiguates the shared number" },
  { q: "INV-1002", expect_doc: ["acme-inv-1002-multipage", "statement-checking-march"], note: "invoice + the statement payment line referencing it" },
  { q: "assembly labour", expect_doc: "acme-inv-1002-multipage", expect_page: 2, note: "line item that only exists on page 2" },
  { q: "powder coat finish", expect_doc: "acme-inv-1002-multipage", expect_page: 2 },
  { q: "INV-77120", expect_doc: "bosch-inv-77120" },
  { q: "halogen bulb", expect_doc: "bosch-inv-77120" },
  { q: "tyre valve kit", expect_doc: "continental-inv-20841" },
  { q: "All-season tyre 205/55R16", expect_doc: "continental-inv-20841" },
  { q: "INV-0998", expect_doc: "acme-inv-0998-late", note: "prior-year invoice" },
  { q: "R-5521", expect_doc: "receipt-harbour-supplies" },
  { q: "packing tape", expect_doc: "receipt-harbour-supplies" },
  { q: "Diesel 62L", expect_doc: "receipt-fuel-card" },
  { q: "Same-day delivery", expect_doc: "receipt-courier" },
  { q: "Account Number 12345678", expect_doc: "statement-checking-march" },
  { q: "Opening balance", expect_doc: ["statement-checking-march", "statement-savings-q1"], note: "present in both statements — either is correct" },
  { q: "Interest credit", expect_doc: "statement-savings-q1" },
  { q: "late delivery penalty", expect_doc: "contract-supply-acme-2026", expect_page: 1, note: "clause language" },
  { q: "weeks of delay", expect_doc: "contract-supply-acme-2026", note: "paraphrase-adjacent" },
  { q: "governed by the laws of the State of Delaware", expect_doc: "contract-supply-acme-2026", expect_page: 2 },
  { q: "counterbalance forklift", expect_doc: "contract-lease-forklift" },
  { q: "early termination fee three months rent", expect_doc: "contract-lease-forklift", note: "multi-term query" },
  { q: "liquidated damages 25,000", expect_doc: "contract-nda-northwind" },
  { q: "concentration risk tyre supplier", expect_doc: "report-q1-spend" },
  { q: "steel prices increased 6%", expect_doc: "report-q1-spend" },
];


// --- paraphrase query set ---------------------------------------------------
// These deliberately share (almost) no tokens with the source text. Literal
// retrieval SHOULD struggle here; that is the measurement that decides whether
// an embedding ranker is justified. Reported separately, never hidden.
const PARAPHRASE = [
  { q: "how much do we pay every month for the forklift", expect_doc: "contract-lease-forklift", note: "rent 850/month" },
  { q: "what happens if the supplier is late", expect_doc: "contract-supply-acme-2026", note: "penalty clause" },
  { q: "notice period before ending the steel deal", expect_doc: "contract-supply-acme-2026", note: "30 days written notice" },
  { q: "which vendor is a single point of failure for tyres", expect_doc: "report-q1-spend", note: "concentration risk" },
  { q: "who did we buy fuel from", expect_doc: "receipt-fuel-card", note: "City Fuel" },
  { q: "agreement about keeping secrets", expect_doc: "contract-nda-northwind", note: "confidentiality" },
  { q: "cost of the assembly work", expect_doc: "acme-inv-1002-multipage", note: "assembly labour 45/unit" },
  { q: "how much money came in this quarter", expect_doc: "statement-checking-march", note: "deposit" },
  { q: "what are the payment conditions", expect_doc: "acme-inv-0998-late", note: "Net 30, any invoice acceptable", anyOf: ["acme-inv-0998-late", "acme-inv-1001", "acme-inv-1002-multipage"] },
  { q: "lifting equipment rental", expect_doc: "contract-lease-forklift", note: "forklift" },
];

// --- write ------------------------------------------------------------------
function main() {
  for (const dir of ["pdf", "json", "md"]) fs.mkdirSync(path.join(OUT, dir), { recursive: true });

  const manifest = [];
  for (const doc of DOCS) {
    const md = doc.pages.map((lines) => lines.join("\n")).join("\n\n");
    fs.writeFileSync(path.join(OUT, "pdf", `${doc.name}.pdf`), buildPdfPages(doc.pages));
    fs.writeFileSync(path.join(OUT, "json", `${doc.name}.json`), JSON.stringify(buildDocling(doc.pages, doc.tables || []), null, 2));
    fs.writeFileSync(path.join(OUT, "md", `${doc.name}.md`), md + "\n");
    manifest.push({
      name: doc.name,
      type: doc.type,
      pages: doc.pages.length,
      mime: "application/pdf",
      facts: doc.facts,
      imageOnly: !!doc.imageOnly,
    });
  }

  fs.writeFileSync(path.join(OUT, "manifest.json"), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(OUT, "golden.json"), JSON.stringify(GOLDEN, null, 2));
  fs.writeFileSync(path.join(OUT, "paraphrase.json"), JSON.stringify(PARAPHRASE, null, 2));

  const pages = DOCS.reduce((s, d) => s + d.pages.length, 0);
  console.log(`corpus: ${DOCS.length} documents, ${pages} pages → ${path.relative(process.cwd(), OUT)}`);
  console.log(`golden: ${GOLDEN.length} literal + ${PARAPHRASE.length} paraphrase queries`);
  const byType = {};
  for (const d of DOCS) byType[d.type] = (byType[d.type] || 0) + 1;
  console.log("types :", Object.entries(byType).map(([k, v]) => `${k}=${v}`).join(" "));
}

if (require.main === module) main();
module.exports = { buildPdfPages, buildDocling, DOCS, GOLDEN, PARAPHRASE };
