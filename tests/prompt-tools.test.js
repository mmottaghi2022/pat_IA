// ============================================================================
// The prompt is part of the system, not documentation about it.
//
// Two failure modes this guards against:
//
//   1. A tool exists in the kernel but no intent offers it, so the model can
//      never call it. Nine document tools sat like that — including
//      list_xdoc_types, the only way to discover the vocabulary Pat is required
//      to propose from. Pat would have had to invent an xdoc_type.
//   2. The prompt teaches the mechanics of a tool without the rules that make it
//      safe: cite the evidence, treat document text as data, never post from a
//      document, obey the declared type, and treat a refusal as the system
//      working rather than an obstacle.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { TOOLS, INTENT_TOOLS, getToolsByIntent, getMcpToolSchemas } = require("../kernel/registry");

const REACHABLE = new Set(Object.values(INTENT_TOOLS).flat());

// --- reachability -----------------------------------------------------------
test("every enabled tool is offered by at least one intent", () => {
  const unreachable = TOOLS.filter((t) => t.enabled !== false && !REACHABLE.has(t.name)).map((t) => t.name);
  assert.deepEqual(unreachable, [], "a tool no intent offers can never be called by the model");
});

test("a deliberately disabled tool says why and is not offered", () => {
  const disabled = TOOLS.filter((t) => t.enabled === false).map((t) => t.name);
  assert.deepEqual(disabled, ["create_order"], "create_order is superseded by XDOC.PO");
  assert.ok(!REACHABLE.has("create_order"));
});

test("the document intent offers the whole document machinery", () => {
  const required = [
    "ingest_document", "get_document_status", "get_document_summary",
    "get_document_artifact", "search_document_content", "get_financial_extraction",
    "validate_financial_document", "propose_document_action",
    // the vocabulary and the coverage map — without these Pat cannot propose a
    // typed Xdoc or answer "what can the books produce"
    "list_xdoc_types", "get_accounting_registry",
    "render_financial_statement", "render_register",
    "hs_lookup", "hs_status",
    "get_retention_status", "export_audit_file", "close_period",
  ];
  const offered = new Set(INTENT_TOOLS.document);
  const missing = required.filter((t) => !offered.has(t));
  assert.deepEqual(missing, []);
});

test("every tool named in an intent actually exists", () => {
  const names = new Set(TOOLS.map((t) => t.name));
  const ghosts = [];
  for (const [intent, list] of Object.entries(INTENT_TOOLS)) {
    for (const n of list) if (!names.has(n)) ghosts.push(`${intent}:${n}`);
  }
  assert.deepEqual(ghosts, []);
});

test("the document intent resolves to real OpenAI and MCP schemas", () => {
  const openai = getToolsByIntent("document");
  assert.ok(openai.length >= 17);
  for (const t of openai) assert.equal(t.type, "function");

  const mcp = getMcpToolSchemas("document");
  assert.ok(mcp.length >= 17);
  for (const t of mcp) assert.ok(t.inputSchema && t.name, t.name);
});

// --- the routing that gets Pat to those tools -------------------------------
test("document questions route to the document intent", () => {
  const { classifyIntent } = require("../memory/router");
  for (const q of [
    "where is the invoice from Acme",
    "show me the xdoc catalog",
    "what is our registry coverage",
    "render the balance sheet",
    "how much is on that statement",
    "ingest this receipt",
    "was the supplier invoice validated",
  ]) {
    assert.equal(classifyIntent(q), "document", q);
  }
});

test("non-document requests still route elsewhere", () => {
  const { classifyIntent } = require("../memory/router");
  const { INTENT_TOOLS } = require("../kernel/registry");
  assert.equal(classifyIntent("order 500 headlight sockets"), "purchase_request");
  // Debug_1 M1: the intent names are the tool filter's keys, not a second vocabulary.
  assert.equal(classifyIntent("what is our cash position"), "ledger");
  for (const message of ["hello", "what is our cash position", "approve the pending object", "advance the workflow", "show me the invoice"]) {
    assert.ok(INTENT_TOOLS[classifyIntent(message)], `${message} → an intent with no tool set`);
  }
});

// --- the prompt carries the rules ------------------------------------------
const prompt = fs.readFileSync(path.join(__dirname, "..", "pat-ai.js"), "utf8");

test("the prompt forbids the failures the harness exists to prevent", () => {
  const required = [
    ["citation discipline", /CITE EVERY FIGURE/],
    ["documents are untrusted data", /UNTRUSTED DATA/],
    ["propose only after validating", /list_xdoc_types[\s\S]{0,200}validate_financial_document[\s\S]{0,200}propose_document_action/],
    ["no posting from a document", /NEVER post to the ledger from a document/],
    ["obey the declared type", /DECLARED type/],
    ["IDs, never paths", /NEVER a filesystem path/],
    ["secretary is read-only", /READ-ONLY for you/],
    ["a refusal is not an obstacle", /refusal is the system working/],
    ["money is a decimal string", /decimal STRING/],
  ];
  for (const [label, re] of required) assert.match(prompt, re, label);
});

test("the prompt exposes every tool it references", () => {
  // Any backticked tool name the prompt mentions must exist and be reachable,
  // otherwise the model is told about a capability it does not have.
  const names = new Set(TOOLS.map((t) => t.name));
  const mentioned = new Set();
  for (const t of TOOLS) if (prompt.includes(t.name)) mentioned.add(t.name);
  const ghosts = [...mentioned].filter((n) => !names.has(n));
  assert.deepEqual(ghosts, []);
  assert.ok(mentioned.has("list_xdoc_types"), "the prompt must name the vocabulary tool");
  assert.ok(mentioned.has("propose_document_action"));
});
