// ============================================================================
// Audit file export (registry RT-03 e-archive / TX-EU-11 SAF-T-FEC-GoBD).
//
// The document is the EXPORT, hashed, so a later audit sees exactly what was
// handed over. That is the difference between "we can produce records" and "here
// is the artefact we produced, and here is its hash".
//
// The export is deterministic: same period + same data => same bytes => same
// hash. Nothing timestamps into the hashed body except the period itself, so the
// verification is meaningful rather than decorative.
// ============================================================================

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const { db, getConfig } = require("./config");
const store = require("./store");

const EXPORT_VERSION = "pat-auditfile/1";

/** Canonical JSON: sorted keys, no whitespace ambiguity, so the hash is stable. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");

/**
 * Build the export body for a period.
 * Includes: document manifest, the audit chain slice, retention posture, the Xdoc
 * catalog version and the registry coverage snapshot — i.e. enough for an auditor
 * to reconstruct what the system believed, not just what it stored.
 */
function build({ periodStart, periodEnd, standard = "pat_native" } = {}) {
  if (!periodStart || !periodEnd) throw new Error("periodStart and periodEnd are required (YYYY-MM-DD)");
  const pat = db();

  const documents = pat
    .prepare(
      `SELECT document_id, status, original_filename, mime_type, size_bytes, sha256, page_count, doc_type,
              source_channel, quarantine_state, converter, converter_version, conversion_duration_ms,
              retention_policy, retention_until, created_at, updated_at, error
         FROM documents
        WHERE date(created_at) BETWEEN date(?) AND date(?)
        ORDER BY document_id`
    )
    .all(periodStart, periodEnd);

  const artifacts = pat
    .prepare(
      `SELECT a.document_id, a.kind, a.sha256, a.bytes, a.page, a.created_at
         FROM document_artifacts a
         JOIN documents d ON d.document_id = a.document_id
        WHERE date(d.created_at) BETWEEN date(?) AND date(?)
        ORDER BY a.document_id, a.kind`
    )
    .all(periodStart, periodEnd);

  const audit = pat
    .prepare(
      `SELECT audit_id, document_id, event, actor, detail, prev_hash, hash, created_at
         FROM document_audit
        WHERE date(created_at) BETWEEN date(?) AND date(?)
        ORDER BY created_at, rowid`
    )
    .all(periodStart, periodEnd)
    .map((a) => ({ ...a, detail: a.detail ? JSON.parse(a.detail) : null }));

  const xdocs = pat
    .prepare("SELECT type_code, family, catalog_version FROM xdoc_types ORDER BY type_code")
    .all();

  const registry = pat
    .prepare("SELECT registry_id, coverage FROM registry_documents ORDER BY registry_id")
    .all();

  const body = {
    version: EXPORT_VERSION,
    standard,
    period: { start: periodStart, end: periodEnd },
    counts: {
      documents: documents.length,
      artifacts: artifacts.length,
      audit_events: audit.length,
      xdoc_types: xdocs.length,
      registry_documents: registry.length,
    },
    documents,
    artifacts,
    audit,
    xdoc_catalog: xdocs,
    registry_coverage: registry,
  };

  const text = canonical(body);
  return { body, text, sha256: sha256(text), record_count: documents.length + artifacts.length + audit.length };
}

/** Write the export immutably and return where it landed. */
function save(exported, { periodEnd } = {}) {
  const cfg = getConfig();
  const dir = path.join(cfg.storageRoot, "exports");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const abs = path.join(dir, `audit-${periodEnd || "period"}-${exported.sha256.slice(0, 12)}.json`);
  if (!fs.existsSync(abs)) store.writeImmutable(abs, exported.text);
  return { path: store.relativeToRoot(abs), sha256: exported.sha256, bytes: Buffer.byteLength(exported.text) };
}

/** Re-derive the hash from a stored export and compare it with what was recorded. */
function verify({ text = null, expectedHash = null } = {}) {
  if (!text) throw new Error("verify() needs the export text");
  let body;
  try {
    body = JSON.parse(text);
  } catch (e) {
    return { ok: false, reason: `not valid JSON: ${e.message}` };
  }
  const actual = sha256(canonical(body));
  if (expectedHash && actual !== expectedHash) return { ok: false, reason: "hash mismatch — the export was altered", actual, expected: expectedHash };
  if (body.version !== EXPORT_VERSION) return { ok: false, reason: `unexpected version ${body.version}`, actual };
  return { ok: true, sha256: actual, counts: body.counts, period: body.period };
}

/** Verify every saved export on disk against its filename-derived hash. */
function verifyAll() {
  const cfg = getConfig();
  const dir = path.join(cfg.storageRoot, "exports");
  if (!fs.existsSync(dir)) return { checked: 0, failures: [] };
  const failures = [];
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  for (const f of files) {
    const expected = (f.match(/-([0-9a-f]{12})\.json$/) || [])[1];
    const res = verify({ text: fs.readFileSync(path.join(dir, f), "utf8") });
    if (!res.ok || !expected || res.sha256.slice(0, 12) !== expected) {
      failures.push({ file: f, reason: res.reason || "hash does not match the filename", actual: res.sha256 ? res.sha256.slice(0, 12) : null, expected });
    }
  }
  return { checked: files.length, failures };
}

module.exports = { build, save, verify, verifyAll, canonical, EXPORT_VERSION };
