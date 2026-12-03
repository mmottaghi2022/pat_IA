// ============================================================================
// HTTP surface for the document harness — mounted at /api/ingest.
//
// Deliberately NOT /api/documents: that path already serves the ERP operation
// chain (core.documents) and is used by the dashboard. An ingestion gateway
// gets its own door so no existing method is shadowed or overloaded.
//
// Follows the existing conventions: express Router, plain JSON responses,
// `{ error, code }` on failure, no auth framework invention.
//
// Authentication: PAT_API_TOKEN (Bearer) when set; otherwise requests are
// accepted from loopback only. That keeps local dev working unchanged while a
// proxied/exposed deployment must present a token.
//
// What is deliberately absent: no route returns a filesystem path, and no route
// posts to the ledger.
// ============================================================================

const crypto = require("crypto");
const express = require("express");

const { getConfig } = require("./config");
const intake = require("./intake");
const pipeline = require("./pipeline");
const tools = require("./tools");
const docling = require("./docling");
const audit = require("./audit");
const store = require("./store");
const registry = require("./registry");
const xdocs = require("./xdocs");
const retention = require("./retention");
const workcost = require("./workcost");
const { db: documents_db } = require("./config");
const production = require("./production");
const mail = require("../mail");
const mailIntake = require("../mail/intake");
const assemble = require("./assemble");
const warehouses = require("./warehouses");
const hs = require("./house_secretary");
const { FAMILIES } = require("./xdocs");

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function safeEqual(a, b) {
  const ab = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function requireAuth(req, res, next) {
  const cfg = getConfig();
  if (cfg.apiToken) {
    const header = req.get("authorization") || "";
    const given = header.replace(/^Bearer\s+/i, "");
    if (!safeEqual(given, cfg.apiToken)) {
      return res.status(401).json({ error: "Invalid or missing bearer token", code: "UNAUTHORIZED" });
    }
    return next();
  }
  // Debug_1 M8: `PAT_ALLOW_REMOTE=1` used to unlock BOTH the remote converter and
  // this API for non-loopback clients — two very different decisions from one switch.
  // A remote converter no longer implies an open API.
  const ip = (req.socket.remoteAddress || "").replace(/^::ffff:/, "");
  if (LOOPBACK.has(ip)) return next();
  return res.status(401).json({
    error: "Document endpoints require PAT_API_TOKEN for non-local clients",
    code: "UNAUTHORIZED",
  });
}

function filenameFromRequest(req) {
  const header = req.get("x-filename");
  if (header) return decodeURIComponent(header);
  const disp = req.get("content-disposition");
  const m = disp && /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disp);
  return m ? decodeURIComponent(m[1]) : null;
}

function send(res, result, status = 200) {
  return res.status(status).json(result);
}

function handleError(res, err) {
  if (err instanceof intake.IntakeError) {
    return res.status(err.status || 400).json({ error: err.message, code: err.code });
  }
  // Module-level validation errors (unknown place, incomplete outgoing, …) carry
  // their own 4xx status; collapsing them into a 500 hides a caller mistake.
  if (err && err.status && err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({ error: err.message, code: err.code || "BAD_REQUEST", ...(err.fields ? { fields: err.fields } : {}) });
  }
  console.error("[documents] route error:", err.message);
  return res.status(500).json({ error: err.message, code: "INTERNAL" });
}

