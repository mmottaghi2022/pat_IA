// ============================================================================
// Intake gate — everything a file must survive before it is stored.
//
// Deterministic only: extension, magic bytes, MIME, size, filename, page count,
// and an optional malware-scan hook. No parsing, no LLM, no network.
//
// Document text is untrusted input. Nothing here interprets content; the
// sanitizer only removes characters that would corrupt logs or JSON.
// ============================================================================

const path = require("path");
const crypto = require("crypto");
const store = require("./store");

const SIG = {
  pdf: [{ magic: Buffer.from("%PDF-"), offset: 0 }],
  png: [{ magic: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), offset: 0 }],
  jpg: [{ magic: Buffer.from([0xff, 0xd8, 0xff]), offset: 0 }],
  tif: [
    { magic: Buffer.from([0x49, 0x49, 0x2a, 0x00]), offset: 0 },
    { magic: Buffer.from([0x4d, 0x4d, 0x00, 0x2a]), offset: 0 },
  ],
  zip: [
    { magic: Buffer.from([0x50, 0x4b, 0x03, 0x04]), offset: 0 },
    { magic: Buffer.from([0x50, 0x4b, 0x05, 0x06]), offset: 0 },
    { magic: Buffer.from([0x50, 0x4b, 0x07, 0x08]), offset: 0 },
  ],
};

const EXT_INFO = {
  pdf: { kind: "pdf", sig: "pdf", mimes: ["application/pdf"], mime: "application/pdf" },
  png: { kind: "image", sig: "png", mimes: ["image/png"], mime: "image/png" },
  jpg: { kind: "image", sig: "jpg", mimes: ["image/jpeg"], mime: "image/jpeg" },
  jpeg: { kind: "image", sig: "jpg", mimes: ["image/jpeg"], mime: "image/jpeg" },
  tif: { kind: "image", sig: "tif", mimes: ["image/tiff"], mime: "image/tiff" },
  tiff: { kind: "image", sig: "tif", mimes: ["image/tiff"], mime: "image/tiff" },
  docx: {
    kind: "office",
    sig: "zip",
    mimes: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/zip", "application/octet-stream"],
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  },
  xlsx: {
    kind: "office",
    sig: "zip",
    mimes: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/zip", "application/octet-stream"],
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  },
  pptx: {
    kind: "office",
    sig: "zip",
    mimes: ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "application/zip", "application/octet-stream"],
    mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  },
  txt: { kind: "text", sig: null, mimes: ["text/plain", "application/octet-stream"], mime: "text/plain" },
  // Structured e-invoices (EN 16931 / Peppol / UBL / CII). Accepted because they
  // are the one invoice format that arrives as data — OCR would add uncertainty
  // the file does not have, and lose the per-line VAT category a PDF never carries.
  xml: { kind: "structured", sig: null, mimes: ["application/xml", "text/xml", "application/octet-stream"], mime: "application/xml" },
  md: { kind: "text", sig: null, mimes: ["text/markdown", "text/plain", "application/octet-stream"], mime: "text/markdown" },
};

