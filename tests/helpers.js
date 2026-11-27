// ============================================================================
// Shared test helpers: temp storage root, throwaway SQLite DB, a fake
// Docling Serve that speaks the same OpenAPI shape the real one does.
//
// The fake exists so the pipeline can be tested deterministically and offline.
// It is NOT a substitute for tests/integration.docling.test.js, which runs
// against a real container when DOC_TEST_DOCLING=1.
// ============================================================================

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

/** Configure the environment BEFORE any documents/* module is required. */
function setupEnv(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pat-doc-test-"));
  process.env.PAT_DOCUMENT_ROOT = path.join(root, "documents");
  process.env.PAT_INTAKE_DIR = path.join(root, "intake");
  process.env.DOC_WATCH_INTAKE = "0";
  process.env.DOC_MAX_BYTES = String(1024 * 1024);
  process.env.DOC_MAX_PAGES = "5";
  process.env.DOCLING_TIMEOUT_MS = "5000";
  process.env.DOCLING_POLL_MS = "10";
  process.env.DOC_MAX_ATTEMPTS = "1";
  process.env.PAT_API_TOKEN = "";
  process.env.DOC_SCAN_COMMAND = "";
  Object.assign(process.env, overrides);
  return { root, documentsRoot: process.env.PAT_DOCUMENT_ROOT, intakeRoot: process.env.PAT_INTAKE_DIR };
}

function freshDb() {
  const Database = require("better-sqlite3");
  const { runMigrations } = require("../migrations");
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db;
}

const SAMPLE_MD = [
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
].join("\n");

/** Docling JSON shape: texts carry prov[0].page_no and a self_ref. */
const SAMPLE_DOCLING_JSON = {
  schema_name: "DoclingDocument",
  version: "1.9.0",
  pages: { "1": { page_no: 1, size: { width: 612, height: 792 } } },
  body: { self_ref: "#/body", children: [{ $ref: "#/texts/0" }] },
  texts: [
    { self_ref: "#/texts/0", label: "text", text: "ACME METALS LTD", prov: [{ page_no: 1, bbox: { l: 72, t: 720, r: 240, b: 700 } }] },
    { self_ref: "#/texts/1", label: "text", text: "Invoice No. INV-1001", prov: [{ page_no: 1 }] },
    { self_ref: "#/texts/2", label: "text", text: "Invoice Date: 2026-03-04", prov: [{ page_no: 1 }] },
    { self_ref: "#/texts/3", label: "text", text: "Due Date: 2026-04-03", prov: [{ page_no: 1 }] },
    { self_ref: "#/texts/4", label: "text", text: "Vendor: Acme Metals", prov: [{ page_no: 1 }] },
    { self_ref: "#/texts/5", label: "text", text: "Subtotal: 925.00", prov: [{ page_no: 1 }] },
    { self_ref: "#/texts/6", label: "text", text: "Tax: 75.00", prov: [{ page_no: 1 }] },
    { self_ref: "#/texts/7", label: "text", text: "Total: 1000.00 USD", prov: [{ page_no: 1 }] },
  ],
  tables: [],
  pictures: [],
};

const OPENAPI = {
  openapi: "3.0.2",
  info: { title: "docling-serve", version: "1.9.0-test" },
  paths: {
    "/v1/convert/file": {
      post: {
        requestBody: {
          content: {
            "multipart/form-data": { schema: { $ref: "#/components/schemas/ConvertFileRequest" } },
          },
        },
        responses: { 200: { description: "ok" } },
      },
    },
  },
  components: {
    schemas: {
      ConvertFileRequest: {
        type: "object",
        properties: {
          files: { type: "array", items: { type: "string", format: "binary" } },
          options: { $ref: "#/components/schemas/ConversionOptions" },
        },
      },
      ConversionOptions: {
        type: "object",
        properties: {
          to_formats: { type: "array", items: { type: "string" } },
          do_ocr: { type: "boolean" },
          table_mode: { type: "string" },
          image_export_mode: { type: "string" },
          // Deliberately absent: "some_future_option" -> must be dropped, not sent.
        },
      },
    },
  },
};

/**
 * Start a fake Docling Serve.
 * @param {{mode?: 'ok'|'fail'|'async-ok', markdown?: string, json?: object}} opts
 */
async function startFakeDocling(opts = {}) {
  const state = {
    mode: opts.mode || "ok",
    markdown: opts.markdown ?? SAMPLE_MD,
    json: opts.json ?? SAMPLE_DOCLING_JSON,
    calls: [],
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("latin1");
      state.calls.push({ method: req.method, url: req.url, body });

      if (req.url === "/openapi.json") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify(OPENAPI));
      }
      if (req.url === "/v1/convert/file" && req.method === "POST") {
        if (state.mode === "fail") {
          res.writeHead(500, { "content-type": "application/json" });
          return res.end(JSON.stringify({ detail: "boom" }));
        }
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ document: { md_content: state.markdown, json_content: state.json } }));
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "not found" }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** A docling JSON fixture that yields an extraction with a specific total. */
function withTotal(total) {
  const json = JSON.parse(JSON.stringify(SAMPLE_DOCLING_JSON));
  json.texts[7].text = `Total: ${total}`;
  return { markdown: SAMPLE_MD.replace("Total: 1000.00 USD", `Total: ${total}`), json };
}

module.exports = { setupEnv, freshDb, startFakeDocling, SAMPLE_MD, SAMPLE_DOCLING_JSON, withTotal, OPENAPI };
