// ============================================================================
// M6 — retention, immutability and the audit export (registry Layer 6).
//
// The tests that matter here are the REFUSALS. A retention feature that only
// reports is a report; the control is that the database will not let you change
// or delete evidence, and that an export hash proves what was handed over.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const helpers = require("./helpers");
const ROOT = helpers.setupEnv();

const documents = require("../documents");
const retention = documents.retention;
const auditfile = documents.auditfile;
const { db } = documents;

const pat = helpers.freshDb();
pat.pragma("foreign_keys = ON");
documents.setup({ pat, migrate: true, watch: false });

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

/** Insert a document row directly (no conversion needed for retention tests). */
function makeDoc({ id = crypto.randomUUID(), created = "2026-03-04", type = "invoice", status = "needs_review" } = {}) {
  db()
    .prepare(
      `INSERT INTO documents (document_id, status, original_filename, stored_name, mime_type, size_bytes, sha256, doc_type, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`
    )
    .run(id, status, `${id}.pdf`, `${id}-rand.pdf`, "application/pdf", 100, sha(id), type, `${created} 10:00:00`);
  return id;
}

// --- policies ---------------------------------------------------------------
test("retention defaults come from the registry's retention column", () => {
  const p = retention.policies();
  assert.equal(p.length, 3);
  const byKey = Object.fromEntries(p.map((x) => [x.policy_key, x]));
  assert.equal(byKey["FIN-7Y"].years, 7, "books: 6-10y, we hold the upper end");
  assert.equal(byKey["STAT-10Y"].years, 10);
  assert.equal(byKey["PERM"].years, null, "contracts are permanent");
  for (const policy of p) assert.ok(policy.legal_basis.length > 10, `${policy.policy_key} has no legal basis`);
});

test("a source type maps to its class, and an unknown type gets the longest finite policy", () => {
  assert.equal(retention.policyForSourceType("invoice").policy_key, "FIN-7Y");
  assert.equal(retention.policyForSourceType("bank_statement").policy_key, "FIN-7Y");
  assert.equal(retention.policyForSourceType("contract").policy_key, "PERM");
  assert.equal(retention.policyForSourceType("report").policy_key, "STAT-10Y");
  assert.equal(retention.policyForSourceType("something-new").policy_key, "FIN-7Y", "fail safe: longer, never shorter");
});

test("assigning retention stamps an expiry from the document's date", () => {
  const id = makeDoc({ created: "2026-03-04" });
  const r = retention.assign(id, { sourceType: "invoice" });
  assert.equal(r.policy, "FIN-7Y");
  assert.equal(r.retention_until, "2033-03-04");

  const contract = makeDoc({ type: "contract" });
  const perm = retention.assign(contract, { sourceType: "contract" });
  assert.equal(perm.policy, "PERM");
  assert.equal(perm.retention_until, null, "permanent means no expiry date at all");
});

test("re-assigning is idempotent and a legal hold removes the expiry", () => {
  const id = makeDoc();
  const first = retention.assign(id, { sourceType: "invoice" });
  const second = retention.assign(id, { sourceType: "invoice" });
  assert.deepEqual(second, first);

  retention.setHold(id, { held: true, reason: "litigation" });
  assert.equal(retention.canDispose(id, { asOf: "2099-01-01" }).reason, "permanent retention (or legal hold)");

  retention.setHold(id, { held: false });
  assert.equal(db().prepare("SELECT retention_until FROM documents WHERE document_id = ?").get(id).retention_until, first.retention_until);
});

// --- the refusals -----------------------------------------------------------
test("evidence columns cannot be updated, whatever the code tries", () => {
  const id = makeDoc();
  for (const [col, value] of [["sha256", sha("tampered")], ["size_bytes", 999], ["stored_name", "other.pdf"], ["original_filename", "x.pdf"], ["mime_type", "text/plain"]]) {
    assert.throws(
      () => db().prepare(`UPDATE documents SET ${col} = ? WHERE document_id = ?`).run(value, id),
      /immutable/,
      `${col} update should be refused`
    );
  }
});

test("processing metadata still moves — status is a fact about the document, not the document", () => {
  const id = makeDoc({ status: "queued" });
  assert.doesNotThrow(() => db().prepare("UPDATE documents SET status = 'needs_review', page_count = 2 WHERE document_id = ?").run(id));
  assert.equal(db().prepare("SELECT status FROM documents WHERE document_id = ?").get(id).status, "needs_review");
});

test("a document can never be deleted", () => {
  const id = makeDoc();
  assert.throws(() => db().prepare("DELETE FROM documents WHERE document_id = ?").run(id), /never deleted/);
});

test("the audit chain is append-only", () => {
  documents.audit.append(makeDoc(), "test_event", { actor: "test", detail: { a: 1 } });
  assert.throws(() => db().prepare("UPDATE document_audit SET actor = 'someone'").run(), /append-only/);
  assert.throws(() => db().prepare("DELETE FROM document_audit").run(), /append-only/);
});

