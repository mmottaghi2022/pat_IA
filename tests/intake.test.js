// ============================================================================
// Intake gate: file validation, magic bytes, limits, filename safety, multipart.
// Pure functions only — no DB, no network, no converter.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { setupEnv } = require("./helpers");
setupEnv();

const intake = require("../documents/intake");
const { buildConfig } = require("../documents/config");

const cfg = buildConfig(process.env);
const pdf = fs.readFileSync(path.join(__dirname, "fixtures", "invoice-clean.pdf"));
const fakePdf = fs.readFileSync(path.join(__dirname, "fixtures", "not-a-pdf.pdf"));

const ok = (buf, meta = {}) => intake.validateUpload(buf, { filename: "invoice.pdf", mime: "application/pdf", ...meta }, cfg);

test("accepts a clean digital PDF and computes sha256", () => {
  const r = ok(pdf);
  assert.equal(r.ok, true);
  assert.equal(r.kind, "pdf");
  assert.equal(r.ext, "pdf");
  assert.equal(r.pageCount, 1);
  assert.equal(r.sha256.length, 64);
  assert.equal(r.sha256, intake._sha(pdf));
});

test("rejects a non-PDF wearing a .pdf extension (magic bytes)", () => {
  const r = ok(fakePdf);
  assert.equal(r.ok, false);
  assert.equal(r.code, "BAD_SIGNATURE");
});

test("rejects an empty file", () => {
  const r = ok(Buffer.alloc(0));
  assert.equal(r.ok, false);
  assert.equal(r.code, "EMPTY_FILE");
});

test("rejects a file over DOC_MAX_BYTES", () => {
  const big = Buffer.concat([pdf, Buffer.alloc(cfg.maxBytes)]);
  const r = ok(big);
  assert.equal(r.ok, false);
  assert.equal(r.code, "FILE_TOO_LARGE");
  assert.equal(r.status, 413);
});

test("rejects path traversal and hidden filenames", () => {
  for (const filename of ["../../etc/passwd", "sub/dir/invoice.pdf", ".env", ".."]) {
    const r = intake.validateUpload(pdf, { filename, mime: "application/pdf" }, cfg);
    assert.equal(r.ok, false, `expected rejection for ${filename}`);
    assert.ok(["BAD_FILENAME", "UNSUPPORTED_TYPE"].includes(r.code));
  }
});

test("rejects an unsupported extension", () => {
  const r = intake.validateUpload(pdf, { filename: "run.exe", mime: "application/pdf" }, cfg);
  assert.equal(r.ok, false);
  assert.equal(r.code, "UNSUPPORTED_TYPE");
});

test("rejects a declared MIME that contradicts the extension", () => {
  const r = ok(pdf, { mime: "text/html" });
  assert.equal(r.ok, false);
  assert.equal(r.code, "MIME_MISMATCH");
});

test("rejects a PDF over DOC_MAX_PAGES", () => {
  // Mirror the page objects a longer document would contain.
  const many = Buffer.concat([pdf, Buffer.from("\n/Type /Page /Type /Page /Type /Page /Type /Page /Type /Page /Type /Page /Type /Page\n")]);
  const r = intake.validateUpload(many, { filename: "long.pdf", mime: "application/pdf" }, cfg);
  assert.equal(r.ok, false);
  assert.equal(r.code, "TOO_MANY_PAGES");
});

test("accepts UTF-8 text and rejects binary with a .txt extension", () => {
  const good = intake.validateUpload(Buffer.from("Invoice No. INV-1\nTotal: 10.00\n"), { filename: "note.txt", mime: "text/plain" }, cfg);
  assert.equal(good.ok, true);
  const bad = intake.validateUpload(Buffer.from([0x00, 0x01, 0x02, 0x00]), { filename: "note.txt", mime: "text/plain" }, cfg);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "BAD_ENCODING");
});

test("parses a single-file multipart body", () => {
  const boundary = "----patboundary";
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="uploaded_by"\r\n\r\nPriya\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="inv.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
    pdf,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const parsed = intake.parseMultipart(body, `multipart/form-data; boundary=${boundary}`);
  assert.equal(parsed.filename, "inv.pdf");
  assert.equal(parsed.mime, "application/pdf");
  assert.equal(parsed.fields.uploaded_by, "Priya");
  assert.equal(parsed.buffer.length, pdf.length);
});

test("multipart without a file part is rejected", () => {
  const boundary = "b1";
  const body = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="x"\r\n\r\n1\r\n--${boundary}--\r\n`);
  assert.throws(() => intake.parseMultipart(body, `multipart/form-data; boundary=${boundary}`), /No file part/);
});

test("sanitizer strips control characters from untrusted text", () => {
  assert.equal(intake.sanitizeText("Total\u0000: 10\u0007.00"), "Total: 10.00");
});
