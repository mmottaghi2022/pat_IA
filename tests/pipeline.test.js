// ============================================================================
// End-to-end pipeline over real HTTP against a fake Docling Serve:
// upload -> convert -> artifacts -> extraction -> validation -> review ->
// approval -> proposal, plus every failure path in the acceptance criteria.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const helpers = require("./helpers");

const ROOT = helpers.setupEnv();
const fake = {};

const express = require("express");
const documents = require("../documents");
const pipeline = documents.pipeline;
const tools = documents.tools;

const pdf = fs.readFileSync(path.join(__dirname, "fixtures", "invoice-clean.pdf"));

let server;
let base;
let CLEAN_ID;

test.before(async () => {
  fake.docling = await helpers.startFakeDocling();
  process.env.DOCLING_URL = fake.docling.url;

  documents.setup({ pat: helpers.freshDb(), migrate: true, watch: false });
  // config is built at module load; point it at the ephemeral fake server port.
  documents.configure({ config: { doclingUrl: fake.docling.url, doclingTimeoutMs: 5000, doclingPollMs: 10, maxAttempts: 1 } });
  documents.docling._resetProbe();

  const app = express();
  app.use(express.json());
  app.use("/api/ingest", documents.routes());
  server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  pipeline.shutdown();
  await new Promise((r) => server.close(r));
  await fake.docling.close();
});

async function upload(buffer = pdf, headers = {}, filename = "invoice-clean.pdf") {
  return fetch(`${base}/api/ingest`, {
    method: "POST",
    headers: { "content-type": "application/pdf", "x-filename": filename, ...headers },
    body: buffer,
  });
}

const getJson = async (p) => {
  const res = await fetch(base + p);
  return { status: res.status, body: await res.json() };
};

async function processAll() {
  await pipeline.drain();
  // Drain joins the in-flight run, but an enqueue may land just after it
  // resolves — poll briefly so the assertion sees a settled state.
  for (let i = 0; i < 100; i++) {
    const busy = documents.db().prepare("SELECT count(*) c FROM documents WHERE status IN ('queued','converting')").get().c;
    if (!busy) return;
    await new Promise((r) => setTimeout(r, 20));
    await pipeline.drain();
  }
}

// --- acceptance 1-3 ---------------------------------------------------------
test("upload returns a document id and converts asynchronously", async () => {
  const res = await upload();
  assert.equal(res.status, 201);
  const body = await res.json();
  CLEAN_ID = body.document_id;
  assert.match(body.document_id, /^[0-9a-f-]{36}$/);
  assert.equal(body.status, "queued");
  assert.equal(body.duplicate, false);

  await processAll();

  const status = await getJson(`/api/ingest/${body.document_id}/status`);
  assert.equal(status.body.status, "needs_review");
  assert.equal(status.body.document_type, "invoice");
  assert.equal(status.body.pages, 1);
});

test("stores and serves the original, Markdown and Docling JSON", async () => {
  const { body } = await getJson("/api/ingest?limit=1");
  const id = body.documents[0].document_id;

  const artifacts = await getJson(`/api/ingest/${id}/artifacts`);
  const kinds = artifacts.body.artifacts.map((a) => a.kind).sort();
  // The three conversion artifacts must each be registered. The pipeline additionally derives a claim bundle
  // (claims.json, recorded under the existing 'extraction' kind), so the assertion is a subset check plus an
  // explicit expectation for the bundle rather than an exact list that would forbid it.
  assert.deepEqual([...new Set(kinds)], ["docling_json", "extraction", "markdown", "original"]);
  const claims = artifacts.body.artifacts.filter((a) => a.kind === "extraction");
  assert.equal(claims.length, 1, "the claim bundle is a pipeline artifact");
  assert.ok(claims[0].sha256, "the bundle is content-addressed like every other artifact");
  assert.ok(!JSON.stringify(claims[0]).includes(ROOT.documentsRoot), "still no filesystem path");
  // No filesystem path may leak through the API.
  assert.ok(!JSON.stringify(artifacts.body).includes(ROOT.documentsRoot));

  const md = await fetch(`${base}/api/ingest/${id}/artifacts/markdown`);
  assert.equal(md.status, 200);
  assert.match(await md.text(), /Invoice No\. INV-1001/);

  const json = await fetch(`${base}/api/ingest/${id}/artifacts/docling_json`);
  assert.equal(json.status, 200);
  const parsed = JSON.parse(await json.text());
  assert.equal(parsed.schema_name, "DoclingDocument");

  // Original is write-once on disk.
  const originalDir = path.join(ROOT.documentsRoot, new Date().getUTCFullYear().toString());
  assert.ok(fs.existsSync(originalDir), "storage tree exists");
});

