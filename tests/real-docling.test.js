// ============================================================================
// Integration smoke test against a REAL Docling Serve instance.
//
// Skipped unless DOC_TEST_DOCLING=1, so `npm test` stays offline and hermetic:
//
//   docker compose -f docker-compose.docling.yml up -d
//   npm run test:docling
//
// DOCLING_URL (default http://127.0.0.1:5001) is used as-is.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const enabled = process.env.DOC_TEST_DOCLING === "1";

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");
const pipeline = documents.pipeline;

const pdf = fs.readFileSync(path.join(__dirname, "fixtures", "invoice-clean.pdf"));

test("converts a real PDF end-to-end with a local Docling Serve", { skip: !enabled && "set DOC_TEST_DOCLING=1 with a running converter" }, async (t) => {
  documents.setup({ pat: helpers.freshDb(), migrate: true, watch: false });

  // 1. The deployed version must expose the fields we build requests from.
  const probe = await documents.docling.probe({ force: true });
  t.diagnostic(`docling ${probe.title} v${probe.version} → ${probe.createPath} (${probe.mediaType})`);
  t.diagnostic(`declared options: ${probe.optionKeys.join(", ")}`);
  assert.ok(probe.optionKeys.includes("to_formats"), "converter must declare to_formats");
  assert.equal(probe.isAsync, true, "expected the async task API");

  // 2. Real conversion.
  const started = Date.now();
  const result = await pipeline.accept(pdf, { filename: "invoice-clean.pdf", mime: "application/pdf" }, { uploadedBy: "integration-test" });
  assert.equal(result.duplicate, false);
  const id = result.document.document_id;

  await pipeline.drain();
  for (let i = 0; i < 600; i++) {
    const s = pipeline.getDocument(id);
    if (["converted", "needs_review", "validated", "failed"].includes(s.status)) break;
    await new Promise((r) => setTimeout(r, 250));
  }

  const doc = pipeline.getDocument(id);
  t.diagnostic(`status=${doc.status} pages=${doc.page_count} in ${Date.now() - started}ms`);
  assert.notEqual(doc.status, "failed", `conversion failed: ${doc.error}`);
  assert.ok(doc.page_count >= 1);

  // 3. Both artifacts exist and are non-empty.
  const markdown = documents.pipeline.getArtifacts(id).find((a) => a.kind === "markdown");
  const json = documents.pipeline.getArtifacts(id).find((a) => a.kind === "docling_json");
  assert.ok(markdown && markdown.bytes > 0, "markdown artifact present");
  assert.ok(json && json.bytes > 0, "docling json artifact present");

  const summary = await documents.tools.run("get_document_summary", { document_id: id });
  assert.equal(summary.success, true);
  t.diagnostic(`document_type=${summary.document_type} fields=${summary.fields.length} citations=${summary.citations.length}`);
  assert.ok(summary.citations.length > 0, "a real conversion must produce page-linked evidence");
});
