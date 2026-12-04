// ============================================================================
// Artifact-to-job reconciler.
//
// The window this closes, measured rather than assumed:
//
//   pipeline.js: store.writeImmutable(claims.json)  ->  SQLite document_artifacts row  ->  async INSERT into
//   platform.event_outbox. The first two are one store, the third is another. There is no transaction across
//   them, and the third is asynchronous, so a crash (or a fast exit) leaves a durable artifact with no job.
//
// The reconciler re-notifies those artifacts through the *existing* job creation convention: the same topic, the
// same idempotency key, the same UNIQUE (topic, idempotency_key). That is what makes it safe to run repeatedly,
// concurrently, and after jobs have completed or permanently failed — a job that exists stays as it is, whatever
// state it is in. Nothing here resets a failed job or creates automatic retries.
//
// Scope: a document row carries no tenant or organisation (measured: `documents` has no such column), so this
// single-tenant deployment routes every document to the organisation configured for the deployment, validated
// against platform.organisation before anything is written. Per-document organisation routing is NOT supported —
// it would need a document -> organisation column and a policy decision about who may set it.
// ============================================================================

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const TOPIC = "rag.index.document";

/** Canonical JSON identical to documents/claims.js, so a digest computed here matches the pipeline's. */
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function bundleDigest(bundle) {
  const text = canonicalJson({ document: bundle.document, claims: bundle.claims });
  return crypto.createHash("sha256").update(text).digest("hex");
}

/** The exact idempotency key `jobs::idempotency_key` produces. */
function idempotencyKey(documentId, revision, digest) {
  const rev = revision && String(revision).length ? revision : "none";
  return `index:${documentId}:${rev}:${String(digest).slice(0, 32)}`;
}

/** Document states whose artifacts are eligible. A failed conversion is not a converted document. */
const ELIGIBLE_STATUSES = new Set(["converted", "needs_review", "validated"]);

function settings(env = process.env) {
  const tenant = env.PAT_TENANT_ID || null;
  const organisation = env.PAT_ORGANISATION_ID || null;
  const seconds = Number(env.PAT_INDEX_RECONCILE_SECS ?? 60);
  const batch = Number(env.PAT_INDEX_RECONCILE_BATCH ?? 50);
  return {
    tenant,
    organisation,
    intervalMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0,
    batch: Number.isFinite(batch) && batch > 0 ? Math.min(batch, 500) : 50,
  };
}

/**
 * Candidates read from the existing artifact registry (no parallel registry, no filesystem crawl): the claims
 * bundle is an 'extraction' artifact with a claims.json path, owned by an eligible document.
 */
function candidates(db, limit) {
  return db()
    .prepare(
      `SELECT a.document_id, a.relative_path, d.status, d.sha256
         FROM document_artifacts a
         JOIN documents d ON d.document_id = a.document_id
        WHERE a.kind = 'extraction'
          AND a.relative_path LIKE '%/claims.json'
        ORDER BY d.created_at DESC
        LIMIT ?`
    )
    .all(limit);
}

/**
 * One reconciliation pass.
 *
 * @returns {{examined:number, eligible:number, invalid:number, existing:number, created:number,
 *            skippedStatus:number, scopeFailures:number, storageErrors:number, databaseErrors:number,
 *            durationMs:number}}
 */