class IntakeError extends Error {
  constructor(code, message, status = 400, detail) {
    super(message);
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

/** Strip path components, control chars and leading dots from a client filename. */
function sanitizeFilename(raw) {
  const base = path.basename(String(raw || "").replace(/\\/g, "/")).replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!base || base === "." || base === "..") throw new IntakeError("BAD_FILENAME", "Filename is empty or unsafe");
  if (base.startsWith(".")) throw new IntakeError("BAD_FILENAME", "Hidden filenames are not accepted");
  return base.slice(0, 200);
}

function extOf(filename) {
  const e = path.extname(filename).toLowerCase().replace(/^\./, "");
  return e === "jpeg" ? "jpeg" : e;
}

function hasMagic(buffer, sigKey) {
  const candidates = SIG[sigKey];
  if (!candidates) return true; // text formats have no magic
  return candidates.some(({ magic, offset }) => buffer.length >= offset + magic.length && buffer.compare(magic, 0, magic.length, offset, offset + magic.length) === 0);
}

function isUtf8Text(buffer) {
  const sample = buffer.subarray(0, 8192);
  if (sample.includes(0x00)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * PDF page-count estimate without a PDF library (offline, no native deps).
 * Counts page objects and falls back to the /Pages /Count entry. Deliberately
 * an upper bound: it is a limit check, not a rendering contract.
 */
function estimatePdfPages(buffer) {
  const text = buffer.toString("latin1");
  const pageObjs = (text.match(/\/Type\s*\/Page[^s]/g) || []).length;
  let maxCount = 0;
  const re = /\/Count\s+(\d+)/g;
  let m;
  while ((m = re.exec(text))) maxCount = Math.max(maxCount, parseInt(m[1], 10) || 0);
  const pages = Math.max(pageObjs, maxCount > 0 && maxCount < 5000 ? maxCount : 0, 1);
  return Number.isFinite(pages) ? pages : 1;
}

/**
 * Validate an uploaded buffer against the configured limits.
 * @returns {{ok:true, ...}|{ok:false, code, message}}
 */
function validateUpload(buffer, meta, config) {
  const cfg = config || require("./config").getConfig();
  try {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new IntakeError("EMPTY_FILE", "Uploaded file is empty");
    }
    if (buffer.length > cfg.maxBytes) {
      throw new IntakeError("FILE_TOO_LARGE", `File is ${buffer.length} bytes; limit is ${cfg.maxBytes}`, 413);
    }

    const filename = sanitizeFilename(meta.filename);
    if (filename.length > cfg.maxFilename) {
      throw new IntakeError("BAD_FILENAME", `Filename is longer than ${cfg.maxFilename} characters`);
    }
    if (/[\\/]/.test(String(meta.filename || ""))) {
      throw new IntakeError("BAD_FILENAME", "Filename must not contain path separators");
    }

    const ext = extOf(filename);
    const info = EXT_INFO[ext];
    if (!info) throw new IntakeError("UNSUPPORTED_TYPE", `Extension .${ext || "(none)"} is not accepted`);
    if (!cfg.allowedExtensions.includes(ext)) {
      throw new IntakeError("UNSUPPORTED_TYPE", `Extension .${ext} is disabled by DOC_ALLOWED_EXTENSIONS`);
    }

    if (!hasMagic(buffer, info.sig)) {
      throw new IntakeError("BAD_SIGNATURE", `File content does not match a .${ext} file (magic bytes)`);
    }

    const declared = String(meta.mime || "").toLowerCase().split(";")[0].trim();
    if (declared && info.mimes.length && !info.mimes.includes(declared)) {
      throw new IntakeError("MIME_MISMATCH", `Declared MIME "${declared}" does not match .${ext}`, 415);
    }

    if (info.kind === "text" && !isUtf8Text(buffer)) {
      throw new IntakeError("BAD_ENCODING", "Text document is not valid UTF-8");
    }

    const pageCount = info.kind === "pdf" ? estimatePdfPages(buffer) : null;
    if (pageCount && pageCount > cfg.maxPages) {
      throw new IntakeError("TOO_MANY_PAGES", `Document has ~${pageCount} pages; limit is ${cfg.maxPages}`, 413);
    }

    return {
      ok: true,
      filename,
      ext,
      kind: info.kind,
      mime: info.mime,
      bytes: buffer.length,
      pageCount,
      sha256: store.sha256(buffer),
    };
  } catch (err) {
    if (err instanceof IntakeError) return { ok: false, code: err.code, message: err.message, status: err.status };
    return { ok: false, code: "INTAKE_ERROR", message: err.message, status: 400 };
  }
}

/**
 * Minimal single-file multipart/form-data parser.
 * Avoids adding a dependency (the project ships express + pg + sqlite only) and
 * keeps the surface small: one file part, optional text fields, size already
 * capped by express.raw().
 */
function parseMultipart(body, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ""));
  const boundary = m && (m[1] || m[2]);
  if (!boundary) throw new IntakeError("BAD_MULTIPART", "Missing multipart boundary");

  const delimiter = Buffer.from("--" + boundary);
  let index = body.indexOf(delimiter);
  const fields = {};
  let file = null;

  while (index !== -1) {
    const start = index + delimiter.length;
    if (body.slice(start, start + 2).toString() === "--") break;
    const headerEnd = body.indexOf(Buffer.from("\r\n\r\n"), start);
    if (headerEnd === -1) break;
    const next = body.indexOf(delimiter, headerEnd);
    if (next === -1) break;

    const headers = body.slice(start, headerEnd).toString("utf8");
    const content = body.slice(headerEnd + 4, Math.max(headerEnd + 4, next - 2));
    const nameMatch = /name="([^"]*)"/i.exec(headers);
    const fileMatch = /filename="([^"]*)"/i.exec(headers);
    const typeMatch = /content-type:\s*([^\r\n]+)/i.exec(headers);
    const field = nameMatch ? nameMatch[1] : "";

    if (fileMatch) {
      if (!file) {
        file = { filename: fileMatch[1], mime: typeMatch ? typeMatch[1].trim() : "", buffer: Buffer.from(content) };
      }
    } else if (field) {
      fields[field] = Buffer.from(content).toString("utf8");
    }
    index = next;
  }

  if (!file) throw new IntakeError("NO_FILE", 'No file part found (expected multipart field "file")');
  return { ...file, fields };
}

/**
 * Pluggable malware-scan hook. Uses DOC_SCAN_COMMAND when configured
 * (e.g. "clamdscan --no-summary -"); otherwise records the file as unscanned
 * so the gap is visible rather than silently assumed clean.
 */
async function scan(buffer) {
  const cfg = require("./config").getConfig();
  if (!cfg.scanCommand) return { state: "unscanned", detail: "no DOC_SCAN_COMMAND configured" };

  const { spawn } = require("child_process");
  return new Promise((resolve) => {
    let child;
    try {
      const [cmd, ...args] = cfg.scanCommand.split(/\s+/);
      child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      return resolve({ state: "unscanned", detail: "scanner failed to start: " + err.message });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (out += d.toString()));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ state: "unscanned", detail: "scanner error: " + err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const clean = code === 0;
      resolve({ state: clean ? "clean" : "infected", detail: out.trim().slice(0, 500) || `exit ${code}` });
    });
    child.stdin.end(buffer);
  });
}

/** Sanitize untrusted extracted text before it is stored or returned. */
function sanitizeText(text, maxChars = 200000) {
  return String(text || "")
    .replace(/\u0000/g, "")
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .slice(0, maxChars);
}

module.exports = {
  IntakeError,
  sanitizeFilename,
  extOf,
  validateUpload,
  parseMultipart,
  estimatePdfPages,
  scan,
  sanitizeText,
  EXT_INFO,
  _sha: (b) => crypto.createHash("sha256").update(b).digest("hex"),
};
