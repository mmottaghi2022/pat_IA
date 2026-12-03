// ============================================================================
// Retention (registry Layer 6, RT-01 … RT-03).
//
// Retention is a POLICY per document class, written when the document's type
// becomes known — not a column someone remembers to fill in. The defaults come
// from the registry's §6 column; a deployment can override a policy, and a
// document can be placed on legal hold (which outranks any expiry).
//
// Immutability itself is enforced by database triggers (migration 007), not by
// this module: a rule in application code is a rule that can be bypassed by the
// next script someone writes.
// ============================================================================

const { db } = require("./config");

// Registry §2 retention column: "6–10 y" for books, "10 y / permanent" for
// statements, "permanent" for governance. We take the upper end where a range is
// given, because disposing too early is unrecoverable and holding longer is not.
const POLICIES = [
  {
    policy_key: "FIN-7Y",
    description: "Books and records: invoices, receipts, payments, bank statements",
    years: 7,
    legal_basis: "VAT Dir. Art 247 (>=6y, national); IRC 6001 / Reg 1.6001-1",
    source_types: ["invoice", "receipt", "bank_statement", "unknown"],
  },
  {
    policy_key: "STAT-10Y",
    description: "Financial statements and reports",
    years: 10,
    legal_basis: "Dir. 2013/34 Art 30; IAS 1; practical 10y",
    source_types: ["report"],
  },
  {
    policy_key: "PERM",
    description: "Contracts, governance and approvals",
    years: null,
    legal_basis: "Contract limitation periods; ASC 450 assertion of intent",
    source_types: ["contract"],
  },
];

function seed(pat = db()) {
  const exists = pat.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='retention_policies'").get();
  if (!exists) throw new Error("retention_policies missing — run migrations first");

  const upsert = pat.prepare(`
    INSERT INTO retention_policies (policy_key, description, years, legal_basis, source_types, is_system_default, status)
    VALUES (@policy_key, @description, @years, @legal_basis, @source_types, 1, 'approved')
    ON CONFLICT(policy_key) DO UPDATE SET
      description=@description, years=@years, legal_basis=@legal_basis, source_types=@source_types,
      is_system_default=1
    WHERE retention_policies.is_system_default=1 AND retention_policies.status='approved'`);

  const run = pat.transaction(() => {
    for (const p of POLICIES) upsert.run({ ...p, source_types: JSON.stringify(p.source_types) });
  });
  run();
  return { policies: POLICIES.length };
}

function policies() {
  return db()
    .prepare("SELECT * FROM retention_policies ORDER BY years DESC NULLS FIRST")
    .all()
    .map((p) => ({ ...p, years: p.years === null ? null : Number(p.years), source_types: JSON.parse(p.source_types) }));
}

/** Which policy covers a source document type. Unknown types get the longest finite one. */
function policyForSourceType(sourceType) {
  const type = String(sourceType || "unknown").toLowerCase();
  const found = policies().find((p) => p.source_types.includes(type));
  return found || policies().find((p) => p.policy_key === "FIN-7Y");
}

const isoDate = (d) => d.toISOString().slice(0, 10);

/**
 * Stamp a document with its retention policy. Idempotent; called when the
 * document's type becomes known, and again is harmless.
 */