test("conversion options are schema-checked, not guessed", async () => {
  const call = fake.docling.state.calls.find((c) => c.url === "/v1/convert/file" && c.method === "POST");
  assert.ok(call, "converter was called");
  assert.match(call.body, /to_formats/);
  assert.match(call.body, /"md"/);
  assert.ok(!/some_future_option/.test(call.body), "undeclared options must never be sent");
});

// --- acceptance 4 -----------------------------------------------------------
test("kernel tool returns a summary with page-linked citations", async () => {
  const { body } = await getJson("/api/ingest?limit=1");
  const id = body.documents[0].document_id;

  const summary = await tools.run("get_document_summary", { document_id: id });
  assert.equal(summary.success, true);
  assert.equal(summary.document_type, "invoice");
  assert.ok(summary.fields.length >= 5);
  assert.ok(summary.citations.length > 0, "summary must cite evidence");
  const total = summary.fields.find((f) => f.field === "total");
  assert.equal(total.value, "1000.00");
  assert.equal(total.citations[0].page, 1);
  assert.match(total.citations[0].text, /Total: 1000\.00/);

  // A summary must never expose a path.
  assert.ok(!JSON.stringify(summary).includes(ROOT.documentsRoot));
});

test("search returns page-cited snippets", async () => {
  const r = await tools.run("search_document_content", { query: "acme metals" });
  assert.equal(r.success, true);
  assert.ok(r.count >= 1);
  assert.equal(r.hits[0].page, 1);
});

test("artifact tool refuses unknown kinds", async () => {
  const { body } = await getJson("/api/ingest?limit=1");
  const r = await tools.run("get_document_artifact", { document_id: body.documents[0].document_id, kind: "../../etc/passwd" });
  assert.equal(r.success, false);
  assert.equal(r.code, "BAD_ARTIFACT_KIND");
});

// --- acceptance 5 -----------------------------------------------------------
test("duplicate bytes return the original document, no second conversion", async () => {
  const before = fake.docling.state.calls.filter((c) => c.url === "/v1/convert/file").length;
  const res = await upload();
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.duplicate, true);

  const list = await getJson("/api/ingest");
  const same = list.body.documents.filter((d) => d.sha256 === body.sha256);
  assert.equal(same.length, 1, "exactly one record per unique content hash");

  await processAll();
  const after = fake.docling.state.calls.filter((c) => c.url === "/v1/convert/file").length;
  assert.equal(after, before, "a duplicate must not be re-converted");
});

test("invalid files are rejected before storage", async () => {
  const notPdf = fs.readFileSync(path.join(__dirname, "fixtures", "not-a-pdf.pdf"));
  const res = await upload(notPdf, {}, "fake.pdf");
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.code, "BAD_SIGNATURE");
});

test("a converter failure lands in failed with a review item", async () => {
  fake.docling.state.mode = "fail";
  try {
    const res = await upload(Buffer.concat([pdf, Buffer.from("% failure case\n")]), {}, "will-fail.pdf");
    assert.equal(res.status, 201);
    const { document_id } = await res.json();
    await processAll();

    const status = await getJson(`/api/ingest/${document_id}/status`);
    assert.equal(status.body.status, "failed");
    assert.match(status.body.error, /CONVERT_FAILED/);
    assert.ok(status.body.open_reviews >= 1);

    const reviews = await getJson(`/api/ingest/${document_id}/reviews?open=1`);
    assert.equal(reviews.body.reviews[0].code, "CONVERSION_FAILED");
  } finally {
    fake.docling.state.mode = "ok";
  }
});