function createRouter() {
  const cfg = getConfig();
  const router = express.Router();

  const rawMultipart = express.raw({ type: "multipart/form-data", limit: cfg.maxBytes + 512 * 1024 });
  const rawBinary = express.raw({
    type: ["application/pdf", "image/*", "application/octet-stream", "text/*", "application/vnd.openxmlformats-officedocument.*"],
    limit: cfg.maxBytes + 1024,
  });

  // Every document route is authenticated (no token -> loopback only).
  router.use(requireAuth);

  // --- health (before /:id so "health" is not read as an id) ---------------
  router.get("/health", async (_req, res) => {
    const out = { ok: true, storage_root: "configured", watch_intake: cfg.watchIntake, max_bytes: cfg.maxBytes, max_pages: cfg.maxPages };
    try {
      store.ensureRoots();
      out.storage = "ok";
    } catch (err) {
      out.ok = false;
      out.storage = err.message;
    }
    try {
      const p = await docling.probe();
      out.docling = {
        reachable: true,
        version: p.version,
        endpoint: p.createPath,
        async: p.isAsync,
        media_type: p.mediaType,
        auth: p.authHeader ? p.authHeader.kind : "none",
        options_declared: p.optionKeys,
      };
    } catch (err) {
      out.ok = false;
      out.docling = { reachable: false, code: err.code || "ERROR", error: err.message };
    }
    return send(res, out, out.ok ? 200 : 503);
  });

  router.get("/audit/verify", (_req, res) => send(res, audit.verifyChain()));

  // --- accounting registry coverage ---------------------------------------
  router.get("/registry", (req, res) => {
    try {
      return send(res, {
        documents: registry.list({
          layer: req.query.layer ? Number(req.query.layer) : null,
          coverage: req.query.coverage || null,
        }),
      });
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.get("/registry/coverage", (req, res) => {
    try {
      const layer = req.query.layer ? Number(req.query.layer) : null;
      return send(res, layer ? registry.dependencies(layer) : registry.coverage());
    } catch (err) {
      return handleError(res, err);
    }
  });

  // --- M7: work centers, cost of conversion, benchmarks -------------------
  router.get("/workstations", (req, res) => {
    try {
      const asOf = req.query.as_of || undefined;
      const centers = workcost.workCenters({ activeOnly: req.query.all !== "1" }).map((w) => {
        let rates = null;
        try {
          const r = workcost.ratesFor(w.code, asOf);
          rates = { valid_from: r.valid_from, labor: r.labor_rate_per_hour, machine: r.machine_rate_per_hour, overhead: r.overhead_rate_per_hour, source: r.rate_source };
        } catch (_) {
          rates = null; // no rate in force is a state, not an error
        }
        return { ...w, rates };
      });
      return send(res, { count: centers.length, work_centers: centers });
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.get("/cost/:itemId", (req, res) => {
    try {
      const rollup = workcost.rollUp({
        itemId: req.params.itemId,
        lotSize: req.query.lot_size ? Number(req.query.lot_size) : null,
        materialCost: req.query.material_cost ? String(req.query.material_cost) : "0.00",
        asOf: req.query.as_of || undefined,
      });
      return send(res, rollup);
    } catch (err) {
      if (err.code === "NO_ROUTING" || err.code === "NO_RATE") return res.status(409).json({ error: err.message, code: err.code });
      return handleError(res, err);
    }
  });

  router.get("/production/:workOrderId", (req, res) => {
    try {
      return send(res, {
        work_order: documents_db().prepare("SELECT * FROM work_orders WHERE work_order_id = ?").get(req.params.workOrderId) || null,
        bookings: workcost.bookingsFor(req.params.workOrderId),
        actual_cost: workcost.actualCost(req.params.workOrderId),
        benchmark: workcost.benchmark(req.params.workOrderId),
      });
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.post("/production", (req, res) => {
    try {
      const result = production.ingestProductionReport({
        text: req.body?.text || null,
        documentId: req.body?.document_id || null,
        itemId: req.body?.item_id || null,
        lotSize: req.body?.lot_size ? Number(req.body.lot_size) : null,
        createdBy: req.body?.created_by || "api",
      });
      return send(res, { ...result, actual_cost: workcost.actualCost(result.work_order.work_order_id) }, 201);
    } catch (err) {
      if (["REPORT_INCOMPLETE", "REPORT_UNPARSEABLE", "UNKNOWN_STATION", "ITEM_UNRESOLVED"].includes(err.code)) {
        return res.status(400).json({ error: err.message, code: err.code, fields: err.fields });
      }
      return handleError(res, err);
    }
  });

  // --- mail: the catch-all inbox and the report gate ----------------------
  router.get("/mail", (req, res) => {
    try {
      return send(res, {
        messages: mail.listMessages({ limit: Number(req.query.limit) || 50, unseenOnly: req.query.unseen === "1" }),
      });
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.get("/mail/summary", (req, res) => {
    try {
      return send(res, mailIntake.summarise({ date: req.query.date || null }));
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.get("/mail/log", (req, res) => {
    return send(res, { decisions: mailIntake.intakeLog({ limit: Number(req.query.limit) || 50 }) });
  });

  // Process what has arrived. Idempotent: an already-processed message is skipped.
  router.post("/mail/process", async (req, res) => {
    try {
      return send(res, { results: await mailIntake.processInbox({ limit: Number(req.body?.limit) || 50 }) });
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.get("/mail/reports", (req, res) => {
    const status = req.query.status || null;
    const rows = documents_db()
      .prepare(
        `SELECT report_id, message_id, work_center_code, report_date, work_order_ref, item_ref, units_produced,
                units_scrapped, machine_minutes, labor_minutes, operator, sender_name, status, validator, validated_at
           FROM mail_reports
          ${status ? "WHERE status = ?" : ""}
          ORDER BY report_date DESC, created_at DESC LIMIT ?`
      )
      .all(...(status ? [status, Number(req.query.limit) || 50] : [Number(req.query.limit) || 50]));
    return send(res, { reports: rows.map((r) => ({ ...r, validators: mailIntake.validatorsFor(r.work_center_code) })) });
  });

  router.get("/mail/reports/:reportId", (req, res) => {
    const row = documents_db().prepare("SELECT * FROM mail_reports WHERE report_id = ?").get(req.params.reportId);
    if (!row) return res.status(404).json({ error: "report not found", code: "NOT_FOUND" });
    return send(res, {
      ...row,
      validators: mailIntake.validatorsFor(row.work_center_code),
      reporters: mailIntake.reportersFor(row.work_center_code),
    });
  });

  // The human gate: only a provisioned validator accepts a report, and only
  // acceptance creates a booking and therefore a cost.
  router.post("/mail/reports/:reportId/validate", (req, res) => {
    try {
      return send(res, mailIntake.validateReport(req.params.reportId, {
        validator: req.body?.validator,
        decision: req.body?.decision || "validated",
        note: req.body?.note || null,
      }));
    } catch (err) {
      if (err.code === "VALIDATOR_REQUIRED") return res.status(400).json({ error: err.message, code: err.code });
      if (err.code === "NOT_A_VALIDATOR") return res.status(403).json({ error: err.message, code: err.code });
      return handleError(res, err);
    }
  });

  // Keep the wildcard LAST in the mail section: declared earlier it swallows
  // /mail/reports, /mail/summary and anything else added after it.
  router.get("/mail/:messageId", (req, res) => {
    const message = mail.getMessage(req.params.messageId);
    if (!message) return res.status(404).json({ error: "message not found", code: "NOT_FOUND" });
    mail.markSeen(message.message_id);
    return send(res, { ...message, attachments: mail.attachmentsFor(message.message_id) });
  });

  router.get("/authority/:workCenterCode", (req, res) => {
    return send(res, {
      work_center: req.params.workCenterCode,
      reporters: mailIntake.reportersFor(req.params.workCenterCode),
      validators: mailIntake.validatorsFor(req.params.workCenterCode),
    });
  });

  router.post("/authority", (req, res) => {
    try {
      if (!req.body?.work_center_code || !req.body?.person_name || !req.body?.kind) {
        return res.status(400).json({ error: "work_center_code, person_name and kind are required", code: "BAD_REQUEST" });
      }
      return send(res, mailIntake.grantAuthority({
        workCenterCode: req.body.work_center_code,
        personName: req.body.person_name,
        kind: req.body.kind,
      }), 201);
    } catch (err) {
      return handleError(res, err);
    }
  });

  // --- assembly preview: what this document would post, field by field -----
  // The reviewer's question is not "what is the total" but "where did the total
  // come from". This returns the payload, the provenance of every field, and the
  // blockers — without recording a proposal.
  router.get("/:documentId/xdoc-preview", (req, res) => {
    try {
      // A batch recipe (goods receipt → one movement per line) returns every
      // movement; a single-document recipe returns a batch of one, so the caller
      // has one shape to handle either way.
      const batch = assemble.assembleBatch(req.params.documentId, {
        xdocType: req.query.xdoc_type || null,
        docNumber: req.query.doc_number || null,
      });
      if (batch.per_line) {
        return send(res, {
          per_line: true,
          count: batch.count,
          ok: batch.items.every((it) => it.ok),
          postable: batch.items.every((it) => it.postable),
          items: batch.items,
        });
      }
      return send(res, batch.items[0]);
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.get("/assembly/types", (req, res) => send(res, { assembled: assemble.RECIPE_TYPES() }));

  // --- warehouse master: the identifier a movement points at ---------------
  router.get("/warehouses", (req, res) => send(res, { warehouses: warehouses.list({ activeOnly: req.query.all !== "1" }) }));

  router.post("/warehouses", (req, res) => {
    try {
      if (!req.body?.code) return res.status(400).json({ error: "code is required", code: "BAD_REQUEST" });
      return send(res, warehouses.add({ code: req.body.code, name: req.body.name, site: req.body.site, workCenterCode: req.body.work_center_code }), 201);
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.delete("/warehouses/:code", (req, res) => {
    try {
      return send(res, warehouses.deactivate(req.params.code));
    } catch (err) {
      return handleError(res, err);
    }
  });

  // --- re-conversion (operator action) -----------------------------------
  // Not exposed as an MCP tool on purpose: re-running the extractor over stored
  // evidence is an operator decision, not something a persona should trigger
  // mid-conversation. Pat can see the result; a human decides to redo the work.
  router.post("/:id/reconvert", (req, res) => {
    try {
      const result = pipeline.reconvert(req.params.id, {
        actor: req.body?.actor || "api",
        reason: req.body?.reason || null,
      });
      return send(res, { ...result, queued: true }, 202);
    } catch (err) {
      if (err.code === "NOT_FOUND") return res.status(404).json({ error: err.message, code: err.code });
      if (err.code === "IN_PROGRESS" || err.code === "NO_ORIGINAL") return res.status(409).json({ error: err.message, code: err.code });
      return handleError(res, err);
    }
  });

  // --- house secretary: the front office ---------------------------------
  router.get("/hs/registry", (req, res) => {
    try {
      return send(res, {
        places: hs.places(),
        entries: hs.list({
          corridor: req.query.corridor || null,
          state: req.query.state || null,
          assignee: req.query.assignee || null,
          limit: req.query.limit,
        }),
      });
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.get("/hs/trace/verify", (_req, res) => send(res, hs.verifyChain()));

  router.get("/hs/:hsId", (req, res) => {
    const row = hs.get(req.params.hsId);
    if (!row) return res.status(404).json({ error: "register entry not found", code: "NOT_FOUND" });
    return send(res, { ...row, trace: hs.trace(row.hs_id) });
  });

  router.post("/hs/in", rawMultipart, rawBinary, async (req, res) => {
    try {
      let buffer, filename, mime, fields = {};
      if (req.is("multipart/form-data")) {
        const parsed = intake.parseMultipart(req.body, req.get("content-type"));
        buffer = parsed.buffer; filename = parsed.filename; mime = parsed.mime; fields = parsed.fields;
      } else {
        buffer = req.body;
        filename = req.get("x-filename");
        mime = (req.get("content-type") || "").split(";")[0];
        if (!filename) throw new intake.IntakeError("FILENAME_REQUIRED", 'Send "X-Filename" or multipart/form-data');
      }
      const result = await hs.receive({
        buffer, filename, mime,
        from: req.get("x-from") || fields.from || undefined,
        to: req.get("x-to") || fields.to || "PAT",
        partyName: req.get("x-from") || fields.from || null,
        subject: req.get("x-subject") || fields.subject || undefined,
        place: req.get("x-place") || fields.place || undefined,
        uploadedBy: req.get("x-uploaded-by") || fields.uploaded_by || "api",
      });
      return send(res, result, 201);
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.post("/hs/out", (req, res) => {
    try {
      const result = hs.registerOutgoing({
        department: req.body?.department,
        person: req.body?.person,
        subject: req.body?.subject,
        place: req.body?.place,
        documentId: req.body?.document_id || null,
        to: req.body?.to || "EXTERNAL",
        checksumValue: req.body?.checksum || null,
      });
      return send(res, result, 201);
    } catch (err) {
      if (err.code === "OUTGOING_INCOMPLETE") return res.status(400).json({ error: err.message, code: err.code, fields: err.fields });
      return handleError(res, err);
    }
  });

  router.post("/hs/:hsId/forward", (req, res) => {
    try {
      return send(res, hs.forward(req.params.hsId, {
        to: req.body?.to,
        reason: req.body?.reason,
        actor: req.body?.actor || "api",
        ruleId: req.body?.rule_id || null,
        ruleVersion: req.body?.rule_version || null,
      }));
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.post("/hs/:hsId/hold", (req, res) => {
    try {
      return send(res, hs.hold(req.params.hsId, { reason: req.body?.reason, actor: req.body?.actor || "api" }));
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.post("/hs/:hsId/link", (req, res) => {
    try {
      return send(res, hs.linkXdoc(req.params.hsId, {
        xdocType: req.body?.xdoc_type,
        xdocNumber: req.body?.xdoc_number || null,
        actor: req.body?.actor || "api",
      }));
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.post("/hs/:hsId/deliver", (req, res) => {
    try {
      return send(res, hs.deliver(req.params.hsId, {
        recipient: req.body?.recipient,
        xdocPayload: req.body?.xdoc_payload || null,
        actor: req.body?.actor || "api",
      }), 201);
    } catch (err) {
      const status = err.code === "NO_DOCUMENT" ? 409 : err.code === "CHECKSUM_MISMATCH" ? 409 : 500;
      return res.status(status).json({ error: err.message, code: err.code || "ERROR" });
    }
  });

  router.post("/hs/:hsId/close", (req, res) => {
    try {
      return send(res, hs.closeOnWorkflow(req.params.hsId, {
        instanceId: req.body?.workflow_instance_id,
        actor: req.body?.actor || "api",
      }));
    } catch (err) {
      return handleError(res, err);
    }
  });

  // --- Xdoc catalog (what Pat may create) + retention posture ------------
  router.get("/xdocs", (req, res) => {
    try {
      const rows = xdocs.list({ family: req.query.family || null }).map((t) => ({
        type_code: t.type_code,
        family: t.family,
        name: t.short_name,
        purpose: t.purpose,
        proves_transaction: !!t.proves_transaction,
        requires_ledger: !!t.requires_ledger,
        approval_gate: t.approval_gate,
        numbering: t.numbering,
        next_move: t.next_move_type ? `${t.next_move_type} (${t.next_move_trigger})` : null,
        workflow: t.workflow_skill_id,
        standard_ref: t.standard_ref,
        fields_required: (xdocs.get(t.type_code).fields || []).filter((f) => f.required).length,
        legs: (xdocs.get(t.type_code).legs || []).length,
      }));
      return send(res, { families: FAMILIES, count: rows.length, xdocs: rows });
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.get("/xdocs/:typeCode", (req, res) => {
    const type = xdocs.get(req.params.typeCode);
    if (!type) return res.status(404).json({ error: "unknown xdoc type", code: "NOT_FOUND" });
    return send(res, { ...type, workflow_binding: xdocs.workflow(type.type_code) });
  });

  router.get("/retention", (req, res) => {
    try {
      return send(res, { ...retention.status({ asOf: req.query.as_of || undefined }), policies: retention.policies() });
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.get("/registry/:registryId", (req, res) => {
    const row = registry.get(req.params.registryId);
    if (!row) return res.status(404).json({ error: "registry document not found", code: "NOT_FOUND" });
    return send(res, { ...row, satisfied_by: row.xdoc_types.map((t) => xdocs.get(t)).filter(Boolean) });
  });

  // --- upload --------------------------------------------------------------
  router.post("/", rawMultipart, rawBinary, async (req, res) => {
    try {
      let buffer;
      let filename;
      let mime;
      let uploadedBy = req.get("x-uploaded-by") || "api";

      if (req.is("multipart/form-data")) {
        const parsed = intake.parseMultipart(req.body, req.get("content-type"));
        buffer = parsed.buffer;
        filename = parsed.filename;
        mime = parsed.mime;
        uploadedBy = parsed.fields.uploaded_by || uploadedBy;
      } else {
        buffer = req.body;
        filename = filenameFromRequest(req);
        mime = (req.get("content-type") || "").split(";")[0];
        if (!filename) {
          throw new intake.IntakeError("FILENAME_REQUIRED", 'Send "X-Filename" (or Content-Disposition) with a raw upload, or use multipart/form-data');
        }
      }
      if (!Buffer.isBuffer(buffer) || !buffer.length) {
        throw new intake.IntakeError("EMPTY_FILE", "No file bytes received");
      }

      const result = await pipeline.accept(buffer, { filename, mime }, { uploadedBy, channel: "api" });
      return send(
        res,
        {
          document_id: result.document.document_id,
          status: result.document.status,
          duplicate: result.duplicate,
          document_type: result.document.doc_type,
          filename: result.document.original_filename,
          sha256: result.document.sha256,
          page_count: result.document.page_count,
        },
        result.duplicate ? 200 : 201
      );
    } catch (err) {
      return handleError(res, err);
    }
  });

  // --- read ----------------------------------------------------------------
  router.get("/", (req, res) => {
    try {
      return send(res, {
        documents: pipeline.listDocuments({ status: req.query.status, docType: req.query.document_type, limit: Number(req.query.limit) || 50 }),
      });
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.get("/:id", (req, res) => {
    const doc = pipeline.getDocument(req.params.id);
    if (!doc) return res.status(404).json({ error: "document not found", code: "NOT_FOUND" });
    return send(res, doc);
  });

  router.get("/:id/status", (req, res) => {
    const s = tools.statusOf(req.params.id);
    if (!s) return res.status(404).json({ error: "document not found", code: "NOT_FOUND" });
    return send(res, s);
  });

  router.get("/:id/artifacts", (req, res) => {
    if (!pipeline.getDocument(req.params.id)) return res.status(404).json({ error: "document not found", code: "NOT_FOUND" });
    return send(res, { document_id: req.params.id, artifacts: pipeline.getArtifacts(req.params.id) });
  });

  // Serve Markdown / Docling JSON / extraction inline (no paths, ever).
  router.get("/:id/artifacts/:kind", async (req, res) => {
    try {
      const result = await tools.run("get_document_artifact", {
        document_id: req.params.id,
        kind: req.params.kind,
        max_chars: Number(req.query.max_chars) || 4 * 1024 * 1024,
      });
      if (!result.success) return res.status(result.code === "NOT_FOUND" ? 404 : 400).json(result);
      if (req.params.kind === "docling_json" || req.params.kind === "extraction") {
        res.type("application/json");
        return res.send(result.content);
      }
      res.type("text/markdown");
      return res.send(result.content);
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.get("/:id/extraction", (req, res) => {
    const ex = pipeline.latestExtraction(req.params.id);
    if (!ex) return res.status(404).json({ error: "no extraction yet", code: "NO_EXTRACTION" });
    return send(res, {
      document_id: req.params.id,
      extractor: ex.extractor,
      extractor_version: ex.extractor_version,
      document_type: ex.payload.document_type,
      review_status: pipeline.getDocument(req.params.id).status,
      fields: ex.payload.fields,
      line_items: ex.payload.line_items,
    });
  });

  router.get("/:id/validation", (req, res) => {
    const v = pipeline.latestValidation(req.params.id);
    if (!v) return res.status(404).json({ error: "not validated yet", code: "NO_VALIDATION" });
    return send(res, v);
  });

  router.post("/:id/validate", async (req, res) => {
    try {
      const result = await pipeline.runValidation(req.params.id, { actor: req.body?.validated_by || "api" });
      return send(res, result);
    } catch (err) {
      return handleError(res, err);
    }
  });

  // --- review --------------------------------------------------------------
  router.get("/:id/reviews", (req, res) => {
    if (!pipeline.getDocument(req.params.id)) return res.status(404).json({ error: "document not found", code: "NOT_FOUND" });
    return send(res, { document_id: req.params.id, reviews: pipeline.reviews(req.params.id, { openOnly: req.query.open === "1" }) });
  });

  router.post("/:id/reviews/:reviewId/resolve", (req, res) => {
    try {
      const { actor, resolution, status } = req.body || {};
      if (!actor) throw new intake.IntakeError("ACTOR_REQUIRED", "resolution requires an actor", 400);
      const row = pipeline.resolveReview(req.params.id, req.params.reviewId, {
        actor,
        resolution: resolution || "",
        status: status === "dismissed" ? "dismissed" : "resolved",
      });
      return send(res, row);
    } catch (err) {
      return handleError(res, err);
    }
  });

  // --- approval (review decision only — no ERP write) ----------------------
  router.post("/:id/approve", (req, res) => {
    try {
      const { approved_by, note } = req.body || {};
      const result = pipeline.approveDocument(req.params.id, { actor: approved_by, note });
      return send(res, {
        ...result,
        note: "Document review approved. No ledger entry was posted — downstream writes still require the existing ERP authorisation path.",
      });
    } catch (err) {
      return handleError(res, err);
    }
  });

  // --- downstream proposals ------------------------------------------------
  router.get("/:id/actions", (req, res) => {
    if (!pipeline.getDocument(req.params.id)) return res.status(404).json({ error: "document not found", code: "NOT_FOUND" });
    return send(res, { document_id: req.params.id, actions: pipeline.actions(req.params.id) });
  });

  router.post("/:id/actions", (req, res) => {
    try {
      const { action_type, payload, proposed_by, rationale } = req.body || {};
      const action = pipeline.proposeAction(req.params.id, {
        actionType: action_type,
        payload: payload || {},
        proposedBy: proposed_by || "api",
        rationale: rationale || "",
      });
      return send(res, action, 201);
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.post("/:id/actions/:actionId/decide", (req, res) => {
    try {
      const { decision, note } = req.body || {};
      // Debug_1 H2: the decider is the session, never a name in the body.
      const actor = req.actor ? req.actor.name : null;
      return send(res, pipeline.decideAction(req.params.id, req.params.actionId, { decision, actor, note }));
    } catch (err) {
      return handleError(res, err);
    }
  });

  // --- audit ---------------------------------------------------------------
  router.get("/:id/audit", (req, res) => {
    if (!pipeline.getDocument(req.params.id)) return res.status(404).json({ error: "document not found", code: "NOT_FOUND" });
    return send(res, { document_id: req.params.id, events: audit.forDocument(req.params.id) });
  });

  // Body-parser failures (too large, malformed) land here.
  router.use((err, _req, res, _next) => {
    if (err && /too large|entity\.too\.large/i.test(err.message || "")) {
      return res.status(413).json({ error: `Payload exceeds DOC_MAX_BYTES (${cfg.maxBytes})`, code: "FILE_TOO_LARGE" });
    }
    return handleError(res, err || new Error("unexpected error"));
  });

  return router;
}

module.exports = { createRouter, requireAuth };