async function reconcileOnce({ db, client, documentsRoot, batch = 50, log = () => {} } = {}) {
  const started = Date.now();
  const report = {
    examined: 0, eligible: 0, invalid: 0, existing: 0, created: 0,
    skippedStatus: 0, scopeFailures: 0, storageErrors: 0, databaseErrors: 0, durationMs: 0,
  };

  const scope = settings();
  if (!scope.tenant || !scope.organisation) {
    // No scope configured is not a transient condition: never guess one.
    report.scopeFailures += 1;
    report.durationMs = Date.now() - started;
    return report;
  }

  // Declare the scope before reading anything: the RLS policies key off patia.tenant_id / patia.organisation_id, so
  // an unscoped read of platform.organisation returns nothing even when the row exists. `set_config(..., true)` is
  // the parameterised `SET LOCAL`, and it is scoped to a transaction so a pooled connection cannot carry it away.
  const declareScope = async () => {
    await client.query("SELECT set_config('patia.tenant_id', $1, true), set_config('patia.organisation_id', $2, true)", [
      scope.tenant,
      scope.organisation,
    ]);
  };

  await client.query("BEGIN");
  let inTransaction = true;
  const commit = async () => {
    if (inTransaction) {
      inTransaction = false;
      await client.query("COMMIT");
    }
  };
  try {
    await declareScope();
    // The organisation must exist for the configured tenant, or every job would be written into a scope that
    // cannot own it. Checked once per pass, not per artifact.
    const org = await client.query(
      "SELECT 1 FROM platform.organisation WHERE organisation_id = $1 AND tenant_id = $2",
      [scope.organisation, scope.tenant]
    );
    if (org.rowCount === 0) {
      report.scopeFailures += 1;
      await commit();
      report.durationMs = Date.now() - started;
      return report;
    }
    await commit();
  } catch (err) {
    inTransaction = false;
    await client.query("ROLLBACK").catch(() => {});
    report.databaseErrors += 1;
    report.durationMs = Date.now() - started;
    log(`scope declaration failed: ${err.code || err.message}`);
    return report;
  }

  for (const row of candidates(db, batch)) {
    report.examined += 1;
    if (!ELIGIBLE_STATUSES.has(row.status)) {
      report.skippedStatus += 1;
      continue;
    }
    const file = path.join(documentsRoot, row.relative_path);
    let bundle;
    try {
      bundle = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      // A durable-but-unreadable artifact is a data problem, not a reason to stop the pass.
      report.storageErrors += 1;
      log(`unreadable artifact for ${row.document_id}: ${err.code || err.message}`);
      continue;
    }
    // Verify the artifact is the one the pipeline produced before proposing a job for it.
    const digest = bundleDigest(bundle);
    if (!bundle.content_sha256 || digest !== bundle.content_sha256 || bundle.document?.document_id !== row.document_id) {
      report.invalid += 1;
      log(`artifact for ${row.document_id} failed digest/identity verification`);
      continue;
    }
    report.eligible += 1;

    const key = idempotencyKey(bundle.document.document_id, bundle.document.revision, digest);
    try {
      await client.query("BEGIN");
      await declareScope();
      const existing = await client.query(
        "SELECT state FROM platform.event_outbox WHERE topic = $1 AND idempotency_key = $2",
        [TOPIC, key]
      );
      if (existing.rowCount > 0) {
        // Completed, failed, abandoned or in flight: all are "the job exists". Reconciliation never resets one.
        await client.query("COMMIT");
        report.existing += 1;
        continue;
      }
      const inserted = await client.query(
        `INSERT INTO platform.event_outbox (tenant_id, organisation_id, topic, payload, idempotency_key)
         VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (topic, idempotency_key) DO NOTHING`,
        [
          scope.tenant,
          scope.organisation,
          TOPIC,
          JSON.stringify({
            document_id: bundle.document.document_id,
            revision: bundle.document.revision || null,
            claims_artifact: row.relative_path,
            claims_digest: digest,
            processing_version: 1,
          }),
          key,
        ]
      );
      // `ON CONFLICT DO NOTHING` is why two reconcilers discovering the same orphan cannot create two jobs.
      await client.query("COMMIT");
      if (inserted.rowCount === 1) report.created += 1;
      else report.existing += 1;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      // A permission refusal is not a data problem and will not fix itself: count it separately so it is visible.
      if (err.code === "42501" || String(err.code || "").startsWith("425")) report.scopeFailures += 1;
      else report.databaseErrors += 1;
      log(`could not create a job for ${row.document_id}: ${err.code || "error"}`);
    }
  }

  report.durationMs = Date.now() - started;
  return report;
}

module.exports = { reconcileOnce, candidates, idempotencyKey, bundleDigest, canonicalJson, settings, TOPIC, ELIGIBLE_STATUSES };

// Standalone use: `node documents/index-reconcile.js --once` (an operator or a CI harness).
if (require.main === module) {
  (async () => {
    const { db, pg } = require("./config");
    const client = pg();
    const root = process.env.PAT_DOCUMENTS_ROOT || path.join(__dirname, "..", "var", "documents");
    const report = await reconcileOnce({ db, client, documentsRoot: root, batch: settings().batch, log: console.error });
    console.log(JSON.stringify(report));
    await client.end?.();
  })().catch((err) => {
    console.error("reconcile failed:", err.message);
    process.exit(1);
  });
}