test("validation failures open blocking reviews and block approval", async () => {
  const broken = helpers.withTotal("999.00");
  fake.docling.state.markdown = broken.markdown;
  fake.docling.state.json = broken.json;
  try {
    const res = await upload(Buffer.concat([pdf, Buffer.from("% broken total\n")]), {}, "broken-total.pdf");
    const { document_id } = await res.json();
    await processAll();

    const status = await getJson(`/api/ingest/${document_id}/status`);
    assert.equal(status.body.status, "needs_review");
    assert.ok(status.body.blocking_reviews >= 1);

    const validation = await getJson(`/api/ingest/${document_id}/validation`);
    assert.equal(validation.body.passed, false);
    assert.ok(validation.body.failures.some((f) => f.code === "SUBTOTAL_TAX_MISMATCH"));

    // Extracted values are never silently corrected.
    const extraction = await getJson(`/api/ingest/${document_id}/extraction`);
    assert.equal(extraction.body.fields.total.value, "999.00");

    const approve = await fetch(`${base}/api/ingest/${document_id}/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ approved_by: "Priya Nair" }),
    });
    assert.equal(approve.status, 409);
    assert.equal((await approve.json()).code, "BLOCKING_REVIEWS");
  } finally {
    fake.docling.state.markdown = helpers.SAMPLE_MD;
    fake.docling.state.json = helpers.SAMPLE_DOCLING_JSON;
  }
});

// --- acceptance 7 -----------------------------------------------------------
test("nothing may be proposed until a human approves, and proposals never write", async () => {
  const clean = (await getJson(`/api/ingest/${CLEAN_ID}`)).body;
  assert.ok(clean, "the clean invoice from the first upload exists");

  const tooEarly = await fetch(`${base}/api/ingest/${clean.document_id}/actions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action_type: "record_invoice", payload: { total: "1000.00" } }),
  });
  assert.equal(tooEarly.status, 409);
  assert.equal((await tooEarly.json()).code, "NOT_VALIDATED");

  const approve = await fetch(`${base}/api/ingest/${clean.document_id}/approve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ approved_by: "Priya Nair", note: "matches PO-1001" }),
  });
  assert.equal(approve.status, 200);
  assert.equal((await approve.json()).document.status, "validated");

  const proposal = await tools.run("propose_document_action", {
    document_id: clean.document_id,
    action_type: "record_invoice",
    payload: { total: "1000.00", currency: "USD" },
    rationale: "vendor invoice matches receipt",
  });
  assert.equal(proposal.success, true);
  assert.equal(proposal.status, "proposed");
  assert.match(proposal.note, /No ledger entry/);

  // A proposal is not a posting: the ledger is untouched (no Postgres pool is
  // even configured in these tests, so any write attempt would have thrown).
  const actions = await getJson(`/api/ingest/${clean.document_id}/actions`);
  assert.equal(actions.body.actions.length, 1);
  assert.equal(actions.body.actions[0].status, "proposed");
});

test("approval requires an identified actor", async () => {
  const list = await getJson("/api/ingest?limit=1");
  const res = await fetch(`${base}/api/ingest/${list.body.documents[0].document_id}/approve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "ACTOR_REQUIRED");
});

// --- auth + audit -----------------------------------------------------------
test("document routes require a bearer token when PAT_API_TOKEN is set", async () => {
  documents.configure({ config: { apiToken: "s3cret" } });
  try {
    const anon = await fetch(`${base}/api/ingest`);
    assert.equal(anon.status, 401);

    const ok = await fetch(`${base}/api/ingest`, { headers: { authorization: "Bearer s3cret" } });
    assert.equal(ok.status, 200);
  } finally {
    documents.configure({ config: { apiToken: "" } });
  }
});

test("the audit trail is complete and hash-chained", async () => {
  const verify = await getJson("/api/ingest/audit/verify");
  assert.equal(verify.body.ok, true);
  assert.ok(verify.body.count >= 8);

  const list = await getJson("/api/ingest?limit=1");
  const audit = await getJson(`/api/ingest/${list.body.documents[0].document_id}/audit`);
  const events = audit.body.events.map((e) => e.event);
  assert.ok(events.includes("upload_accepted"));
  assert.ok(events.includes("conversion_completed"));
});

test("unknown document ids are 404, not 500", async () => {
  const r = await getJson("/api/ingest/00000000-0000-0000-0000-000000000000");
  assert.equal(r.status, 404);
  assert.equal(r.body.code, "NOT_FOUND");
});

