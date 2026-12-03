// ============================================================================
// Docling Serve client — local, self-hosted, schema-discovered.
//
// Two rules this file exists to enforce:
//
// 1. NEVER guess the wire format. On first use we GET /openapi.json from the
//    running container, resolve the request schema ($ref included), and build
//    the call from the fields it actually declares. Option names the deployed
//    version does not know are dropped and reported, never sent blindly.
// 2. NEVER talk to the public internet. The base URL must resolve to loopback
//    or a private address unless PAT_ALLOW_REMOTE=1 is set explicitly, and only
//    file bytes are ever sent (no URLs, no callbacks, no cloud inference).
// ============================================================================

const { getConfig } = require("./config");

class DoclingError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

// Loopback and RFC1918 only. The previous pattern also accepted any single-label
// hostname (`[a-z0-9-]+`), which is NOT local: it resolves through the machine's
// search domains and could point anywhere (Debug_1 M9).
const PRIVATE_HOSTS = /^(localhost|127(\.\d{1,3}){3}|\[::1\]|::1|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2})$/i;

/**
 * A local converter must not be able to redirect the upload somewhere else: `fetch`
 * follows redirects by default, so a hostile or misconfigured service could 302 the
 * document to any host after assertLocal() had approved the URL (Debug_1 M9).
 * Both request paths go through this so the guard cannot be forgotten at one of them.
 */
function localFetch(url, init = {}) {
  return fetch(url, { ...init, redirect: "manual" }).then((res) => {
    if (res.status >= 300 && res.status < 400) {
      throw new DoclingError(
        "CONVERTER_REDIRECT_REFUSED",
        `local converter answered with a redirect (${res.status} → ${res.headers.get("location") || "?"}); refusing to follow it`
      );
    }
    return res;
  });
}

function assertLocal(url) {
  let u;
  try {
    u = new URL(url);
  } catch (_) {
    throw new DoclingError("BAD_URL", `DOCLING_URL is not a URL: ${url}`);
  }
  if (!/^https?:$/.test(u.protocol)) throw new DoclingError("BAD_URL", "DOCLING_URL must be http(s)");
  if (!PRIVATE_HOSTS.test(u.hostname) && getConfig().allowRemote !== true) {
    throw new DoclingError(
      "REMOTE_CONVERTER_BLOCKED",
      `Refusing to send documents to non-private host "${u.hostname}". Set PAT_ALLOW_REMOTE=1 only if you accept that data leaves this machine.`
    );
  }
  return u;
}

