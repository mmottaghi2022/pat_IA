// ============================================================================
// Append-only, hash-chained audit trail for document lifecycle events.
//
// Same convention as ledger events, approvals and pat_traces: never UPDATE or
// DELETE, and link each row to the previous hash so tampering is detectable.
//
// Events: upload | quarantine | scan | conversion_started | conversion_completed
//         | conversion_failed | extraction | validation | review_opened
//         | review_resolved | approval | action_proposed | action_decided
// ============================================================================

const crypto = require("crypto");
const { db } = require("./config");

const chainHash = (prevHash, payload) =>
  crypto.createHash("sha256").update((prevHash || "") + JSON.stringify(payload)).digest("hex");

function append(documentId, event, { actor = "system", detail = null } = {}) {
  const pat = db();
  const prev = pat
    .prepare("SELECT hash FROM document_audit ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get();
  const createdAt = new Date().toISOString();
  const payload = { document_id: documentId || null, event, actor, detail, created_at: createdAt };

  pat
    .prepare(
      `INSERT INTO document_audit (audit_id, document_id, event, actor, detail, prev_hash, hash, created_at)
       VALUES (?,?,?,?,?,?,?,?)`
    )
    .run(
      crypto.randomUUID(),
      documentId || null,
      event,
      actor,
      detail == null ? null : JSON.stringify(detail),
      prev ? prev.hash : null,
      chainHash(prev ? prev.hash : null, payload),
      createdAt
    );
}

function forDocument(documentId, limit = 200) {
  return db()
    .prepare("SELECT audit_id, event, actor, detail, prev_hash, hash, created_at FROM document_audit WHERE document_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?")
    .all(documentId, limit)
    .map((r) => ({ ...r, detail: r.detail ? safeJson(r.detail) : null }));
}

/** Verify the chain end-to-end. Returns {ok, brokenAt}. */
function verifyChain() {
  const rows = db()
    .prepare("SELECT audit_id, document_id, event, actor, detail, prev_hash, hash, created_at FROM document_audit ORDER BY created_at ASC, rowid ASC")
    .all();
  let prev = null;
  for (const r of rows) {
    const expected = chainHash(prev, {
      document_id: r.document_id,
      event: r.event,
      actor: r.actor,
      detail: r.detail ? safeJson(r.detail) : null,
      created_at: r.created_at,
    });
    if (r.prev_hash !== prev || r.hash !== expected) return { ok: false, brokenAt: r.audit_id };
    prev = r.hash;
  }
  return { ok: true, count: rows.length };
}

function safeJson(s) {
  try {
    return JSON.parse(s);
  } catch (_) {
    return s;
  }
}

module.exports = { append, forDocument, verifyChain, chainHash };