// --- intake folder ----------------------------------------------------------
test("ingest_document only accepts a bare filename from the intake folder", async () => {
  const r1 = await tools.run("ingest_document", { intake_file: "../../etc/passwd" });
  assert.equal(r1.success, false);
  assert.equal(r1.code, "BAD_FILENAME");

  const missing = await tools.run("ingest_document", {});
  assert.equal(missing.success, false);
  assert.equal(missing.code, "INTAKE_FILE_REQUIRED");

  fs.mkdirSync(ROOT.intakeRoot, { recursive: true });
  fs.writeFileSync(path.join(ROOT.intakeRoot, "dropped.pdf"), Buffer.concat([pdf, Buffer.from("% intake\n")]));
  const ok = await tools.run("ingest_document", { intake_file: "dropped.pdf", uploaded_by: "watcher" });
  assert.equal(ok.success, true);
  assert.equal(ok.status, "queued");
  assert.equal(fs.existsSync(path.join(ROOT.intakeRoot, "dropped.pdf")), false, "file is moved out of intake");
});

// The three rows printed on the sample invoice: 400 + 400 + 125 = 925.00.
const SAMPLE_LINES = [
  { description: "Steel bracket 40mm", quantity: "100", unit_price: "4.00", amount: "400.00" },
  { description: "Mounting plate", quantity: "50", unit_price: "8.00", amount: "400.00" },
  { description: "Fastener kit", quantity: "50", unit_price: "2.50", amount: "125.00" },
];

// --- Xdoc integration: the payload is ASSEMBLED, never hand-written ----------
//
// This used to pass a fully built payload and assert the legs balanced. That was
// the hole: the model chose the net amount, so a transposed digit became a
// balanced-but-wrong entry that every downstream control would trust. The payload
// now comes from the document; the caller may correct it, and the correction is
// recorded as a correction.
test("a validated document proposes a typed Xdoc assembled from the document", async () => {
  const doc = (await getJson(`/api/ingest/${CLEAN_ID}`)).body;

  const ok = await tools.run("propose_document_action", {
    document_id: doc.document_id,
    action_type: "record_invoice",
    xdoc_type: "ADOC.PUR.INVOICE",
    doc_number: "AP-INV-2026-0007",
    // The sample scan carries neither a VAT registration nor a PO reference. The
    // reviewer supplies what the paper does not show, and the correction is
    // recorded as a correction.
    overrides: {
      supplier_tax_id: "US841122334",
      po_reference: "PO-2026-0001",
      // The sample scan's table did not survive conversion, so the reviewer keys
      // in the three rows the paper shows. They must add up to the net amount —
      // that check is the reason assembly is worth having.
      line_items: SAMPLE_LINES,
    },
    rationale: "vendor invoice matches the goods receipt",
  });
  assert.equal(ok.success, true, JSON.stringify(ok));
  assert.equal(ok.xdoc.type_code, "ADOC.PUR.INVOICE");
  assert.equal(ok.xdoc.family, "accounting");
  assert.equal(ok.xdoc.workflow.skill_name, "Purchase Procedure");

  // The numbers are the sample document's, and each one says where it came from.
  assert.equal(ok.payload.net_amount, "925.00");
  assert.equal(ok.payload.tax_amount, "75.00");
  assert.equal(ok.payload.gross_amount, "1000.00");
  assert.equal(ok.payload.supplier_name, "Acme Metals");
  assert.equal(ok.provenance.net_amount.source, "fields.subtotal");
  assert.equal(ok.provenance.tax_amount.source, "fields.tax");

  const dr = ok.xdoc.legs.filter((l) => l.side === "debit").reduce((s, l) => s + Number(l.amount), 0);
  const cr = ok.xdoc.legs.filter((l) => l.side === "credit").reduce((s, l) => s + Number(l.amount), 0);
  assert.equal(dr.toFixed(2), cr.toFixed(2), "legs must balance");
  assert.match(ok.note, /Nothing posted/);

  // The proposal is still only a proposal.
  assert.equal(ok.status, "proposed");
});

