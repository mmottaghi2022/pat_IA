// ============================================================================
// Document pipeline — the only place a document changes state.
//
//   uploaded -> queued -> converting -> converted -> needs_review -> validated
//                                     \-> failed
//
// Conversion runs in-process (bounded, single-flight) against the local Docling
// Serve. Artifacts are written immutably; validation never "fixes" anything, it
// opens review items; and `validated` requires an explicit human approval.
// ============================================================================

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const { db, getConfig, pg } = require("./config");
const store = require("./store");
const intake = require("./intake");
const audit = require("./audit");
const docling = require("./docling");
const einvoice = require("./einvoice");
const extract = require("./extract");
const validate = require("./validate");
const search = require("./search");
const retention = require("./retention");
const resolveMaster = require("./resolve");

const now = () => new Date().toISOString();

// --- queries ----------------------------------------------------------------
const PUBLIC_COLUMNS = `document_id, status, original_filename, mime_type, size_bytes, sha256,
  page_count, doc_type, uploaded_by, source_channel, error, attempts, quarantine_state,
  converter, converter_version, parser_version, conversion_duration_ms, converted_at,
  retention_policy, retention_until, immutable_at, owner_type, owner_id, tags,
  created_at, updated_at`;

function getDocument(documentId) {
  return db().prepare(`SELECT ${PUBLIC_COLUMNS} FROM documents WHERE document_id = ?`).get(documentId) || null;
}

function listDocuments({ status, docType, limit = 50 } = {}) {
  const where = [];
  const params = [];
  if (status) {
    where.push("status = ?");
    params.push(status);
  }
  if (docType) {
    where.push("doc_type = ?");
    params.push(docType);
  }
  const sql = `SELECT ${PUBLIC_COLUMNS} FROM documents ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC, rowid DESC LIMIT ?`;
  return db().prepare(sql).all(...params, Math.min(Math.max(limit, 1), 500));
}

function getArtifacts(documentId) {
  return db()
    .prepare("SELECT artifact_id, kind, mime_type, sha256, bytes, page, created_at FROM document_artifacts WHERE document_id = ? ORDER BY kind, page")
    .all(documentId);
}