test("disposal is never automatic, even after expiry", () => {
  const id = makeDoc({ created: "2010-01-01" });
  retention.assign(id, { sourceType: "invoice" });
  const verdict = retention.canDispose(id, { asOf: "2026-03-31" });
  assert.equal(verdict.allowed, false);
  assert.match(verdict.reason, /explicit recorded decision/);
});

// --- status -----------------------------------------------------------------
test("retention status reports unassigned, permanent and expiring documents", () => {
  const unassigned = makeDoc();
  const permanent = makeDoc({ type: "contract" });
  retention.assign(permanent, { sourceType: "contract" });
  const expiring = makeDoc({ created: "2019-06-01" });
  retention.assign(expiring, { sourceType: "invoice" });

  const s = retention.status({ asOf: "2026-03-31" });
  assert.ok(s.total >= 3);
  assert.ok(s.unassigned >= 1, "a document without a policy is visible, not assumed compliant");
  assert.ok(s.expired >= 1, "2019 + 7y expires in 2026");
  const perm = s.byPolicy.find((p) => p.policy === "PERM");
  assert.ok(perm && perm.permanent >= 1);
  void unassigned;
});

// --- audit export -----------------------------------------------------------
test("the audit export is deterministic and self-verifying", () => {
  makeDoc({ created: "2026-03-05" });
  makeDoc({ created: "2026-03-06" });

  const a = auditfile.build({ periodStart: "2026-03-01", periodEnd: "2026-03-31" });
  const b = auditfile.build({ periodStart: "2026-03-01", periodEnd: "2026-03-31" });
  assert.equal(a.sha256, b.sha256, "same data must produce the same hash");
  assert.ok(a.record_count >= 2);

  const ok = auditfile.verify({ text: a.text, expectedHash: a.sha256 });
  assert.equal(ok.ok, true, JSON.stringify(ok));

  // Any edit to the artefact is detectable.
  const tampered = a.text.replace('"size_bytes":100', '"size_bytes":101');
  const bad = auditfile.verify({ text: tampered, expectedHash: a.sha256 });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /hash mismatch/);
});

test("the export carries what an auditor needs, not just what we stored", () => {
  const e = auditfile.build({ periodStart: "2026-03-01", periodEnd: "2026-03-31" });
  assert.ok(e.body.documents.length >= 2);
  assert.ok(e.body.audit.every((a) => "prev_hash" in a && "hash" in a), "audit rows keep their chain");
  assert.ok(e.body.xdoc_catalog.length >= 53, "catalog snapshot");
  assert.ok(e.body.registry_coverage.length >= 90, "registry coverage snapshot");
  assert.equal(e.body.version, auditfile.EXPORT_VERSION);
  assert.ok(e.body.documents.every((d) => "retention_policy" in d));
});

test("a saved export can be re-verified from disk", () => {
  const e = auditfile.build({ periodStart: "2026-03-01", periodEnd: "2026-03-31" });
  const saved = auditfile.save(e, { periodEnd: "2026-03-31" });
  assert.ok(saved.path.startsWith("exports/"));
  assert.equal(saved.sha256, e.sha256);

  const all = auditfile.verifyAll();
  assert.equal(all.checked, 1);
  assert.deepEqual(all.failures, []);

  // The export is written 0440 — the first line of defence is that you cannot
  // simply edit it. Simulate an actor who can chmod it: the HASH must still catch
  // the change, because the hash is the artefact's identity.
  const abs = path.join(ROOT.documentsRoot, saved.path);
  assert.equal(fs.statSync(abs).mode & 0o222, 0, "export must be written read-only");
  fs.chmodSync(abs, 0o640);
  fs.writeFileSync(abs, fs.readFileSync(abs, "utf8").replace('"size_bytes":100', '"size_bytes":101'));
  const after = auditfile.verifyAll();
  assert.equal(after.failures.length, 1);
  assert.match(after.failures[0].reason, /hash mismatch|does not match the filename/);
});

// --- tools ------------------------------------------------------------------
test("export_audit_file and get_retention_status answer through the kernel", async () => {
  const tools = documents.tools;
  const exp = await tools.run("export_audit_file", { period_start: "2026-03-01", period_end: "2026-03-31", persist: false });
  assert.equal(exp.success, true, JSON.stringify(exp));
  assert.equal(exp.verified, true);
  assert.match(exp.sha256, /^[0-9a-f]{64}$/);
  assert.ok(exp.record_count >= 2);

  const bad = await tools.run("export_audit_file", { period_start: "2026-03-01" });
  assert.equal(bad.success, false, "a half-specified period is refused");

  const status = await tools.run("get_retention_status", {});
  assert.equal(status.success, true);
  assert.ok(status.policies.length === 3);
  assert.match(status.note, /never deleted/);
});
