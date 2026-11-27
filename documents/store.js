// ============================================================================
// Immutable artifact storage.
//
// Layout (all under PAT_DOCUMENT_ROOT, which is never served by express.static):
//
//   <root>/<yyyy>/<mm>/<document_id>/original-<random><ext>   ← write-once
//   <root>/<yyyy>/<mm>/<document_id>/document.json            ← lossless Docling JSON
//   <root>/<yyyy>/<mm>/<document_id>/document.md              ← readable derivative
//   <root>/<yyyy>/<mm>/<document_id>/page-0001.png            ← optional review image
//   <root>/quarantine/<sha256>                                ← pre-conversion staging
//
// Documents are identified by UUID, never by path. `resolveArtifact` is the only
// function that turns an ID into a path, and it refuses anything that escapes
// the root (`..`, absolute paths, symlink-free prefix check).
// ============================================================================

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const { getConfig } = require("./config");

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const randomName = (bytes = 8) => crypto.randomBytes(bytes).toString("hex");

function root() {
  return getConfig().storageRoot;
}

/** Create storage + intake roots with private permissions (owner-only). */
function ensureRoots() {
  const cfg = getConfig();
  for (const dir of [cfg.storageRoot, cfg.intakeRoot, path.join(cfg.storageRoot, "quarantine")]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

/** <root>/<yyyy>/<mm>/<document_id>/ */
function documentDir(documentId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(documentId || ""))) {
    throw new Error("invalid document id");
  }
  const now = new Date();
  const dir = path.join(root(), String(now.getUTCFullYear()), String(now.getUTCMonth() + 1).padStart(2, "0"), documentId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Resolve an artifact path stored in the DB, refusing traversal. */
function resolveArtifact(relativePath) {
  const base = root();
  const abs = path.resolve(base, relativePath);
  if (abs !== base && !abs.startsWith(base + path.sep)) {
    throw new Error("artifact path escapes storage root");
  }
  return abs;
}

/**
 * Write an immutable file: fails if it already exists (no silent overwrite of
 * evidence), then drops group/other permissions.
 */
function writeImmutable(absPath, data) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(absPath, data, { flag: "wx", mode: 0o440 });
  return { bytes: Buffer.byteLength(data), sha256: sha256(Buffer.isBuffer(data) ? data : Buffer.from(String(data))) };
}

/**
 * Write a derived artifact. Re-conversion (retry, or recovery after a crash)
 * legitimately replaces document.md / document.json, so this must be able to
 * overwrite a file that is already 0440 — opening it for write would raise
 * EACCES. Write to a temp file, then rename over it: the replace is atomic and
 * never depends on the target's permissions, and the result stays read-only.
 */
function writeDerived(absPath, data) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true, mode: 0o700 });
  const tmp = `${absPath}.tmp-${randomName(4)}`;
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.renameSync(tmp, absPath);
    fs.chmodSync(absPath, 0o440);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch (_) {}
    throw err;
  }
  return { bytes: Buffer.byteLength(data), sha256: sha256(Buffer.isBuffer(data) ? data : Buffer.from(String(data))) };
}

/** Stage an upload in quarantine before it is accepted. */
function quarantine(buffer, digest) {
  ensureRoots();
  const dest = path.join(root(), "quarantine", digest);
  if (!fs.existsSync(dest)) fs.writeFileSync(dest, buffer, { mode: 0o600 });
  return dest;
}

function releaseQuarantine(digest) {
  const p = path.join(root(), "quarantine", digest);
  if (fs.existsSync(p)) fs.unlinkSync(p);
}

function relativeToRoot(absPath) {
  return path.relative(root(), absPath).split(path.sep).join("/");
}

/** Read evidence by artifact id path (server-side only — never exposed raw). */
function readArtifact(relativePath, maxBytes = 5 * 1024 * 1024) {
  const abs = resolveArtifact(relativePath);
  const stat = fs.statSync(abs);
  if (!stat.isFile()) throw new Error("artifact is not a file");
  if (stat.size > maxBytes) {
    const fd = fs.openSync(abs, "r");
    try {
      const buf = Buffer.alloc(maxBytes);
      fs.readSync(fd, buf, 0, maxBytes, 0);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  }
  return fs.readFileSync(abs, "utf8");
}

module.exports = {
  sha256,
  randomName,
  ensureRoots,
  documentDir,
  resolveArtifact,
  writeImmutable,
  writeDerived,
  quarantine,
  releaseQuarantine,
  relativeToRoot,
  readArtifact,
};