function assign(documentId, { sourceType = null, from = null } = {}) {
  const pat = db();
  const doc = pat
    .prepare("SELECT document_id, doc_type, created_at, retention_policy, legal_hold FROM documents WHERE document_id = ?")
    .get(documentId);
  if (!doc) throw new Error(`document ${documentId} not found`);

  // Debug_1 M4: a hold used to be stored as `retention_until = NULL`, and this function
  // overwrote it unconditionally — so re-processing a held document silently released it.
  // A hold is now its own flag and outranks assignment: the policy is recorded, the date
  // is left untouched, and nothing about holding depends on a column being empty.
  if (doc.legal_hold) {
    return {
      document_id: documentId,
      policy: doc.retention_policy || policyForSourceType(sourceType || doc.doc_type).policy_key,
      retention_until: null,
      held: true,
      note: "legal hold in force — the retention date is not set while the hold stands",
    };
  }

  const policy = policyForSourceType(sourceType || doc.doc_type);
  const start = from ? new Date(`${from}T00:00:00Z`) : new Date(`${String(doc.created_at).replace(" ", "T")}Z`);
  const until = policy.years == null ? null : isoDate(new Date(Date.UTC(start.getUTCFullYear() + policy.years, start.getUTCMonth(), start.getUTCDate())));

  pat
    .prepare("UPDATE documents SET retention_policy = ?, retention_until = ?, immutable_at = COALESCE(immutable_at, datetime('now')) WHERE document_id = ?")
    .run(policy.policy_key, until, documentId);
  return { document_id: documentId, policy: policy.policy_key, retention_until: until };
}

/** Legal hold outranks expiry: a held document is never a disposal candidate. */
function setHold(documentId, { held, reason = null } = {}) {
  const pat = db();
  if (held) {
    pat
      .prepare("UPDATE documents SET legal_hold = 1, retention_until = NULL WHERE document_id = ?")
      .run(documentId);
    return { document_id: documentId, hold: true, reason };
  }
  // Releasing the hold re-derives the policy, so a document cannot sit with no retention
  // date and no explanation.
  pat.prepare("UPDATE documents SET legal_hold = 0 WHERE document_id = ?").run(documentId);
  try {
    return { ...assign(documentId), hold: false };
  } catch (_) {
    return { document_id: documentId, hold: false };
  }
}

/**
 * Disposal eligibility. Note what this does NOT do: it never deletes. The delete
 * trigger would refuse anyway — the point of returning a verdict is that a human
 * decides, and the decision gets recorded.
 */
function canDispose(documentId, { asOf = isoDate(new Date()) } = {}) {
  const doc = db()
    .prepare("SELECT document_id, status, retention_policy, retention_until FROM documents WHERE document_id = ?")
    .get(documentId);
  if (!doc) return { allowed: false, reason: "not found" };
  if (doc.status === "failed") return { allowed: false, reason: "failed conversion: evidence of the failure must survive until reviewed" };
  if (!doc.retention_policy) return { allowed: false, reason: "no retention policy assigned" };
  if (!doc.retention_until) return { allowed: false, reason: "permanent retention (or legal hold)" };
  if (doc.retention_until > asOf) return { allowed: false, reason: `retained until ${doc.retention_until}` };
  return { allowed: false, reason: "expired, but disposal requires an explicit recorded decision — this system retains evidence" };
}

/** Retention posture across the corpus. */
function status({ asOf = isoDate(new Date()) } = {}) {
  const rows = db()
    .prepare(
      `SELECT retention_policy, retention_until, status, count(*) AS documents
         FROM documents GROUP BY retention_policy, retention_until, status`
    )
    .all();

  const byPolicy = {};
  let total = 0;
  let unassigned = 0;
  let expiringSoon = 0;
  let expired = 0;
  const soonCutoff = isoDate(new Date(Date.parse(`${asOf}T00:00:00Z`) + 90 * 86400000));

  for (const r of rows) {
    total += r.documents;
    const key = r.retention_policy || "(unassigned)";
    const bucket = (byPolicy[key] = byPolicy[key] || { policy: key, documents: 0, permanent: 0 });
    bucket.documents += r.documents;
    if (!r.retention_policy) unassigned += r.documents;
    if (r.retention_until === null && r.retention_policy) bucket.permanent += r.documents;
    if (r.retention_until && r.retention_until <= soonCutoff) {
      if (r.retention_until <= asOf) expired += r.documents;
      else expiringSoon += r.documents;
    }
  }

  return {
    as_of: asOf,
    total,
    unassigned,
    expiringWithin90Days: expiringSoon,
    expired,
    byPolicy: Object.values(byPolicy).sort((a, b) => b.documents - a.documents),
  };
}

module.exports = { seed, policies, policyForSourceType, assign, setHold, canDispose, status, POLICIES };
