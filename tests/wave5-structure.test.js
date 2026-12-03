// ============================================================================
// Debug_1 wave 5 — structure and truth: the remaining smaller findings.
//
//   H13  a movement must name a real, active warehouse
//   N1   the document hash covers nested content
//   N2   a tax filing cannot be proposed without the filing gate
//   N3   intake refuses a symbolic link
//   M6   the IMAP login is not the fixed pat/pat
//   M7   SMTP enforces the size it advertises
//   M10  .env is actually loaded, and a provider can come from the environment
//   N4   set_vendor_terms exists, because the prompt tells Pat to use it
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");
const { getTool, TOOLS } = require("../kernel/registry");

const pat = helpers.freshDb();
pat.pragma("foreign_keys = ON");
documents.configure({ pat });
documents.setup({ pat, migrate: true, watch: false });

// --- N1 --------------------------------------------------------------------
test("N1: the document hash distinguishes nested content", () => {
  const xdocs = documents.xdocs;
  const a = { net_amount: "100.00", line_items: [{ description: "A", amount: "100.00" }] };
  const b = { net_amount: "100.00", line_items: [{ description: "different", amount: "999.99" }] };
  const reordered = { line_items: [{ amount: "100.00", description: "A" }], net_amount: "100.00" };

  assert.notEqual(xdocs.computeDocumentHash(a), xdocs.computeDocumentHash(b), "different lines must not hash the same");
  assert.equal(xdocs.computeDocumentHash(a), xdocs.computeDocumentHash(reordered), "key order must not matter");
  // the envelope fields are excluded by design
  assert.equal(xdocs.computeDocumentHash(a), xdocs.computeDocumentHash({ ...a, document_hash: "x", approved_by: "y" }));
});

// --- N3 --------------------------------------------------------------------
test("N3: intake refuses a symbolic link", async () => {
  const root = documents.getConfig().intakeRoot;
  fs.mkdirSync(root, { recursive: true });
  const target = path.join(os.tmpdir(), `pat-symlink-target-${Date.now()}.pdf`);
  fs.writeFileSync(target, Buffer.from("%PDF-1.4\nnot really\n"));
  const link = path.join(root, `link-${Date.now()}.pdf`);
  fs.symlinkSync(target, link);

  await assert.rejects(
    () => documents.pipeline.ingestFromIntake(path.basename(link), { uploadedBy: "test" }),
    (e) => e.code === "INTAKE_SYMLINK_REFUSED"
  );
  fs.unlinkSync(link);
  fs.unlinkSync(target);
});