test("a hand-written payload cannot reach the ledger", async () => {
  const doc = (await getJson(`/api/ingest/${CLEAN_ID}`)).body;
  const before = (await getJson(`/api/ingest/${doc.document_id}/actions`)).body.actions.length;

  // A perfectly balanced, catalog-valid envelope that the document does not
  // support: net 925.00 with a single 400.00 line. The line sum is what catches it.
  const bad = await tools.run("propose_document_action", {
    document_id: doc.document_id,
    action_type: "record_invoice",
    xdoc_type: "ADOC.PUR.INVOICE",
    overrides: { supplier_tax_id: "US841122334", po_reference: "PO-2026-0001", line_items: SAMPLE_LINES },
    payload: { net_amount: "999925.00" },
    rationale: "invented on purpose",
  });
  assert.equal(bad.success, false);
  assert.equal(bad.code, "XDOC_UNASSEMBLABLE", JSON.stringify(bad));
  const codes = bad.blockers.map((b) => b.code);
  // The invented net is caught by the line sum, and the envelope catches it again
  // because 999,925.00 net + 75.00 tax is not the 1,000.00 the paper totals.
  assert.ok(codes.includes("LINE_SUM_MISMATCH"), JSON.stringify(bad.blockers));
  assert.ok(codes.includes("ENVELOPE_MISMATCH"), JSON.stringify(bad.blockers));
  const lineBlocker = bad.blockers.find((b) => b.code === "LINE_SUM_MISMATCH");
  assert.equal(lineBlocker.difference, "999000.00", "the lines are 999,000.00 short of the invented net");
  assert.match(bad.note, /do not hand-write the payload/);

  const after = (await getJson(`/api/ingest/${doc.document_id}/actions`)).body.actions.length;
  assert.equal(after, before, "nothing may be recorded for an unassemblable Xdoc");
});

test("an Xdoc that cannot be posted yet stops before a proposal exists", async () => {
  const doc = (await getJson(`/api/ingest/${CLEAN_ID}`)).body;
  const before = (await getJson(`/api/ingest/${doc.document_id}/actions`)).body.actions.length;

  // Everything the document can give is there; the document NUMBER is not, and
  // assembly will not invent one — a rejected proposal must not burn a sequence.
  const notYet = await tools.run("propose_document_action", {
    document_id: doc.document_id,
    action_type: "record_invoice",
    xdoc_type: "ADOC.PUR.INVOICE",
    overrides: { supplier_tax_id: "US841122334", po_reference: "PO-2026-0001", line_items: SAMPLE_LINES },
    rationale: "no number allocated yet",
  });
  assert.equal(notYet.success, false);
  assert.equal(notYet.code, "XDOC_NOT_POSTABLE");
  assert.deepEqual(notYet.pending_envelope, ["doc_number"]);
  assert.match(notYet.note, /allocated at filing/);

  const after = (await getJson(`/api/ingest/${doc.document_id}/actions`)).body.actions.length;
  assert.equal(after, before, "nothing may be recorded for an unpostable Xdoc");
});

// --- re-conversion (an extractor fix must be able to reach an ingested file) --
test("re-convert rebuilds the model without touching the evidence", async () => {
  const doc = (await getJson(`/api/ingest/${CLEAN_ID}`)).body;
  const before = {
    sha256: doc.sha256,
    storedName: doc.original_filename,
    extractions: documents.db().prepare("SELECT count(*) c FROM document_extractions WHERE document_id = ?").get(CLEAN_ID).c,
  };

  // An extractor change is simulated by swapping the converter's output. The
  // document's text BLOCKS are what the extractor reads (markdown is a fallback),
  // so the JSON fixture is what has to change.
  const original = { markdown: fake.docling.state.markdown, json: JSON.parse(JSON.stringify(fake.docling.state.json)) };
  const changed = JSON.parse(JSON.stringify(fake.docling.state.json));
  changed.texts[1].text = "Invoice No. INV-9999";
  fake.docling.state.json = changed;
  fake.docling.state.markdown = helpers.SAMPLE_MD.replace("Invoice No. INV-1001", "Invoice No. INV-9999");
  try {
    const res = await fetch(`${base}/api/ingest/${CLEAN_ID}/reconvert`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actor: "operator", reason: "extractor fix" }),
    });
    assert.equal(res.status, 202);
    const accepted = await res.json();
    assert.equal(accepted.status, "queued");
    assert.equal(accepted.evidence_unchanged, before.sha256);

    await processAll();

    const after = (await getJson(`/api/ingest/${CLEAN_ID}`)).body;
    assert.equal(after.sha256, before.sha256, "the original hash is unchanged");
    assert.equal(after.original_filename, before.storedName, "the filename is unchanged");
    assert.ok(["needs_review", "validated"].includes(after.status), after.status);

    // A NEW extraction row, with the new model; the old one is history.
    const extractions = documents.db()
      .prepare("SELECT payload FROM document_extractions WHERE document_id = ? ORDER BY created_at, rowid")
      .all(CLEAN_ID);
    assert.equal(extractions.length, before.extractions + 1, "the model is versioned, not overwritten");
    assert.match(extractions[extractions.length - 1].payload, /INV-9999/, "the new run used the new extractor output");

    // The audit trail says why the work was redone.
    const audit = await getJson(`/api/ingest/${CLEAN_ID}/audit`);
    const event = audit.body.events.find((e) => e.event === "reconversion_requested");
    assert.ok(event, "re-conversion is recorded");
    assert.equal(event.actor, "operator");
    assert.equal(event.detail.reason, "extractor fix");
  } finally {
    fake.docling.state.markdown = original.markdown;
    fake.docling.state.json = original.json;
    await fetch(`${base}/api/ingest/${CLEAN_ID}/reconvert`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actor: "test", reason: "restore" }),
    });
    await processAll();
  }
});