function latestExtraction(documentId) {
  const row = db()
    .prepare("SELECT * FROM document_extractions WHERE document_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(documentId);
  if (!row) return null;
  return { ...row, payload: JSON.parse(row.payload) };
}

function latestValidation(documentId) {
  const row = db()
    .prepare("SELECT * FROM document_validations WHERE document_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(documentId);
  if (!row) return null;
  return { ...row, passed: !!row.passed, failures: JSON.parse(row.failures), checks: JSON.parse(row.checks) };
}

function reviews(documentId, { openOnly = false } = {}) {
  const sql = `SELECT * FROM document_reviews WHERE document_id = ? ${openOnly ? "AND status = 'open'" : ""} ORDER BY created_at DESC, rowid DESC`;
  return db().prepare(sql).all(documentId);
}

function actions(documentId) {
  return db().prepare("SELECT * FROM document_actions WHERE document_id = ? ORDER BY created_at DESC, rowid DESC").all(documentId).map((a) => ({ ...a, payload: JSON.parse(a.payload) }));
}

function setStatus(documentId, status, extra = {}) {
  const fields = ["status = ?", "updated_at = ?"];
  const params = [status, now()];
  for (const [k, v] of Object.entries(extra)) {
    fields.push(`${k} = ?`);
    params.push(v);
  }
  db().prepare(`UPDATE documents SET ${fields.join(", ")} WHERE document_id = ?`).run(...params, documentId);
}

// --- artifact persistence ---------------------------------------------------
function recordArtifact(documentId, kind, absPath, meta = {}) {
  const rel = store.relativeToRoot(absPath);
  db()
    .prepare(
      `INSERT OR REPLACE INTO document_artifacts (artifact_id, document_id, kind, relative_path, mime_type, sha256, bytes, page)
       VALUES (?,?,?,?,?,?,?,?)`
    )
    .run(crypto.randomUUID(), documentId, kind, rel, meta.mime_type || null, meta.sha256 || null, meta.bytes || null, meta.page || null);
  return rel;
}

/** Store base64 page images when the converter emits them (optional for review). */
function storePageImages(documentId, dir, doclingJson) {
  const pictures = Array.isArray(doclingJson?.pictures) ? doclingJson.pictures : [];
  let stored = 0;
  pictures.forEach((pic, i) => {
    const uri = pic?.image?.uri || pic?.image?.data || pic?.data;
    if (typeof uri !== "string" || !uri.startsWith("data:image/")) return;
    const m = /^data:image\/(png|jpeg|jpg);base64,(.+)$/.exec(uri);
    if (!m) return;
    const page = pic?.prov?.[0]?.page_no || null;
    const abs = path.join(dir, `page-${String(page || i + 1).padStart(4, "0")}.${m[1] === "jpeg" ? "jpg" : m[1]}`);
    if (!fs.existsSync(abs)) {
      const written = store.writeDerived(abs, Buffer.from(m[2], "base64"));
      recordArtifact(documentId, "page_image", abs, { mime_type: `image/${m[1]}`, ...written, page });
      stored++;
    }
  });
  return stored;
}

// --- intake -----------------------------------------------------------------
/**
 * Accept a validated buffer: dedupe → scan → store → queue.
 * @returns {Promise<{document:object, duplicate:boolean}>}
 */
async function accept(buffer, meta, { uploadedBy = "api", channel = "api" } = {}) {
  const cfg = getConfig();
  store.ensureRoots();

  const check = intake.validateUpload(buffer, meta, cfg);
  if (!check.ok) {
    const err = new intake.IntakeError(check.code, check.message, check.status || 400);
    throw err;
  }

  // Duplicate: same bytes were already accepted — return the original, never
  // create a second document (and never re-run conversion).
  const existing = db().prepare(`SELECT ${PUBLIC_COLUMNS} FROM documents WHERE sha256 = ?`).get(check.sha256);
  if (existing) {
    audit.append(existing.document_id, "upload_duplicate", { actor: uploadedBy, detail: { filename: check.filename } });
    return { document: existing, duplicate: true };
  }

  await store.quarantine(buffer, check.sha256);
  audit.append(null, "upload_received", {
    actor: uploadedBy,
    detail: { filename: check.filename, bytes: check.bytes, sha256: check.sha256, mime: check.mime, channel },
  });

  const scanResult = await intake.scan(buffer);
  if (scanResult.state === "infected") {
    store.releaseQuarantine(check.sha256);
    audit.append(null, "upload_rejected", { actor: "scanner", detail: { filename: check.filename, sha256: check.sha256, scan: scanResult } });
    throw new intake.IntakeError("MALWARE_DETECTED", "File failed the malware scan and was discarded", 422);
  }

  const documentId = crypto.randomUUID();
  const dir = store.documentDir(documentId);
  const storedName = `${documentId}-${store.randomName(8)}.${check.ext}`;
  const originalPath = path.join(dir, storedName);

  let written;
  try {
    written = store.writeImmutable(originalPath, buffer);
  } catch (err) {
    throw new intake.IntakeError("STORAGE_FAILED", "Could not persist the original file: " + err.message, 500);
  }
  store.releaseQuarantine(check.sha256);

  // The document row must exist before any artifact row (FK), so insert it in
  // 'uploaded' state and promote to 'queued' once evidence is registered.
  try {
    db()
      .prepare(
        `INSERT INTO documents (document_id, status, original_filename, stored_name, mime_type, size_bytes, sha256,
           page_count, uploaded_by, source_channel, quarantine_state, scan_detail)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        documentId,
        "uploaded",
        check.filename,
        storedName,
        check.mime,
        check.bytes,
        check.sha256,
        check.pageCount,
        uploadedBy,
        channel,
        scanResult.state,
        scanResult.detail || null
      );
  } catch (err) {
    // Lost a race with a concurrent identical upload: the unique sha256 index
    // is the authority, so return the winner instead of a 500.
    if (/UNIQUE constraint failed: documents.sha256/.test(err.message)) {
      try {
        fs.unlinkSync(originalPath);
      } catch (_) {}
      const winner = db().prepare(`SELECT ${PUBLIC_COLUMNS} FROM documents WHERE sha256 = ?`).get(check.sha256);
      if (winner) return { document: winner, duplicate: true };
    }
    throw err;
  }

  recordArtifact(documentId, "original", originalPath, {
    mime_type: check.mime,
    sha256: written.sha256,
    bytes: written.bytes,
  });
  setStatus(documentId, "queued");

  audit.append(documentId, "upload_accepted", {
    actor: uploadedBy,
    detail: { filename: check.filename, bytes: check.bytes, sha256: check.sha256, scan: scanResult.state, channel },
  });
  audit.append(documentId, "scan", { actor: "scanner", detail: scanResult });

  enqueue(documentId);
  return { document: getDocument(documentId), duplicate: false };
}

/** Move a file that was dropped into the watched intake folder into the store. */
async function ingestFromIntake(filename, { uploadedBy = "watch" } = {}) {
  const cfg = getConfig();
  const safe = intake.sanitizeFilename(filename);
  // Reject traversal outright instead of silently basenaming it away — a
  // caller that sends "../../etc/passwd" is not making a legitimate request.
  if (/[\\/]/.test(String(filename)) || safe !== String(filename)) {
    throw new intake.IntakeError("BAD_FILENAME", "Intake filename must be a bare name (no path separators)");
  }

  const abs = path.resolve(cfg.intakeRoot, safe);
  if (!abs.startsWith(path.resolve(cfg.intakeRoot) + path.sep)) throw new intake.IntakeError("BAD_FILENAME", "Path escapes the intake folder");
  if (!fs.existsSync(abs)) throw new intake.IntakeError("NOT_FOUND", `No file named "${safe}" in the intake folder`, 404);

  // Debug_1 N3: statSync follows a symlink, so write access to the watched folder was
  // enough to have the harness read (and store) an arbitrary file. lstat refuses the link.
  const lstat = fs.lstatSync(abs);
  if (lstat.isSymbolicLink()) {
    throw new intake.IntakeError("INTAKE_SYMLINK_REFUSED", `"${safe}" is a symbolic link; intake accepts real files only`, 400);
  }
  const stat = fs.statSync(abs);
  if (!stat.isFile()) throw new intake.IntakeError("NOT_A_FILE", "Intake entry is not a regular file");
  if (stat.size > cfg.maxBytes) throw new intake.IntakeError("FILE_TOO_LARGE", "File exceeds DOC_MAX_BYTES", 413);

  const buffer = fs.readFileSync(abs);
  const result = await accept(buffer, { filename: safe, mime: "" }, { uploadedBy, channel: "watch" });
  fs.unlinkSync(abs);
  return result;
}

// --- conversion + validation worker ----------------------------------------
// Single-flight: a second drain() joins the in-flight run instead of returning
// early, so callers (and tests) can await real completion.
let currentRun = null;
let watcher = null;
let workerStopped = false;

function enqueue(documentId) {
  if (workerStopped) return;
  setImmediate(() => drain().catch((err) => console.error("[documents] worker error:", err.message)));
}

function drain() {
  if (currentRun) return currentRun;
  // NOTE: assign first, run second — running inside the assignment means a
  // synchronous completion clears currentRun before the assignment lands,
  // leaving a stale resolved promise that silently blocks later drains.
  currentRun = runQueue().finally(() => {
    currentRun = null;
  });
  return currentRun;
}

async function runQueue() {
  for (;;) {
    const next = db().prepare("SELECT document_id FROM documents WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1").get();
    if (!next) return;
    await processDocument(next.document_id);
  }
}

async function processDocument(documentId) {
  const cfg = getConfig();
  const doc = db().prepare("SELECT * FROM documents WHERE document_id = ?").get(documentId);
  if (!doc || !["queued", "uploaded"].includes(doc.status)) return;

  setStatus(documentId, "converting", { attempts: (doc.attempts || 0) + 1, error: null });
  audit.append(documentId, "conversion_started", { actor: "pipeline", detail: { attempt: (doc.attempts || 0) + 1 } });

  // The original is the only irreplaceable input. Never assume it is there:
  // a crash mid-accept (or an operator mistake) would otherwise throw a bare
  // TypeError and leave the document spinning in 'converting' forever.
  const original = db()
    .prepare("SELECT relative_path FROM document_artifacts WHERE document_id = ? AND kind = 'original'")
    .get(documentId);
  if (!original) {
    setStatus(documentId, "failed", { error: "UPLOAD_INTERRUPTED: original artifact missing" });
    audit.append(documentId, "conversion_failed", { actor: "pipeline", detail: { code: "UPLOAD_INTERRUPTED" } });
    openReview(documentId, {
      code: "UPLOAD_INTERRUPTED",
      reason: "Original file is missing — re-upload the document",
      severity: "blocking",
    });
    return;
  }
  const originalAbs = store.resolveArtifact(original.relative_path);
  const dir = path.dirname(originalAbs);
  const buffer = fs.readFileSync(originalAbs);

  let conversion;
  try {
    // A structured e-invoice is already data. Rendering it into the same shape the
    // converter produces keeps ONE extraction path: the same extractor, the same
    // validation and the same Xdoc assembly read a UBL file and a scanned PDF.
    conversion = einvoice.isStructured(buffer, doc.original_filename)
      ? einvoice.toConversion(buffer, doc.original_filename).conversion
      : await docling.convert(buffer, {
          filename: doc.original_filename,
          mime: doc.mime_type,
          documentId,
        });
  } catch (err) {
    const attempts = (doc.attempts || 0) + 1;
    const retry = attempts < cfg.maxAttempts && !["SCHEMA_MISMATCH", "REMOTE_CONVERTER_BLOCKED"].includes(err.code);
    if (retry) {
      setStatus(documentId, "queued", { error: err.message });
      audit.append(documentId, "conversion_retry", { actor: "pipeline", detail: { code: err.code, message: err.message, attempt: attempts } });
      await new Promise((r) => setTimeout(r, 1000 * attempts));
      return processDocument(documentId);
    }
    setStatus(documentId, "failed", { error: `${err.code || "CONVERSION_FAILED"}: ${err.message}` });
    audit.append(documentId, "conversion_failed", { actor: "pipeline", detail: { code: err.code, message: err.message, detail: err.detail || null } });
    openReview(documentId, {
      code: "CONVERSION_FAILED",
      reason: `Conversion failed — ${err.message}`,
      severity: "blocking",
      validationId: null,
    });
    return;
  }

  // Persist artifacts: markdown is a derivative, JSON is canonical.
  const mdPath = path.join(dir, "document.md");
  const jsonPath = path.join(dir, "document.json");
  const mdWritten = store.writeDerived(mdPath, conversion.markdown || "");
  const jsonWritten = store.writeDerived(jsonPath, JSON.stringify(conversion.json || {}, null, 2));
  recordArtifact(documentId, "markdown", mdPath, { mime_type: "text/markdown", ...mdWritten });
  recordArtifact(documentId, "docling_json", jsonPath, { mime_type: "application/json", ...jsonWritten });
  const images = storePageImages(documentId, dir, conversion.json);

  // Retrieval index: page-bounded chunks so every hit carries an exact citation.
  // A failure here must not fail the document — the text is still readable.
  try {
    const idx = search.indexDocument(documentId, { json: conversion.json, markdown: conversion.markdown });
    audit.append(documentId, "index_built", { actor: "pipeline", detail: idx });
  } catch (err) {
    audit.append(documentId, "index_failed", { actor: "pipeline", detail: { message: err.message } });
  }

  const p = conversion.provenance;
  setStatus(documentId, "converted", {
    page_count: conversion.pageCount || doc.page_count || null,
    converter: p.converter,
    converter_version: p.converter_version,
    parser_version: p.parser_version,
    model_artifact: p.model_artifact,
    conversion_config: JSON.stringify(p.config),
    conversion_duration_ms: p.duration_ms,
    converted_at: now(),
  });
  audit.append(documentId, "conversion_completed", {
    actor: "pipeline",
    detail: {
      converter: p.converter,
      converter_version: p.converter_version,
      endpoint: p.endpoint,
      config: p.config,
      duration_ms: p.duration_ms,
      warnings: p.warnings,
      page_images: images,
      markdown_bytes: mdWritten.bytes,
      json_bytes: jsonWritten.bytes,
    },
  });

  // --- extraction (deterministic, pluggable) ---
  let extraction;
  try {
    const current = db().prepare("SELECT doc_type, page_count FROM documents WHERE document_id = ?").get(documentId);
    const model = await extract.extract({
      markdown: conversion.markdown,
      doclingJson: conversion.json,
      filename: doc.original_filename,
      pageCount: conversion.pageCount || current.page_count,
    });
    extraction = {
      document_id: documentId,
      document_type: model.document_type,
      review_status: "needs_review",
      fields: model.fields,
      line_items: model.line_items,
      classification: model.classification,
      page_count: model.page_count,
      extractor: model.extractor,
      extractor_version: model.extractor_version,
      warnings: model.warnings || [],
    };
    // Item-master resolution: an object_id in the text is evidence, not a match.
    // Unresolved lines raise a review item rather than becoming a silent null.
    let resolution = { resolved: 0, unresolved: [], warnings: [] };
    if (Array.isArray(extraction.line_items) && extraction.line_items.length) {
      const r = resolveMaster.resolveLines(extraction.line_items);
      extraction.line_items = r.lines;
      resolution = { resolved: r.resolved, unresolved: r.unresolved, warnings: r.warnings };
      extraction.warnings = [...(extraction.warnings || []), ...r.warnings];
      for (const w of r.warnings) {
        openReview(documentId, {
          code: w.code,
          reason: w.message,
          // A warning, not a blocker: a supplier's SKU typo must not stop the
          // document, but it must be visible before an action is proposed.
          severity: "warning",
        });
      }
    }

    const extractionId = crypto.randomUUID();
    db()
      .prepare("INSERT INTO document_extractions (extraction_id, document_id, extractor, extractor_version, document_type, payload) VALUES (?,?,?,?,?,?)")
      .run(extractionId, documentId, model.extractor, model.extractor_version, model.document_type, JSON.stringify(extraction));
    db().prepare("UPDATE documents SET doc_type = ?, updated_at = ? WHERE document_id = ?").run(model.document_type, now(), documentId);
    audit.append(documentId, "extraction", {
      actor: "extractor",
      detail: {
        extractor: model.extractor,
        version: model.extractor_version,
        document_type: model.document_type,
        fields: Object.keys(model.fields).length,
        line_items: model.line_items.length,
        items_resolved: resolution.resolved,
        items_unresolved: resolution.unresolved.length,
      },
    });
    extraction.extraction_id = extractionId;

    // --- claims (derived from the extraction above; no new extraction path) ---------------------------
    // The bundle is the artifact the Rust indexer consumes. Claim derivation is deterministic and local; it
    // never invents a revision, a supersession or an effective date, so the only values carried here are the
    // ones the pipeline actually has. A failure to write the bundle is recorded as a review, not swallowed.
    try {
      const claims = require("./claims");
      const sha = db()
        .prepare("SELECT sha256 FROM documents WHERE document_id = ?")
        .get(documentId)?.sha256 || null;
      const bundle = claims.buildBundle({
        documentId,
        organisationId: require("./index-reconcile").settings().organisation,
        tenantId: require("./index-reconcile").settings().tenant,
        documentSha256: sha,
        extraction,
        method: model.extractor,
      });
      const bundlePath = path.join(store.documentDir(documentId), "claims.json");
      const written = store.writeImmutable(bundlePath, JSON.stringify(bundle, null, 2) + "\n");
      recordArtifact(documentId, "extraction", bundlePath, {
        mime_type: "application/json",
        ...written,
      });
      audit.append(documentId, "claims_derived", {
        actor: "extractor",
        detail: { claims: bundle.claims.length, skipped: bundle.skipped.length, digest: bundle.content_sha256 },
      });

      // --- ingestion analyst (opt-in) ----------------------------------------------------------------
      // The pat agent already exists (pat-ai.js, configured provider) — this is the wire, not a second LLM.
      // It returns a review note: discrepancies, missing fields, a recommended action. It cannot post to the
      // ledger, cannot change extraction and cannot approve anything, and it is recorded in document_audit.
      //
      // Non-fatal by construction: ingestion must never fail because a model is unreachable, and the flag is
      // off by default because enabling it sends document text to the agent's provider on every ingestion.
      try {
        const ingestAgent = require("./ingest-agent");
        if (ingestAgent.available().configured) {
          const analysis = await ingestAgent.analyse({
            documentId, filename: doc.filename, extraction, claims: bundle.claims, pageCount: doc.page_count,
          });
          ingestAgent.record(pat, { documentId }, analysis);
          audit.append(documentId, "ingest_agent_analysis", {
            actor: "pat-agent",
            detail: { state: analysis.state, action: analysis.recommended_action || null,
                      discrepancies: (analysis.discrepancies || []).length, ms: analysis.ms || null },
          });
        }
      } catch (err) {
        audit.append(documentId, "ingest_agent_failed", { actor: "pat-agent", detail: { reason: err.message } });
      }

      // --- indexing job ------------------------------------------------------------------------------
      // The bundle is durable above, so the artifact is now eligible for indexing. The job is created only when
      // that write succeeded: a job for an artifact that does not exist is a job that can only fail.
      //
      // This is a cross-store boundary (SQLite workflow -> PostgreSQL job), so it cannot share the SQLite
      // transaction. What makes it safe instead is the outbox's UNIQUE (topic, idempotency_key): a repeated
      // notification, a retried request or a double delivery collapses onto one job. The window where the
      // artifact exists and no job does is closed by `scripts/index-reconcile.js`, which re-notifies from the
      // artifact (documented, not hidden).
      try {
        const { pg } = require("./config");
        const deployScope = require("./index-reconcile").settings();
        const client = pg();
        // `documents` has no tenant/organisation column, so scope comes from the deployment configuration —
        // the same source the reconciler uses. Inventing a per-document owner here would be a fiction.
        const orgId = deployScope.organisation;
        const tenantId = deployScope.tenant;
        if (!orgId || !tenantId) {
          audit.append(documentId, "index_job_skipped", {
            actor: "pipeline",
            detail: { reason: "no deployment organisation configured (PAT_ORGANISATION_ID): a claim belongs to somebody" },
          });
        } else {
          const key = `index:${documentId}:${bundle.document.revision || "none"}:${bundle.content_sha256.slice(0, 32)}`;
          const relative = written.rel || null;
          client
            .query(
              `INSERT INTO platform.event_outbox (tenant_id, organisation_id, topic, payload, idempotency_key)
               VALUES ($1, $2, 'rag.index.document', $3::jsonb, $4)
               ON CONFLICT (topic, idempotency_key) DO NOTHING`,
              [
                tenantId,
                orgId,
                JSON.stringify({
                  document_id: documentId,
                  revision: bundle.document.revision || null,
                  claims_artifact: relative,
                  claims_digest: bundle.content_sha256,
                  processing_version: 1,
                }),
                key,
              ]
            )
            .then((res) => {
              audit.append(documentId, res.rowCount ? "index_job_created" : "index_job_duplicate", {
                actor: "pipeline",
                detail: { idempotency_key: key },
              });
            })
            .catch((err) => {
              audit.append(documentId, "index_job_failed", { actor: "pipeline", detail: { message: err.message } });
            });
        }
      } catch (err) {
        audit.append(documentId, "index_job_failed", { actor: "pipeline", detail: { message: err.message } });
      }
    } catch (err) {
      audit.append(documentId, "claims_failed", { actor: "extractor", detail: { message: err.message } });
      openReview(documentId, {
        code: "CLAIMS_FAILED",
        reason: err.message,
        severity: "warning",
      });
    }
  } catch (err) {
    setStatus(documentId, "failed", { error: "EXTRACTION_FAILED: " + err.message });
    audit.append(documentId, "extraction_failed", { actor: "extractor", detail: { message: err.message } });
    openReview(documentId, { code: "EXTRACTION_FAILED", reason: err.message, severity: "blocking" });
    return;
  }

  // Retention is stamped as soon as the type is known — not by a human later.
  try {
    retention.assign(documentId, { sourceType: extraction.document_type });
  } catch (err) {
    audit.append(documentId, "retention_failed", { actor: "pipeline", detail: { message: err.message } });
  }

  await runValidation(documentId, { extraction, actor: "pipeline" });
}

/** Re-runnable validation. Creates review items but never edits extracted values. */
async function runValidation(documentId, { extraction = null, actor = "api" } = {}) {
  const doc = getDocument(documentId);
  if (!doc) throw new Error("document not found");
  const model = extraction || (latestExtraction(documentId) || {}).payload;
  if (!model) throw new Error("no extraction available for this document");

  const result = await validate.validateDocument(doc, model);
  const validationId = crypto.randomUUID();

  db()
    .prepare("INSERT INTO document_validations (validation_id, document_id, extraction_id, passed, failures, checks) VALUES (?,?,?,?,?,?)")
    .run(validationId, documentId, model.extraction_id || null, result.passed ? 1 : 0, JSON.stringify(result.failures), JSON.stringify(result.checks));

  // Open review items for the failures. Nothing is auto-corrected.
  for (const f of result.failures) {
    openReview(documentId, {
      code: f.code,
      reason: f.message,
      severity: f.severity || "blocking",
      validationId,
      assignee: doc.doc_type === "bank_statement" ? "Priya Nair" : "Priya Nair",
    });
  }

  audit.append(documentId, "validation", {
    actor,
    detail: { validation_id: validationId, passed: result.passed, failures: result.failures.map((f) => f.code) },
  });

  // Conversion+validation always land in needs_review; a human moves it to
  // validated. That is the gate, not a formality.
  if (doc.status !== "failed") setStatus(documentId, "needs_review");
  return { validation_id: validationId, ...result };
}

function openReview(documentId, { code, reason, severity = "blocking", validationId = null, assignee = null }) {
  // Collapse duplicates: one open review per (document, code) keeps the queue sane.
  const existing = db()
    .prepare("SELECT review_id FROM document_reviews WHERE document_id = ? AND code = ? AND status = 'open'")
    .get(documentId, code);
  if (existing) return existing.review_id;

  const reviewId = crypto.randomUUID();
  db()
    .prepare("INSERT INTO document_reviews (review_id, document_id, validation_id, code, reason, severity, assignee) VALUES (?,?,?,?,?,?,?)")
    .run(reviewId, documentId, validationId, code, reason, severity, assignee);
  audit.append(documentId, "review_opened", { actor: "validator", detail: { code, severity, reason } });
  return reviewId;
}

function resolveReview(documentId, reviewId, { actor, resolution = "", status = "resolved" } = {}) {
  const row = db().prepare("SELECT * FROM document_reviews WHERE review_id = ? AND document_id = ?").get(reviewId, documentId);
  if (!row) throw new Error("review not found");
  if (row.status !== "open") return row;
  db()
    .prepare("UPDATE document_reviews SET status = ?, resolved_by = ?, resolution = ?, resolved_at = ? WHERE review_id = ?")
    .run(status, actor || "unknown", resolution, now(), reviewId);
  audit.append(documentId, "review_resolved", { actor: actor || "unknown", detail: { review_id: reviewId, status, resolution } });
  return db().prepare("SELECT * FROM document_reviews WHERE review_id = ?").get(reviewId);
}

/**
 * Explicit human approval. This is a REVIEW decision only — it never posts a
 * ledger entry. Any downstream write must go through the existing ERP path
 * (HIL/accounting gates) with its own authorisation.
 */
function approveDocument(documentId, { actor, note = "" } = {}) {
  if (!actor) throw new intake.IntakeError("ACTOR_REQUIRED", "Approval requires an identified actor (approved_by)", 400);

  const doc = getDocument(documentId);
  if (!doc) throw new intake.IntakeError("NOT_FOUND", "document not found", 404);
  if (doc.status === "failed") throw new intake.IntakeError("INVALID_STATE", "A failed document cannot be approved", 409);
  if (doc.status === "validated") return { document: doc, already: true };

  // Debug_1 H5: approval only refused `failed` and open blocking reviews — and a freshly
  // uploaded document has neither, so it could be marked `validated` before anything had
  // been converted or read. Approval is the END of the pipeline: converted, extracted, and
  // with a validation verdict on record.
  if (!["needs_review", "converted"].includes(doc.status)) {
    throw new intake.IntakeError(
      "NOT_READY",
      `A document must be converted before it is approved (status is "${doc.status}")`,
      409
    );
  }
  const extraction = db()
    .prepare("SELECT extraction_id FROM document_extractions WHERE document_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(documentId);
  if (!extraction) {
    throw new intake.IntakeError("NO_EXTRACTION", "Nothing was extracted from this document — approve after conversion", 409);
  }

  const blocking = db()
    .prepare("SELECT review_id, code, reason FROM document_reviews WHERE document_id = ? AND status = 'open' AND severity = 'blocking'")
    .all(documentId);
  if (blocking.length) {
    throw new intake.IntakeError("BLOCKING_REVIEWS", `Cannot approve: ${blocking.length} blocking review item(s) open (${blocking.map((b) => b.code).join(", ")})`, 409);
  }

  // H5 (continued): a passed verdict is required as well. Ordered after the blocking
  // reviews so a reviewer is told what to fix, not merely that something is wrong.
  const verdict = db()
    .prepare("SELECT passed FROM document_validations WHERE document_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(documentId);
  if (!verdict) {
    throw new intake.IntakeError("NO_VALIDATION", "No validation verdict on record — approve after validation", 409);
  }
  if (Number(verdict.passed) !== 1) {
    throw new intake.IntakeError("VALIDATION_FAILED", "The latest validation did not pass; resolve the findings first", 409);
  }

  setStatus(documentId, "validated");
  audit.append(documentId, "approval", { actor, detail: { note, reviews_open: reviews(documentId, { openOnly: true }).length } });
  return { document: getDocument(documentId), already: false };
}

// --- downstream proposals ---------------------------------------------------
// The downstream actions a validated document can PROPOSE. `record_goods_receipt`
// and `adjust_stock` are here because a receipt is an action like any other: the
// movement is proposed, then approved — the receipt note does not book itself.
const ACTION_TYPES = [
  "record_invoice",
  "record_payment",
  "create_purchase_order",
  "send_supplier_message",
  "record_goods_receipt",
  "adjust_stock",
];

/**
 * Record a PROPOSAL only. Acceptance criterion 7: extraction can never cause an
 * ERP write. Nothing in this module calls the posting engine.
 */
function proposeAction(documentId, { actionType, payload = {}, proposedBy = "pat", rationale = "" } = {}) {
  const doc = getDocument(documentId);
  if (!doc) throw new intake.IntakeError("NOT_FOUND", "document not found", 404);
  if (!ACTION_TYPES.includes(actionType)) {
    throw new intake.IntakeError("BAD_ACTION", `action_type must be one of: ${ACTION_TYPES.join(", ")}`, 400);
  }
  if (doc.status !== "validated") {
    throw new intake.IntakeError("NOT_VALIDATED", `Document is ${doc.status}; only a validated document may produce an action proposal`, 409);
  }

  const actionId = crypto.randomUUID();
  db()
    .prepare("INSERT INTO document_actions (action_id, document_id, action_type, payload, status, proposed_by) VALUES (?,?,?,?,?,?)")
    .run(actionId, documentId, actionType, JSON.stringify({ ...payload, rationale }), "proposed", proposedBy);
  audit.append(documentId, "action_proposed", { actor: proposedBy, detail: { action_id: actionId, action_type: actionType, rationale } });
  return actions(documentId).find((a) => a.action_id === actionId);
}

function decideAction(documentId, actionId, { decision, actor, note = "" } = {}) {
  if (!["approved", "rejected"].includes(decision)) throw new intake.IntakeError("BAD_DECISION", "decision must be approved or rejected", 400);
  if (!actor) throw new intake.IntakeError("ACTOR_REQUIRED", "A decision requires an identified actor", 400);

  const row = db().prepare("SELECT * FROM document_actions WHERE action_id = ? AND document_id = ?").get(actionId, documentId);
  if (!row) throw new intake.IntakeError("NOT_FOUND", "action not found", 404);
  if (row.status !== "proposed") throw new intake.IntakeError("INVALID_STATE", `Action is already ${row.status}`, 409);

  db()
    .prepare("UPDATE document_actions SET status = ?, approved_by = ?, decision_note = ?, decided_at = ? WHERE action_id = ?")
    .run(decision, actor, note, now(), actionId);

  // Debug_1 M3: approval only changed a status — the approved action was never carried
  // anywhere. An approved Xdoc now enters the ledger's posting path as a PROPOSAL whose
  // lines are the legs the catalog resolved (not a gross total), and an accountant
  // releases it. So "approved" means "in the pipeline", and no document approval can post
  // on its own.
  let proposal = null;
  if (decision === "approved") {
    try {
      proposal = proposeFromAction({ documentId, actionId, row, actor, note });
    } catch (err) {
      audit.append(documentId, "action_post_failed", { actor, detail: { action_id: actionId, message: err.message, code: err.code || null } });
      throw err;
    }
  }

  audit.append(documentId, "action_decided", { actor, detail: { action_id: actionId, decision, note, proposal_id: proposal?.proposal_id || null } });
  return { ...actions(documentId).find((a) => a.action_id === actionId), ledger_proposal: proposal };
}

/**
 * Turn an approved document action into a ledger proposal.
 *
 * The Xdoc's legs are the posting instruction — account codes and amounts resolved by the
 * catalog from the document, not by a model. A `journal_entry` operation carries them
 * verbatim, keyed to the action id so it can be posted at most once.
 */
function proposeFromAction({ documentId, actionId, row, actor, note }) {
  const proposals = require("../ledger/proposals");
  let payload;
  try {
    payload = JSON.parse(row.payload || "{}");
  } catch (_) {
    payload = {};
  }
  const xdoc = payload.xdoc || null;
  if (!xdoc || !Array.isArray(xdoc.legs) || !xdoc.legs.length) {
    // Not a ledger-bearing action (a packing list, an object approval): nothing to post.
    return { skipped: true, reason: "this action posts nothing to the ledger" };
  }

  const currency = payload.currency || "USD";
  const lines = xdoc.legs.map((leg) => ({
    account_code: leg.account_code,
    debit: leg.side === "debit" ? leg.amount : 0,
    credit: leg.side === "credit" ? leg.amount : 0,
    currency,
    tags: { xdoc_type: xdoc.type_code, document_id: documentId, action_id: actionId },
  }));

  const proposal = proposals.propose(
    {
      operation_type: "journal_entry",
      entry_type: `xdoc:${xdoc.type_code}`,
      reason: payload.rationale || `${xdoc.type_code} approved for ${documentId}`,
      source_ref: actionId,
      approved_by: actor,
      created_by: row.proposed_by || actor,
      lines,
      tags: { xdoc_type: xdoc.type_code, document_id: documentId },
      decision_note: note,
    },
    { actor: { name: actor, role: null } }
  );
  audit.append(documentId, "action_proposed_to_ledger", {
    actor,
    detail: { action_id: actionId, proposal_id: proposal.proposal_id, lines: lines.length, xdoc: xdoc.type_code },
  });
  return proposal;
}

// --- watched intake folder --------------------------------------------------
function startWatcher() {
  const cfg = getConfig();
  if (!cfg.watchIntake || watcher) return null;
  store.ensureRoots();

  const pending = new Map();
  const sweep = (name) => {
    if (!name || name.startsWith(".")) return;
    clearTimeout(pending.get(name));
    pending.set(
      name,
      setTimeout(async () => {
        pending.delete(name);
        try {
          const result = await ingestFromIntake(name, { uploadedBy: "watcher" });
          console.log(`[documents] intake ${name} -> ${result.document.document_id}${result.duplicate ? " (duplicate)" : ""}`);
        } catch (err) {
          console.error(`[documents] intake ${name} rejected: ${err.message}`);
        }
      }, 750)
    );
  };

  watcher = fs.watch(cfg.intakeRoot, (event, name) => sweep(typeof name === "string" ? name : null));
  // Files already sitting there when the service starts are picked up too.
  for (const name of fs.readdirSync(cfg.intakeRoot)) sweep(name);
  console.log(`[documents] watching intake folder ${cfg.intakeRoot}`);
  return watcher;
}

function stopWatcher() {
  if (watcher) {
    watcher.close();
    watcher = null;
  }
}

/** Used by tests: stop the worker and watcher. */
function shutdown() {
  workerStopped = true;
  stopWatcher();
}

function resume() {
  workerStopped = false;
}

// --- recovery after a crash / restart --------------------------------------
/**
 * Recover work stranded by a crash or restart. Idempotent and safe to call at
 * any time (server boot calls it before accepting new traffic).
 *
 * Three cases, all of which previously sat silent forever:
 *   uploaded   -> original registered? requeue : fail + blocking review
 *   converting -> older than the conversion budget => requeued (output is lost)
 *   queued     -> nothing to fix, just restart the worker
 *
 * Timestamps are compared with SQLite's datetime() so the mixed formats in the
 * table (datetime('now') defaults vs ISO strings from setStatus) both parse.
 */
function resumeQueued({ actor = "boot" } = {}) {
  const cfg = getConfig();
  const summary = { requeued: 0, interrupted: 0, queued: 0, stranded: [] };

  // 1. Interrupted between insert and 'queued' (crash mid-accept).
  for (const { document_id } of db().prepare("SELECT document_id FROM documents WHERE status = 'uploaded'").all()) {
    const hasOriginal = db()
      .prepare("SELECT 1 FROM document_artifacts WHERE document_id = ? AND kind = 'original'")
      .get(document_id);
    if (hasOriginal) {
      setStatus(document_id, "queued");
      audit.append(document_id, "upload_recovered", { actor, detail: { from: "uploaded" } });
      summary.requeued++;
      summary.stranded.push({ document_id, recovered: "queued" });
    } else {
      setStatus(document_id, "failed", { error: "UPLOAD_INTERRUPTED: original artifact missing" });
      audit.append(document_id, "upload_interrupted", { actor, detail: {} });
      openReview(document_id, {
        code: "UPLOAD_INTERRUPTED",
        reason: "Upload was interrupted before the original file was registered — re-upload the document",
        severity: "blocking",
      });
      summary.interrupted++;
      summary.stranded.push({ document_id, recovered: "failed" });
    }
  }

  // 2. Conversions abandoned by a previous process. Nothing can be in flight at
  //    boot, so anything older than twice the conversion budget is dead.
  const staleSeconds = Math.max(Math.ceil(cfg.doclingTimeoutMs / 1000) * 2, 300);
  const stale = db()
    .prepare(
      `SELECT document_id FROM documents
        WHERE status = 'converting'
          AND datetime(COALESCE(updated_at, created_at)) < datetime('now', ?)`
    )
    .all(`-${staleSeconds} seconds`);
  for (const { document_id } of stale) {
    setStatus(document_id, "queued", { error: null });
    audit.append(document_id, "conversion_reaped", { actor, detail: { stale_after_seconds: staleSeconds } });
    summary.requeued++;
    summary.stranded.push({ document_id, recovered: "queued" });
  }

  // 3. Restart the worker for anything waiting.
  summary.queued = db().prepare("SELECT count(*) c FROM documents WHERE status = 'queued'").get().c;
  if (summary.queued) enqueue();
  return summary;
}


// --- re-conversion (operator action) ---------------------------------------
/**
 * Re-run conversion + extraction for an existing document.
 *
 * Why it exists: conversion is keyed on SHA-256, so an identical upload returns
 * the existing document and never re-runs the extractor. Without this, every fix
 * to extract.js applies only to documents that have not been ingested yet — and
 * verification has to perturb files to get a fresh conversion.
 *
 * What it does NOT do: touch the evidence. The original's bytes, name and hash are
 * immutable (triggers enforce it); only derived artifacts and the model are rebuilt.
 * Prior extractions stay in the table — the model is history, not state.
 */
function reconvert(documentId, { actor = "api", reason = null } = {}) {
  const pat = db();
  const doc = pat.prepare("SELECT * FROM documents WHERE document_id = ?").get(documentId);
  if (!doc) {
    const err = new Error("document not found");
    err.code = "NOT_FOUND";
    err.status = 404;
    throw err;
  }
  if (doc.status === "converting") {
    const err = new Error("document is converting right now — wait for it to finish");
    err.code = "IN_PROGRESS";
    err.status = 409;
    throw err;
  }
  const original = pat
    .prepare("SELECT relative_path FROM document_artifacts WHERE document_id = ? AND kind = 'original'")
    .get(documentId);
  if (!original) {
    const err = new Error("no original artifact — nothing to re-convert");
    err.code = "NO_ORIGINAL";
    err.status = 409;
    throw err;
  }

  // Stale open reviews are consequences of the OLD extraction. Superseding them
  // clears the queue without deleting history: the rows stay, resolved.
  const superseded = pat
    .prepare("SELECT review_id FROM document_reviews WHERE document_id = ? AND status = 'open'")
    .all(documentId)
    .map((r) => r.review_id);
  for (const reviewId of superseded) {
    pat
      .prepare("UPDATE document_reviews SET status = 'resolved', resolved_by = ?, resolution = ?, resolved_at = ? WHERE review_id = ?")
      .run(actor, "superseded by re-conversion", now(), reviewId);
  }

  // Fresh retry budget, and the record of why this run exists.
  setStatus(documentId, "queued", { error: null, attempts: 0 });
  audit.append(documentId, "reconversion_requested", { actor, detail: { reason, reviews_superseded: superseded.length } });

  enqueue(documentId);
  return {
    document_id: documentId,
    status: "queued",
    reviews_superseded: superseded.length,
    evidence_unchanged: doc.sha256,
    previous_status: doc.status,
  };
}

module.exports = {
  accept,
  ingestFromIntake,
  processDocument,
  reconvert,
  enqueue,
  drain,
  resumeQueued,
  getDocument,
  listDocuments,
  getArtifacts,
  latestExtraction,
  latestValidation,
  reviews,
  actions,
  resolveReview,
  runValidation,
  approveDocument,
  proposeAction,
  decideAction,
  openReview,
  startWatcher,
  stopWatcher,
  shutdown,
  resume,
  ACTION_TYPES,
};