// --- N2 --------------------------------------------------------------------
test("N2: a tax filing is refused while the period is unlocked", async () => {
  const xdocs = documents.xdocs;
  const gate = xdocs.checkFilingGate("TAXDOC.VAT.RETURN", { period_key: "2026-09", ledger_extract_hash: "abc" });
  assert.equal(gate.ok, false);
  assert.ok(gate.failures.some((f) => f.code === "PERIOD_NOT_LOCKED"));

  // and the tool now consults it before proposing (the gate used to run only in tests)
  const src = fs.readFileSync(path.join(__dirname, "..", "documents", "tools.js"), "utf8");
  const start = src.indexOf('case "propose_document_action"');
  const nextCase = src.indexOf('case "', src.indexOf("});", start));
  const block = src.slice(start, nextCase > start ? nextCase : start + 8000);
  assert.match(block, /checkFilingGate\(/, "propose_document_action must consult the filing gate");
  assert.match(block, /FILING_GATE_BLOCKED/, "and refuse with its own code");
});

// --- N4 --------------------------------------------------------------------
test("N4: set_vendor_terms exists and is reachable in a sourcing intent", () => {
  const tool = getTool("set_vendor_terms");
  assert.ok(tool, "the prompt tells Pat to record delivery terms; the tool must exist");
  assert.equal(tool.mode, "write");
  assert.deepEqual(tool.scope, ["procurement", "accounting", "operations", "ceo"]);
  const { INTENT_TOOLS } = require("../kernel/registry");
  assert.ok(INTENT_TOOLS.purchase_request.includes("set_vendor_terms"), "it must be offered when sourcing");
  assert.ok(tool.properties.incoterm.enum.includes("EXW"));
});

// --- M6 / M7 ---------------------------------------------------------------
test("M6: the IMAP login is generated, not the fixed pat/pat", async () => {
  const mail = require("../mail");
  const server = await mail.startImap({ port: 0 });
  const tryLogin = (u, p) =>
    new Promise((resolve) => {
      const socket = net.createConnection({ host: "127.0.0.1", port: server.port });
      let out = "";
      socket.on("data", (c) => {
        out += c.toString();
        if (/a1 (OK|NO)/.test(out)) {
          socket.destroy();
          resolve(/a1 OK/.test(out));
        }
      });
      setTimeout(() => socket.write(`a1 LOGIN "${u}" "${p}"\r\n`), 60);
    });

  try {
    assert.equal(await tryLogin("pat", "pat"), false, "the old fixed credential must not work");
    assert.equal(await tryLogin(mail.IMAP_USER, mail.IMAP_PASSWORD), true, "the generated one must");
  } finally {
    await server.close();
  }
});

test("M7: SMTP refuses a message larger than the size it advertises", async () => {
  const mail = require("../mail");
  const server = await mail.startSmtp({ port: 0, maxBytes: 2048 });
  const outcome = await new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: server.port });
    let out = "";
    socket.on("data", (c) => {
      out += c.toString();
      if (/^220/.test(out) && !out.includes("EHLO")) socket.write("EHLO t\r\n");
      if (/250 HELP/.test(out) && !out.includes("MAIL")) socket.write("MAIL FROM:<a@b.c>\r\n");
      if (/250 2\.1\.0/.test(out) && !out.includes("RCPT")) socket.write("RCPT TO:<x@y.z>\r\n");
      if (/250 2\.1\.5/.test(out) && !out.includes("DATA")) socket.write("DATA\r\n");
      if (/^354/m.test(out)) {
        out += " 354";
        socket.write("Subject: big\r\n\r\n" + "x".repeat(4096) + "\r\n.\r\n");
      }
      if (/552 5\.3\.4/.test(out)) {
        socket.destroy();
        resolve("refused");
      }
    });
    setTimeout(() => resolve("accepted"), 1500);
  });
  try {
    assert.equal(outcome, "refused", "an oversized message must be refused, not stored");
  } finally {
    await server.close();
  }
});

// --- M10 -------------------------------------------------------------------
test("M10: .env is parsed and a real environment wins", () => {
  const { parse, load } = require("../kernel/env");
  const parsed = parse('# comment\nA=1\nB="two words"\nC=\ninvalid line\nD=x=y\n');
  assert.deepEqual(parsed, { A: "1", B: "two words", C: "", D: "x=y" });

  const file = path.join(os.tmpdir(), `pat-env-${Date.now()}`);
  fs.writeFileSync(file, "FROM_FILE=yes\nALREADY=file\n");
  const env = { ALREADY: "process" };
  const result = load({ file, env });
  assert.equal(env.FROM_FILE, "yes", "a file value is applied");
  assert.equal(env.ALREADY, "process", "the real environment wins");
  assert.deepEqual(result.applied, ["FROM_FILE"]);
  fs.unlinkSync(file);
});

test("M10: the server loads .env before it reads configuration", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  const loadAt = src.indexOf('require("./kernel/env").load()');
  const expressAt = src.indexOf('const express = require("express")');
  assert.ok(loadAt > 0 && loadAt < expressAt, "the loader must run before the app is built");
});

// --- H13 -------------------------------------------------------------------
test("H13: a movement must name a warehouse (rule, not just a column)", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "ledger", "posting.js"), "utf8");
  const fn = src.slice(src.indexOf("async function handleStockMovement"), src.indexOf("async function accountCodeFor"));
  assert.match(fn, /requires \$\{field\} \(Debug_1 H13/, "the handler must refuse a movement without a location");
  assert.match(fn, /core\.warehouses WHERE warehouse_id = ANY/, "and the warehouse must exist and be active");
  assert.match(fn, /core\.batches \(item_id, receipt_movement_id, unit_cost, quantity_received, quantity_remaining, received_date, expiry_date, warehouse_id\)/, "a receipt stamps the batch with its location");
});
