// ============================================================================
// Debug_1 wave 4b — the remaining medium findings, each with the property it protects.
//
//   H4  an override is labelled with WHO supplied it (model vs reviewer)
//   M1  every intent the router can return is a key the tool filter knows
//   M2  the envelope carries `raw`, so document search has text to search
//   M4  a legal hold is a flag, and assigning a policy cannot release it
//   M5  a mail message is "processed" only after processing finished
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");
const { classifyIntent } = require("../memory/router");
const { INTENT_TOOLS } = require("../kernel/registry");

const pat = helpers.freshDb();
pat.pragma("foreign_keys = ON");
documents.configure({ pat });
documents.setup({ pat, migrate: true, watch: false });

// --- M1 --------------------------------------------------------------------
test("M1: the router only returns intents the tool filter knows", () => {
  const canReturn = ["document", "purchase_request", "approval", "general", "workflow", "ledger"];
  for (const intent of canReturn) {
    assert.ok(INTENT_TOOLS[intent], `router can return "${intent}" but INTENT_TOOLS has no such key`);
  }
  // the cases that used to fall through to `general` by accident
  assert.equal(classifyIntent("approve the pending object"), "approval");
  assert.equal(classifyIntent("advance the workflow"), "workflow");
  assert.equal(classifyIntent("what is our cash position"), "ledger");
  assert.equal(classifyIntent("hello there"), "general");
});

// --- M2 --------------------------------------------------------------------
test("M2: the envelope carries the raw message for document search", async () => {
  const envelope = await require("../memory/router").route("what does the Acme invoice say", { pat });
  assert.equal(envelope.raw, "what does the Acme invoice say", "searchDocuments() reads envelope.raw");
  assert.ok("entities" in envelope && "intent" in envelope);
});

// --- M4 --------------------------------------------------------------------
test("M4: a legal hold survives a policy assignment", () => {
  const retention = documents.retention;
  pat
    .prepare(
      `INSERT INTO documents (document_id, original_filename, stored_name, mime_type, size_bytes, sha256, doc_type, uploaded_by)
       VALUES ('d-held','invoice.pdf','stored-held.pdf','application/pdf',10,'sha-held','invoice','test')`
    )
    .run();

  const assigned = retention.assign("d-held", { sourceType: "invoice" });
  assert.equal(assigned.policy, "FIN-7Y");
  assert.ok(assigned.retention_until, "a normal document gets a date");

  retention.setHold("d-held", { held: true, reason: "litigation" });
  const row = () => pat.prepare("SELECT legal_hold, retention_until, retention_policy FROM documents WHERE document_id = 'd-held'").get();
  assert.equal(row().legal_hold, 1, "the hold is a flag, not a NULL date");

  // Re-processing re-assigns the policy — and must not release the hold.
  const after = retention.assign("d-held", { sourceType: "invoice" });
  assert.equal(after.held, true);
  assert.equal(after.retention_until, null, "no disposal date while the hold stands");
  assert.equal(row().legal_hold, 1, "the flag is still set after re-assignment");
  assert.equal(retention.canDispose("d-held").allowed, false);
});

// --- H4 --------------------------------------------------------------------
test("H4: an override says who supplied it, and the model is never called a reviewer", () => {
  const assemble = require("../documents/assemble");
  const record = pat.prepare("SELECT * FROM documents WHERE document_id = 'd-held'").get();
  assert.ok(record);
  pat
    .prepare(
      `INSERT INTO document_extractions (extraction_id, document_id, extractor, extractor_version, document_type, payload)
       VALUES ('x-h4','d-held','heuristic-v1','test','supplier_invoice',?)`
    )
    .run(
      JSON.stringify({
        document_type: "supplier_invoice",
        fields: { vendor_name: { value: "Acme Metals" }, invoice_number: { value: "INV-9" }, currency: { value: "USD" } },
        line_items: [],
        classification: { type: "supplier_invoice", confidence: 0.99, scores: {} },
      })
    );

  const model = assemble.assemble("d-held", { overrides: { supplier_tax_id: "US-1" } });
  assert.equal(model.provenance.supplier_tax_id.source, "override(model)");
  assert.match(model.provenance.supplier_tax_id.note, /assistant/);

  const human = assemble.assemble("d-held", { overrides: { supplier_tax_id: "US-1" }, overrideSource: "reviewer" });
  assert.equal(human.provenance.supplier_tax_id.source, "override(reviewer)");
  assert.match(human.provenance.supplier_tax_id.note, /reviewer/);
});