// --- schema helpers ---------------------------------------------------------
function deref(schema, root, depth = 0) {
  if (!schema || depth > 12) return schema || {};
  if (schema.$ref && schema.$ref.startsWith("#/")) {
    const pathParts = schema.$ref.replace(/^#\//, "").split("/");
    let node = root;
    for (const part of pathParts) node = node == null ? node : node[part];
    return deref(node, root, depth + 1);
  }
  return schema;
}

function propertyNames(schema, root) {
  const resolved = deref(schema, root);
  if (resolved && resolved.properties) return Object.keys(resolved.properties);
  if (resolved && Array.isArray(resolved.allOf)) {
    return Array.from(new Set(resolved.allOf.flatMap((s) => propertyNames(s, root))));
  }
  return [];
}

function leafSchema(schema, root, depth = 0) {
  const resolved = deref(schema, root);
  if (!resolved || depth > 12) return resolved || {};
  if (resolved.items) return { type: "array", items: leafSchema(resolved.items, root, depth + 1) };
  return resolved;
}

/** Pick the request-body schema for an operation (application/json preferred). */
function bodySchema(operation, root) {
  const content = operation?.requestBody?.content || {};
  const json = content["application/json"];
  if (json?.schema) return { mediaType: "application/json", schema: json.schema };
  const form = content["multipart/form-data"];
  if (form?.schema) return { mediaType: "multipart/form-data", schema: form.schema };
  return null;
}

const pickPath = (paths, candidates) => candidates.find((c) => paths[c]);

/**
 * Read the running service's OpenAPI document and derive everything we need.
 * Cached for the process lifetime; pass {force:true} to re-read.
 */
let cachedProbe = null;

async function probe({ force = false } = {}) {
  if (cachedProbe && !force) return cachedProbe;

  const cfg = getConfig();
  const base = assertLocal(cfg.doclingUrl).toString().replace(/\/+$/, "");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  let doc;
  try {
    const res = await localFetch(`${base}/openapi.json`, { signal: controller.signal, headers: authHeaders({}) });
    if (!res.ok) throw new DoclingError("PROBE_FAILED", `Docling /openapi.json returned HTTP ${res.status}`);
    doc = await res.json();
  } catch (err) {
    if (err instanceof DoclingError) throw err;
    throw new DoclingError("DOCLING_UNREACHABLE", `Cannot reach Docling Serve at ${base}: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }

  const paths = doc.paths || {};

  // Prefer a JSON-body endpoint: arrays (to_formats) survive JSON unchanged,
  // whereas form encoding has ambiguous explode semantics.
  const createPath = pickPath(paths, [
    "/v1/convert/source/async",
    "/v1/convert/source",
    "/v1/convert/file/async",
    "/v1/convert/file",
  ]);
  if (!createPath) {
    throw new DoclingError("NO_CONVERT_ENDPOINT", "Docling Serve exposes no /v1/convert/* endpoint", Object.keys(paths));
  }

  const createOp = paths[createPath]?.post || paths[createPath]?.put;
  if (!createOp) throw new DoclingError("NO_CONVERT_OPERATION", `No POST operation on ${createPath}`);

  const body = bodySchema(createOp, doc);
  if (!body) throw new DoclingError("NO_REQUEST_SCHEMA", `No JSON/form request body declared for ${createPath}`);

  const formFieldNames = propertyNames(body.schema, doc);
  const mediaType = body.mediaType;

  // Option container: Docling nests conversion options under `options`.
  const resolvedBody = deref(body.schema, doc);
  const optionsSchema = resolvedBody?.properties?.options || body.schema;
  const optionKeys = new Set(propertyNames(optionsSchema, doc));

  // File-carrying field for form uploads.
  const fileField = ["files", "file", "document", "source"].find((n) => formFieldNames.includes(n)) || (mediaType === "multipart/form-data" ? "files" : null);

  // JSON source bodies (docling-serve ~1.x): { options, sources: [{kind, base64_string, filename}] }.
  // The field name and the required keys come from the schema, never from memory.
  const sourcesField = ["sources", "source", "files"].find((n) => formFieldNames.includes(n)) || null;
  let sourceKind = "file";
  let sourceRequired = [];
  if (sourcesField) {
    const resolved = deref(body.schema, doc);
    const arr = deref(resolved?.properties?.[sourcesField], doc) || {};
    const items = deref(arr.items, doc) || {};
    const variants = items.oneOf || items.anyOf || (items.properties ? [items] : []);
    const fileVariant = variants
      .map((v) => deref(v, doc))
      .find((v) => v?.properties?.kind?.enum?.includes("file") || v?.properties?.base64_string);
    if (fileVariant) {
      sourceRequired = fileVariant.required || Object.keys(fileVariant.properties || {});
      sourceKind = (fileVariant.properties?.kind?.enum || ["file"])[0];
    }
  }

  // Async task endpoints.
  const pollPath = pickPath(paths, ["/v1/status/poll/{task_id}", "/v1/status/poll/{taskId}"]);
  const resultPath = pickPath(paths, ["/v1/result/{task_id}", "/v1/result/{taskId}"]);
  const isAsync = /async/.test(createPath) || (/task_id/.test(JSON.stringify(createOp.responses || {})) && pollPath);

  // Auth: honour whatever the deployed service declares (never invent a scheme).
  const schemes = doc.components?.securitySchemes || {};
  let authHeader = null;
  for (const [, scheme] of Object.entries(schemes)) {
    if (scheme.type === "apiKey" && scheme.in === "header") authHeader = { name: scheme.name, kind: "apiKey" };
    else if (scheme.type === "http" && /^bearer$/i.test(scheme.scheme || "")) authHeader = { name: "Authorization", kind: "bearer" };
  }

  cachedProbe = {
    base,
    version: doc.info?.version || null,
    title: doc.info?.title || "docling-serve",
    createPath,
    mediaType,
    fileField,
    optionKeys: Array.from(optionKeys),
    formFieldNames,
    sourcesField,
    sourceKind,
    sourceRequired,
    isAsync,
    pollPath,
    resultPath,
    authHeader,
    probedAt: new Date().toISOString(),
  };
  return cachedProbe;
}

function authHeaders(extra) {
  const cfg = getConfig();
  const headers = { ...extra };
  if (cfg.doclingApiKey && cachedProbe?.authHeader) {
    headers[cachedProbe.authHeader.name] =
      cachedProbe.authHeader.kind === "bearer" ? `Bearer ${cfg.doclingApiKey}` : cfg.doclingApiKey;
  }
  return headers;
}

/**
 * Build the conversion request options from what the deployed schema declares.
 * Anything not declared is dropped and reported — a version mismatch must be
 * visible, not silently ignored.
 */
function buildOptions(info) {
  const cfg = getConfig();
  const wanted = {
    to_formats: ["md", "json"],
    do_ocr: cfg.doclingOcr === "on" ? true : cfg.doclingOcr === "off" ? false : undefined,
    table_mode: cfg.doclingTableMode,
    image_export_mode: cfg.doclingImageExport,
    abort_on_error: false,
  };

  const accepted = {};
  const dropped = [];
  for (const [key, value] of Object.entries(wanted)) {
    if (value === undefined) continue;
    if (info.optionKeys.includes(key)) accepted[key] = value;
    else dropped.push(key);
  }
  if (!info.optionKeys.includes("to_formats")) {
    throw new DoclingError(
      "SCHEMA_MISMATCH",
      `Docling ${info.version || "(unknown version)"} does not declare "to_formats"; refusing to guess the output format field`,
      { declared: info.optionKeys }
    );
  }
  if (!Array.isArray(accepted.to_formats) || !accepted.to_formats.includes("md")) {
    throw new DoclingError("SCHEMA_MISMATCH", 'to_formats must be an array containing "md"');
  }
  return { options: accepted, dropped, warnings: dropped.map((k) => `Docling version does not support option "${k}" — dropped`) };
}

// --- conversion -------------------------------------------------------------
async function requestJson(url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await localFetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch (_) {
      body = { raw: text.slice(0, 2000) };
    }
    if (!res.ok) {
      throw new DoclingError("CONVERT_FAILED", `Docling returned HTTP ${res.status}`, body);
    }
    return body;
  } catch (err) {
    if (err instanceof DoclingError) throw err;
    if (err.name === "AbortError") throw new DoclingError("CONVERT_TIMEOUT", `Docling did not answer within ${timeoutMs}ms`);
    throw new DoclingError("DOCLING_ERROR", err.message);
  } finally {
    clearTimeout(timer);
  }
}

/** Normalize either an async result or a sync response into {markdown, json, pageCount}. */
function normalizeConversion(payload) {
  const doc = payload?.document || payload?.result?.document || payload?.data?.document || payload;
  const markdown =
    doc?.md_content ?? doc?.markdown ?? doc?.md ?? payload?.md_content ?? payload?.markdown ?? null;
  const json =
    doc?.json_content ?? doc?.json ?? doc?.docling_json ?? payload?.json_content ?? payload?.json ?? null;
  // docling-serve returns `pages` as an OBJECT keyed by page number (and older
  // builds as an array). Counting only the array form silently gave null.
  const pageCount = (() => {
    for (const candidate of [json?.pages, doc?.pages]) {
      if (Array.isArray(candidate)) return candidate.length || null;
      if (candidate && typeof candidate === "object") {
        const n = Object.keys(candidate).length;
        if (n) return n;
      }
    }
    return null;
  })();
  return { markdown, json, pageCount };
}

/**
 * Convert a buffer with the local service.
 * @returns {Promise<{markdown:string, json:object, pageCount:number|null, provenance:object}>}
 */
async function convert(buffer, { filename, mime, documentId } = {}) {
  const cfg = getConfig();
  const info = await probe();
  const started = Date.now();
  const built = buildOptions(info);

  // Build the body the DEPLOYED schema asks for. docling-serve ≥1.x takes
  // { options, sources: [{kind, base64_string, filename}] } as JSON; older
  // builds take multipart. The field names were discovered in probe().
  let body;
  let extraHeaders = {};
  if (info.mediaType === "application/json" && info.sourcesField) {
    const source = { filename: filename || "document.pdf" };
    for (const key of info.sourceRequired.length ? info.sourceRequired : ["base64_string", "filename"]) {
      if (key === "filename") source.filename = filename || "document.pdf";
      else if (key === "base64_string") source.base64_string = buffer.toString("base64");
      else if (key === "kind") source.kind = info.sourceKind;
      else if (key === "url") throw new DoclingError("HTTP_SOURCE_UNSUPPORTED", "this deployment only accepts file sources; refusing to send a URL");
    }
    source.kind = source.kind || info.sourceKind;
    body = JSON.stringify({ options: built.options, [info.sourcesField]: [source] });
    extraHeaders = { "Content-Type": "application/json" };
  } else {
    const form = new FormData();
    const blob = new Blob([buffer], { type: mime || "application/octet-stream" });
    form.append(info.fileField || "files", blob, filename || "document.pdf");
    form.append("options", new Blob([JSON.stringify(built.options)], { type: "application/json" }));
    body = form;
  }

  let payload;
  if (info.isAsync && info.pollPath && info.resultPath) {
    const created = await requestJson(info.base + info.createPath, {
      method: "POST",
      body,
      headers: authHeaders(extraHeaders),
    }, Math.min(cfg.doclingTimeoutMs, 30000));

    const taskId = created?.task_id || created?.taskId;
    if (!taskId) {
      // Some versions answer synchronously even on the async path.
      return finish(created, info, built, started);
    }

    const deadline = Date.now() + cfg.doclingTimeoutMs;
    let status = null;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, cfg.doclingPollMs));
      status = await requestJson(info.base + info.pollPath.replace(/\{[^}]+\}/, taskId), { method: "GET", headers: authHeaders() }, 15000);
      const s = String(status?.task_status || status?.status || "").toLowerCase();
      if (s === "success" || s === "succeeded" || s === "completed") break;
      if (s === "failure" || s === "failed" || s === "error") {
        throw new DoclingError("CONVERT_FAILED", "Docling conversion failed", status);
      }
    }
    const finalState = String(status?.task_status || status?.status || "").toLowerCase();
    if (!["success", "succeeded", "completed"].includes(finalState)) {
      throw new DoclingError("CONVERT_TIMEOUT", `Conversion of ${documentId || filename} did not finish in ${cfg.doclingTimeoutMs}ms`);
    }
    payload = await requestJson(info.base + info.resultPath.replace(/\{[^}]+\}/, taskId), { method: "GET", headers: authHeaders() }, 60000);
  } else {
    payload = await requestJson(info.base + info.createPath, { method: "POST", body, headers: authHeaders(extraHeaders) }, cfg.doclingTimeoutMs);
  }

  return finish(payload, info, built, started);
}

function finish(payload, info, built, started) {
  const { markdown, json, pageCount } = normalizeConversion(payload);
  if (!markdown && !json) {
    throw new DoclingError("EMPTY_CONVERSION", "Docling returned neither Markdown nor JSON content", payload);
  }
  const cfg = getConfig();
  return {
    markdown: markdown || "",
    json: json || {},
    pageCount: pageCount || null,
    provenance: {
      converter: "docling-serve",
      converter_version: info.version || cfg.converterVersion || null,
      parser_version: info.version || null,
      model_artifact: cfg.converterVersion || info.version || null,
      endpoint: info.createPath,
      media_type: info.mediaType,
      config: built.options,
      warnings: built.warnings,
      duration_ms: Date.now() - started,
      // Recorded so the audit trail proves no remote inference happened.
      remote_fetch_disabled: true,
    },
  };
}

module.exports = { probe, convert, assertLocal, localFetch, buildOptions, normalizeConversion, DoclingError, _resetProbe: () => (cachedProbe = null) };
