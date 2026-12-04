// ============================================================================
// tests/ingest-agent.test.js — the wiring behaviours that failed silently once already.
// No model, no network: `chat` is injected. SQLite in-memory for the HIL routing.
// ============================================================================
const test = require("node:test");
const assert = require("node:assert");
const Database = require("better-sqlite3");
const agent = require("../documents/ingest-agent.js");
const diag = require("../documents/diagnostics.js");

const extraction = {
  fields: { vendor_name: { value: "Acme Metals" }, invoice_number: { value: "INV-1001" }, currency: { value: "USD" }, total: { value: "999.00" } },
  line_items: [{ description: "Steel bracket", quantity: 100, unit_price: "4.00", line_total: "400.00", page: 1 }],
};
const claims = [{ field: "total", value: "999.00", page: 1, source_text: "Total: 999.00 USD", kind: "money" }];
const input = { documentId: "acme-inv-1001.pdf", filename: "acme-inv-1001.pdf", extraction, claims, pageCount: 1 };

function withEnv(v, fn) {
  const old = process.env.PAT_AGENT_ON_INGEST;
  if (v === null) delete process.env.PAT_AGENT_ON_INGEST; else process.env.PAT_AGENT_ON_INGEST = v;
  return Promise.resolve(fn()).finally(() => { if (old === undefined) delete process.env.PAT_AGENT_ON_INGEST; else process.env.PAT_AGENT_ON_INGEST = old; });
}

test("disabled with PAT_AGENT_ON_INGEST=0", () => withEnv("0", async () => {
  const r = await agent.analyse(input, { chat: async () => { throw new Error("must not be called"); } });
  assert.equal(r.state, "skipped");
  assert.match(r.reason, /PAT_AGENT_ON_INGEST=0/);
}));

test("enabled by default on the test bench", () => withEnv(null, async () => {
  assert.equal(agent.available().configured, true);
}));

test("claims travel with source_text, so provenance can be judged", () => {
  const body = agent.payload(input);
  assert.equal(body.claims[0].source_text, "Total: 999.00 USD");
  assert.equal(body.claims[0].kind, "money");
});

test("a valid model answer is returned as analysed", () => withEnv("1", async () => {
  const chat = async () => JSON.stringify({ summary: "ok", discrepancies: [], missing_fields: [], recommended_action: "accept", rationale: "arithmetic holds", confidence: "high" });
  const r = await agent.analyse(input, { chat });
  assert.equal(r.state, "analysed");
  assert.equal(r.recommended_action, "accept");
  assert.equal(r.confidence, "high");
}));

test("unparseable output is a failure, not an accept", () => withEnv("1", async () => {
  const r = await agent.analyse(input, { chat: async () => "I think the invoice looks fine." });
  assert.equal(r.state, "failed");
  assert.match(r.reason, /no JSON object|unparseable/);
}));

test("a provider exception never throws into ingestion", () => withEnv("1", async () => {
  const r = await agent.analyse(input, { chat: async () => { throw new Error("provider down"); } });
  assert.equal(r.state, "failed");
  assert.match(r.reason, /provider down/);
}));

test("review/reject/failed route to HIL; accept does not", () => {
  const db = new Database(":memory:");
  diag.ensure(db);
  assert.equal(agent.routeToHil(db, input, { state: "analysed", recommended_action: "accept" }), null);
  const review = agent.routeToHil(db, input, { state: "analysed", recommended_action: "review", discrepancies: ["x"] });
  const reject = agent.routeToHil(db, { ...input, documentId: "b.pdf" }, { state: "analysed", recommended_action: "reject" });
  const failed = agent.routeToHil(db, { ...input, documentId: "c.pdf" }, { state: "failed", reason: "boom" });
  assert.ok(review && reject && failed);
  const classes = db.prepare("SELECT classification FROM document_failures ORDER BY failure_id").all().map((r) => r.classification);
  assert.deepEqual(classes, [diag.CLASSES.AMBIGUITY, diag.CLASSES.SOURCE_MISSING, diag.CLASSES.EXTRACTION]);
});

test("routing is idempotent per document and analyser version", () => {
  const db = new Database(":memory:");
  diag.ensure(db);
  const a = agent.routeToHil(db, input, { state: "analysed", recommended_action: "review" });
  const b = agent.routeToHil(db, input, { state: "analysed", recommended_action: "review" });
  assert.equal(a, b, "re-processing must not create a second case");
  assert.equal(db.prepare("SELECT count(*) n FROM document_failures").get().n, 1);
});