test("re-conversion supersedes stale reviews instead of deleting them", async () => {
  const broken = helpers.withTotal("999.00");
  const original = { markdown: fake.docling.state.markdown, json: fake.docling.state.json };
  fake.docling.state.markdown = broken.markdown;
  fake.docling.state.json = broken.json;
  let id;
  try {
    const res = await upload(Buffer.concat([pdf, Buffer.from("% review case\n")]), {}, "review-case.pdf");
    id = (await res.json()).document_id;
    await processAll();
    assert.ok((await getJson(`/api/ingest/${id}/reviews?open=1`)).body.reviews.length > 0, "a stale blocker exists");

    // Fix the underlying issue, then re-convert.
    fake.docling.state.markdown = original.markdown;
    fake.docling.state.json = original.json;
    const rc = await fetch(`${base}/api/ingest/${id}/reconvert`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actor: "operator" }) });
    assert.equal(rc.status, 202);
    assert.ok((await rc.json()).reviews_superseded >= 1);
    await processAll();

    // The arithmetic blocker is gone; a DUPLICATE_INVOICE blocker may legitimately
    // remain (this fixture shares its invoice number with an earlier document), so
    // the assertion is scoped to the code that was superseded.
    const stillOpen = (await getJson(`/api/ingest/${id}/reviews?open=1`)).body.reviews;
    assert.equal(stillOpen.filter((r) => r.code === "SUBTOTAL_TAX_MISMATCH").length, 0, "the arithmetic blocker is closed");
    assert.equal(stillOpen.filter((r) => r.code === "LINE_ITEM_SUM_MISMATCH").length, 0, "the line-item blocker is closed");

    const all = (await getJson(`/api/ingest/${id}/reviews`)).body.reviews;
    assert.ok(all.some((r) => /superseded/.test(r.resolution || "")), "the row survives, resolved with a reason");
  } finally {
    fake.docling.state.markdown = original.markdown;
    fake.docling.state.json = original.json;
  }
});

test("re-conversion refuses the states it cannot act on", async () => {
  const missing = await fetch(`${base}/api/ingest/00000000-0000-0000-0000-000000000000/reconvert`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, "NOT_FOUND");
});

test("a converted document is stamped with its retention policy", async () => {
  // A fresh document: an earlier one may predate the fix, and the test should
  // assert the behaviour of the pipeline, not the history of the fixture.
  const res = await upload(Buffer.concat([pdf, Buffer.from("% retention case\n")]), {}, "retention-case.pdf");
  const id = (await res.json()).document_id;
  await processAll();
  const doc = (await getJson(`/api/ingest/${id}`)).body;
  assert.ok(doc.retention_policy, "retention must be assigned during conversion, not left null");
  assert.equal(doc.retention_policy, "FIN-7Y", "an invoice is books-and-records");
  assert.match(doc.retention_until, /^\d{4}-\d{2}-\d{2}$/);

  // And it must not have failed: the audit trail records every attempt.
  const audit = await getJson(`/api/ingest/${id}/audit`);
  assert.equal(audit.body.events.filter((e) => e.event === "retention_failed").length, 0, "no retention failures");
});
