// ============================================================================
// Fixture generator — writes the PDFs used by the tests.
//
//   node tests/fixtures/make-fixtures.js
//
// Generates a real, valid one-page PDF (correct xref offsets, extractable text)
// so the intake gate is exercised with genuine bytes rather than a fake header.
// `not-a-pdf.pdf` is a PNG renamed to .pdf: it must be rejected on magic bytes.
// ============================================================================

const fs = require("fs");
const path = require("path");

const DIR = __dirname;

function buildPdf(lines) {
  const obj = [];
  const esc = (s) => s.replace(/[\\()]/g, "\\$&");

  const content =
    "BT\n/F1 12 Tf\n72 720 Td\n" +
    lines.map((l, i) => (i === 0 ? `(${esc(l)}) Tj` : `0 -18 Td\n(${esc(l)}) Tj`)).join("\n") +
    "\nET\n";

  obj[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  obj[2] = "<< /Type /Pages /Kids [3 0 R] /Count 1 >>";
  obj[3] =
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>";
  obj[4] = `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}endstream`;
  obj[5] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";

  let out = "%PDF-1.4\n";
  const offsets = [0];
  for (let i = 1; i < obj.length; i++) {
    offsets[i] = Buffer.byteLength(out, "latin1");
    out += `${i} 0 obj\n${obj[i]}\nendobj\n`;
  }
  const xrefStart = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${obj.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < obj.length; i++) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${obj.length} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const invoiceLines = [
  "ACME METALS LTD",
  "120 Foundry Road, Sheffield",
  "",
  "INVOICE",
  "Invoice No. INV-1001",
  "Invoice Date: 2026-03-04",
  "Due Date: 2026-04-03",
  "Vendor: Acme Metals",
  "Bill To: Pat Industries",
  "",
  "Description            Qty    Unit      Amount",
  "Steel bracket 40mm      100    4.00      400.00",
  "Mounting plate          50     8.00      400.00",
  "Fastener kit            50     2.50      125.00",
  "",
  "Subtotal: 925.00",
  "Tax: 75.00",
  "Total: 1000.00 USD",
  "",
  "Payment terms: Net 30",
];

function main() {
  fs.mkdirSync(DIR, { recursive: true });

  const invoice = buildPdf(invoiceLines);
  fs.writeFileSync(path.join(DIR, "invoice-clean.pdf"), invoice);

  // A PNG masquerading as a PDF — the magic-byte check must reject it.
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
    "base64"
  );
  fs.writeFileSync(path.join(DIR, "not-a-pdf.pdf"), png);

  console.log(`invoice-clean.pdf  ${invoice.length} bytes (valid PDF, 1 page)`);
  console.log(`not-a-pdf.pdf      ${png.length} bytes (PNG bytes, .pdf extension)`);
}

if (require.main === module) main();
module.exports = { buildPdf, invoiceLines };
