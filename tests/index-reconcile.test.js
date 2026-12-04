// ============================================================================
// tests/index-reconcile.test.js — the artifact->job window, closed and verified.
//
// Real PostgreSQL (PAT_TEST_PG) + a real SQLite workflow database + real files on disk: the reconciler's whole
// job is to notice that one of those three stores has something the others do not, so mocking any of them would
// test the mock.
// ============================================================================
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DSN = process.env.PAT_TEST_PG;
const ADMIN = process.env.PAT_TEST_PG_ADMIN || (DSN ? DSN.replace("://pat_app@", "://pat@") : null);

const TENANT = "11111111-1111-1111-1111-111111111111";
const ORG = "aaaaaaaa-0000-0000-0000-00000000000a";
const ORG_B = "bbbbbbbb-0000-0000-0000-00000000000b";

const skip = DSN ? false : "PAT_TEST_PG not set";

function pg(mod) {
  return require(mod);
}

async function adminClient() {
  const { Client } = pg("pg");
  const c = new Client({ connectionString: ADMIN });
  await c.connect();
  return c;
}

async function appClient() {
  const { Client } = pg("pg");
  const c = new Client({ connectionString: DSN });
  await c.connect();
  return c;
}

/** A minimal SQLite workflow db with the two tables the reconciler reads. */
function workflowDb(dir) {
  const Database = pg("better-sqlite3");
  const db = new Database(path.join(dir, "pat.db"));
  db.exec(`
    CREATE TABLE documents (document_id TEXT PRIMARY KEY, status TEXT NOT NULL, sha256 TEXT,
                            created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE document_artifacts (artifact_id TEXT PRIMARY KEY, document_id TEXT NOT NULL, kind TEXT NOT NULL,
                                     relative_path TEXT NOT NULL, sha256 TEXT, bytes INTEGER,
                                     UNIQUE(document_id, kind, relative_path));
  `);
  return db;
}

function bundleFor(documentId, revision, extra = {}) {
  const claimsLib = require("../documents/claims.js");
  const claim = {
    document_id: documentId,
    revision,
    supersedes: null,
    page: 1,
    self_ref: "#/texts/1",
    subject: `invoice:${documentId}`,
    field: "total",
    kind: "money",
    value: "999",
    currency: "USD",
    unit: null,
    effective_from: null,
    effective_to: null,
    source_text: "Total: 999.00 USD",
    method: "heuristic-v1",
    status: "extracted",
    reason: null,
  };
  const bundle = {
    bundle_version: 1,
    tenant_id: TENANT,
    organisation_id: ORG,
    document: {
      document_id: documentId,
      revision,
      supersedes: null,
      sha256: null,
      effective_from: null,
      effective_to: null,
      extraction_method: "heuristic-v1",
    },
    claims: [claim],
    skipped: [],
  };
  bundle.content_sha256 = claimsLib.canonicalJson
    ? require("node:crypto").createHash("sha256").update(claimsLib.canonicalJson({ document: bundle.document, claims: bundle.claims })).digest("hex")
    : null;
  return { ...bundle, ...extra };
}

function writeBundle(root, documentId, bundle) {
  const dir = path.join(root, documentId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "claims.json"), JSON.stringify(bundle));
  return `${documentId}/claims.json`;
}