// --- M5 --------------------------------------------------------------------
test("M5: a message with a failing attachment stays unprocessed, so it can be retried", async () => {
  const mail = require("../mail");
  const intake = require("../mail/intake");

  pat.prepare("INSERT OR IGNORE INTO persons (person_id, name, role) VALUES ('p-m5','Sam Okafor','warehouse')").run();
  pat.prepare("UPDATE persons SET email = 'sam.okafor@pat.local' WHERE name = 'Sam Okafor'").run();

  // An attachment the pipeline will refuse (0 bytes is not a PDF).
  const boundary = "x";
  const raw = Buffer.from(
    `From: sam.okafor@pat.local\r\nTo: pat@pat.local\r\nSubject: broken\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n` +
      `--${boundary}\r\nContent-Disposition: attachment; filename="not-a.pdf"\r\nContent-Type: application/pdf\r\n\r\n` +
      `zzz\r\n--${boundary}--\r\n`
  );
  const stored = mail.storeMessage(raw.toString("binary"));
  const result = await intake.processMessage(stored.message_id);
  assert.equal(result.status, "attachment_rejected");
  assert.equal(mail.getMessage(stored.message_id).processed, 0, "a failed attachment must leave the message pending");
  assert.equal(mail.getMessage(stored.message_id).classification, "document", "but what it is has been decided");
});

// --- M3 --------------------------------------------------------------------
test("M3: approving a document action puts its resolved legs into the posting path", () => {
  const pipeline = documents.pipeline;
  // A document + an action whose payload carries an Xdoc with legs.
  pat
    .prepare(
      `INSERT INTO documents (document_id, original_filename, stored_name, mime_type, size_bytes, sha256, doc_type, uploaded_by, status)
       VALUES ('d-m3','inv.pdf','stored-m3.pdf','application/pdf',10,'sha-m3','supplier_invoice','test','validated')`
    )
    .run();
  const actionId = "a-m3";
  pat
    .prepare("INSERT INTO document_actions (action_id, document_id, action_type, payload, status, proposed_by) VALUES (?,?,?,?,?,?)")
    .run(
      actionId,
      "d-m3",
      "record_invoice",
      JSON.stringify({
        rationale: "vendor invoice matches the receipt",
        currency: "USD",
        xdoc: {
          type_code: "ADOC.PUR.INVOICE",
          legs: [
            { side: "debit", account_code: "2100", amount: "100.00" },
            { side: "debit", account_code: "2200", amount: "19.00" },
            { side: "credit", account_code: "2000", amount: "119.00" },
          ],
        },
      }),
      "proposed",
      "Pip"
    );

  const decided = pipeline.decideAction("d-m3", actionId, { decision: "approved", actor: "Priya Nair", note: "checked" });
  assert.equal(decided.status, "approved");
  assert.ok(decided.ledger_proposal?.proposal_id, "the approval created a ledger proposal");

  const stored = require("../ledger/proposals").get(decided.ledger_proposal.proposal_id);
  assert.equal(stored.status, "proposed", "a proposal, not a posting");
  assert.equal(stored.operation.operation_type, "journal_entry");
  assert.equal(stored.operation.source_ref, actionId, "keyed to the action, so it can post at most once");
  const lines = stored.operation.lines;
  assert.equal(lines.length, 3, "the legs the catalog resolved, not a gross total");
  const credit = lines.filter((l) => Number(l.credit) > 0).reduce((s, l) => s + Number(l.credit), 0);
  const debit = lines.filter((l) => Number(l.debit) > 0).reduce((s, l) => s + Number(l.debit), 0);
  assert.equal(credit, debit, "and they balance");
});

test("M3: an action that posts nothing is approved without creating a proposal", () => {
  const pipeline = documents.pipeline;
  pat
    .prepare(
      `INSERT INTO documents (document_id, original_filename, stored_name, mime_type, size_bytes, sha256, doc_type, uploaded_by, status)
       VALUES ('d-m3b','pack.pdf','stored-m3b.pdf','application/pdf',10,'sha-m3b','packing_list','test','validated')`
    )
    .run();
  pat
    .prepare("INSERT INTO document_actions (action_id, document_id, action_type, payload, status, proposed_by) VALUES (?,?,?,?,?,?)")
    .run("a-m3b", "d-m3b", "record_goods_receipt", JSON.stringify({ rationale: "packing only" }), "proposed", "Sam Okafor");
  const decided = pipeline.decideAction("d-m3b", "a-m3b", { decision: "approved", actor: "Priya Nair", note: "" });
  assert.equal(decided.status, "approved");
  assert.equal(decided.ledger_proposal.skipped, true);
});