async function withSetup(fn) {
  const admin = await adminClient();
  const client = await appClient();
  await admin.query("DELETE FROM platform.event_outbox");
  // One statement per call: the `pg` driver rejects multiple commands in a prepared statement (42601).
  await admin.query("INSERT INTO platform.tenant (tenant_id,name) VALUES ($1,'recon') ON CONFLICT DO NOTHING", [TENANT]);
  await admin.query(
    "INSERT INTO platform.organisation (organisation_id,tenant_id,name) VALUES ($1,$2,'A'),($3,$2,'B') ON CONFLICT DO NOTHING",
    [ORG, TENANT, ORG_B]
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recon-"));
  const db = workflowDb(dir);
  const root = path.join(dir, "documents");
  fs.mkdirSync(root, { recursive: true });
  try {
    // `client` is owned here so a failing assertion can never leave a socket open and hang the runner —
    // which is exactly what happened the first time this suite ran.
    await fn({ admin, db: () => db, sqlite: db, root, dir, client });
  } finally {
    await admin.query("DELETE FROM platform.event_outbox").catch(() => {});
    await client.end().catch(() => {});
    await admin.end().catch(() => {});
  }
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

function reconModules(env = {}) {
  // The module reads settings from the environment; set it before first require of config-dependent paths.
  Object.assign(process.env, { PAT_TENANT_ID: TENANT, PAT_ORGANISATION_ID: ORG, ...env });
  return require("../documents/index-reconcile.js");
}

const ORIGINAL_ENV = { ...process.env };
test.beforeEach(() => {
  Object.assign(process.env, { PAT_TENANT_ID: TENANT, PAT_ORGANISATION_ID: ORG });
});
test.after(() => {
  process.env = ORIGINAL_ENV;
});

test("an artifact with no job gets exactly one job", { skip }, async () => {
  await withSetup(async ({ db, sqlite, root, client, admin }) => {
    const recon = reconModules();
    const bundle = bundleFor("doc-orphan.pdf", "r1");
    const rel = writeBundle(root, "doc-orphan.pdf", bundle);
    sqlite.prepare("INSERT INTO documents (document_id,status) VALUES (?,?)").run("doc-orphan.pdf", "converted");
    sqlite.prepare("INSERT INTO document_artifacts (artifact_id,document_id,kind,relative_path) VALUES (?,?,?,?)")
      .run("a1", "doc-orphan.pdf", "extraction", rel);

    const first = await recon.reconcileOnce({ db, client, documentsRoot: root });
    assert.equal(first.examined, 1);
    assert.equal(first.eligible, 1);
    assert.equal(first.created, 1, "the orphan was discovered and given a job");

    // Running again (or by another process) must not create a second one.
    const second = await recon.reconcileOnce({ db, client, documentsRoot: root });
    assert.equal(second.created, 0);
    assert.equal(second.existing, 1);

    // The worker's own scoped read must also see it: prove the row is visible *inside* a declared scope, and that
    // the same client outside a scope sees nothing (the policy doing its job, not a bug).
    const unscoped = await client.query("SELECT count(*)::int AS n FROM platform.event_outbox");
    assert.equal(unscoped.rows[0].n, 0, "an unscoped app read must see no jobs");
    await client.query("BEGIN");
    await client.query("SELECT set_config('patia.tenant_id',$1,true), set_config('patia.organisation_id',$2,true)", [TENANT, ORG]);
    const scoped = await client.query("SELECT count(*)::int AS n FROM platform.event_outbox");
    await client.query("COMMIT");
    assert.equal(scoped.rows[0].n, 1);

    const rows = await admin.query("SELECT count(*)::int AS n FROM platform.event_outbox");
    assert.equal(rows.rows[0].n, 1);
    const payload = await admin.query("SELECT payload, idempotency_key FROM platform.event_outbox");
    assert.equal(payload.rows[0].payload.document_id, "doc-orphan.pdf");
    assert.equal(payload.rows[0].payload.claims_digest, bundle.content_sha256);
    assert.match(payload.rows[0].idempotency_key, /^index:doc-orphan\.pdf:r1:/);
  });
});

test("a failed conversion is not treated as a converted document", { skip }, async () => {
  await withSetup(async ({ db, sqlite, root, client, admin }) => {
    const recon = reconModules();
    const rel = writeBundle(root, "doc-failed.pdf", bundleFor("doc-failed.pdf", "r1"));
    sqlite.prepare("INSERT INTO documents (document_id,status) VALUES (?,?)").run("doc-failed.pdf", "failed");
    sqlite.prepare("INSERT INTO document_artifacts (artifact_id,document_id,kind,relative_path) VALUES (?,?,?,?)")
      .run("a2", "doc-failed.pdf", "extraction", rel);
    const report = await recon.reconcileOnce({ db, client, documentsRoot: root });
    assert.equal(report.skippedStatus, 1);
    assert.equal(report.created, 0, "a failed conversion must not become an indexing job");
  });
});

test("a tampered artifact is refused rather than indexed", { skip }, async () => {
  await withSetup(async ({ db, sqlite, root, client, admin }) => {
    const recon = reconModules();
    const bundle = bundleFor("doc-tampered.pdf", "r1");
    bundle.claims[0].value = "1"; // digest no longer matches content_sha256
    const rel = writeBundle(root, "doc-tampered.pdf", bundle);
    sqlite.prepare("INSERT INTO documents (document_id,status) VALUES (?,?)").run("doc-tampered.pdf", "converted");
    sqlite.prepare("INSERT INTO document_artifacts (artifact_id,document_id,kind,relative_path) VALUES (?,?,?,?)")
      .run("a3", "doc-tampered.pdf", "extraction", rel);
    const report = await recon.reconcileOnce({ db, client, documentsRoot: root });
    assert.equal(report.invalid, 1);
    assert.equal(report.created, 0);
  });
});

test("a completed job is not recreated, and a permanently failed one is not reset", { skip }, async () => {
  await withSetup(async ({ db, sqlite, root, client, admin }) => {
    const recon = reconModules();
    const bundle = bundleFor("doc-done.pdf", "r1");
    const rel = writeBundle(root, "doc-done.pdf", bundle);
    sqlite.prepare("INSERT INTO documents (document_id,status) VALUES (?,?)").run("doc-done.pdf", "validated");
    sqlite.prepare("INSERT INTO document_artifacts (artifact_id,document_id,kind,relative_path) VALUES (?,?,?,?)")
      .run("a4", "doc-done.pdf", "extraction", rel);
    await recon.reconcileOnce({ db, client, documentsRoot: root });

    // Simulate completion, then re-run reconciliation: the artifact still exists, the job must not return.
    await admin.query("UPDATE platform.event_outbox SET state='delivered', delivered_at=now()");
    const afterDone = await recon.reconcileOnce({ db, client, documentsRoot: root });
    assert.equal(afterDone.created, 0);
    assert.equal(afterDone.existing, 1);

    // A permanently failed job is preserved as failed: reconciliation is not an automatic retry mechanism.
    await admin.query("UPDATE platform.event_outbox SET state='abandoned', error_class='permanent', last_error='bad digest'");
    const afterFailed = await recon.reconcileOnce({ db, client, documentsRoot: root });
    assert.equal(afterFailed.created, 0);
    const state = await admin.query("SELECT state, error_class FROM platform.event_outbox");
    assert.equal(state.rows[0].state, "abandoned", "reconciliation must not reset a permanent failure");
    assert.equal(state.rows[0].error_class, "permanent");
  });
});

test("two reconcilers discovering the same orphan create one job", { skip }, async () => {
  await withSetup(async ({ db, sqlite, root, client, admin }) => {
    const recon = reconModules();
    const a = client;
    void a;
    const b = await appClient();
    const rel = writeBundle(root, "doc-race.pdf", bundleFor("doc-race.pdf", "r1"));
    sqlite.prepare("INSERT INTO documents (document_id,status) VALUES (?,?)").run("doc-race.pdf", "converted");
    sqlite.prepare("INSERT INTO document_artifacts (artifact_id,document_id,kind,relative_path) VALUES (?,?,?,?)")
      .run("a5", "doc-race.pdf", "extraction", rel);
    const [ra, rb] = await Promise.all([
      recon.reconcileOnce({ db, client: a, documentsRoot: root }),
      recon.reconcileOnce({ db, client: b, documentsRoot: root }),
    ]);
    assert.equal(ra.created + rb.created, 1, "the unique constraint decides, not the application");
    const rows = await admin.query("SELECT count(*)::int AS n FROM platform.event_outbox");
    assert.equal(rows.rows[0].n, 1);
    await b.end().catch(() => {});
  });
});

test("without a configured scope nothing is created and the failure is reported", { skip }, async () => {
  await withSetup(async ({ db, sqlite, root, client, admin }) => {
    delete process.env.PAT_ORGANISATION_ID;
    const recon = require("../documents/index-reconcile.js");
    const rel = writeBundle(root, "doc-noscope.pdf", bundleFor("doc-noscope.pdf", "r1"));
    sqlite.prepare("INSERT INTO documents (document_id,status) VALUES (?,?)").run("doc-noscope.pdf", "converted");
    sqlite.prepare("INSERT INTO document_artifacts (artifact_id,document_id,kind,relative_path) VALUES (?,?,?,?)")
      .run("a6", "doc-noscope.pdf", "extraction", rel);
    const report = await recon.reconcileOnce({ db, client, documentsRoot: root });
    assert.equal(report.scopeFailures, 1);
    assert.equal(report.created, 0, "scope is never guessed");
    process.env.PAT_ORGANISATION_ID = ORG;
  });
});

test("an organisation that does not belong to the tenant is a scope failure", { skip }, async () => {
  await withSetup(async ({ db, sqlite, root, client, admin }) => {
    process.env.PAT_ORGANISATION_ID = "cccccccc-0000-0000-0000-00000000000c";
    const recon = require("../documents/index-reconcile.js");
    const rel = writeBundle(root, "doc-badorg.pdf", bundleFor("doc-badorg.pdf", "r1"));
    sqlite.prepare("INSERT INTO documents (document_id,status) VALUES (?,?)").run("doc-badorg.pdf", "converted");
    sqlite.prepare("INSERT INTO document_artifacts (artifact_id,document_id,kind,relative_path) VALUES (?,?,?,?)")
      .run("a7", "doc-badorg.pdf", "extraction", rel);
    const report = await recon.reconcileOnce({ db, client, documentsRoot: root });
    assert.equal(report.scopeFailures, 1);
    assert.equal(report.created, 0);
    process.env.PAT_ORGANISATION_ID = ORG;
  });
});

test("the idempotency key matches the worker's convention exactly", () => {
  const recon = require("../documents/index-reconcile.js");
  const digest = "a".repeat(64);
  // Must be byte-identical to jobs::idempotency_key so producer, reconciler and worker agree. Otherwise the same
  // artifact would produce two logical jobs.
  assert.equal(recon.idempotencyKey("d", "r1", digest), `index:d:r1:${"a".repeat(32)}`);
  assert.equal(recon.idempotencyKey("d", null, digest), `index:d:none:${"a".repeat(32)}`);
  assert.equal(recon.idempotencyKey("d", "", digest), `index:d:none:${"a".repeat(32)}`);
});
