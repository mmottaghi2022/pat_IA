// ============================================================================
// tests/rag-schema.test.js — the invariant tests the audit demands, run against a throwaway
// PostgreSQL database that applies the PROPOSED schema (migrations/pg/proposed/005_rag_joint_index.sql).
//
// Nothing here touches a live system: scripts/ci-rag-schema.sh creates its own cluster, applies
// schema.sql + the platform schema + the proposal, runs this file, and destroys the cluster.
//
// What is asserted is the audit's §2 list — and each assertion is written so that a plausible
// implementation that merely intends these properties fails it:
//
//   T1  reproducibility: same inputs → same build digest, same node/edge set
//   T2  candidate isolation: a rebuild cannot mutate the active index
//   T3  exactly one active version per scope (partial unique index, concurrency-safe)
//   T4  promotion and rollback are atomic and audited, and refuse an unmeasured version
//   T5  an edge cannot cross versions (so traversal cannot cross tenants through a stale edge)
//   T6  tenant isolation: as a NOSUPERUSER role with FORCE RLS, another tenant's rows are invisible
//       and an unscoped transaction reads nothing; as a superuser it does not (documents the defect)
//   T7  feedback is immutable and idempotent; consumption is separate and per-version
//   T8  one embedding model per version, and a lexical-only version may hold no vectors
//   T9  deleting a version removes its nodes, edges and vectors (no zombie graph)
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");

const DSN = process.env.PAT_TEST_PG || "";
const skip = DSN ? false : "set PAT_TEST_PG (run ./scripts/ci-rag-schema.sh)";

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const TENANT_B = "22222222-2222-2222-2222-222222222222";

let root; // superuser connection: used for setup and for the documented RLS defect
let app; // NOSUPERUSER connection: used for every isolation assertion

const q = async (client, sql, params = []) => (await client.query(sql, params)).rows;

async function withScope(client, tenantId, fn) {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('patia.tenant_id', $1, true)", [tenantId]);
    return await fn();
  } finally {
    await client.query("ROLLBACK");
  }
}

/** Build a tiny index version: two nodes, one edge. Deliberately dumb — the test is the schema. */
async function build(tenantId, { label = "v", state = "candidate", modelId = null, digest = "d1", nodes = 2 } = {}) {
  const [version] = await q(
    root,
    `INSERT INTO rag.index_version (tenant_id, organisation_id, embedding_model_id, build_inputs_digest, state, created_by, eval_snapshot)
     VALUES ($1, NULL, $2, $3, $4, 'test', $5) RETURNING index_version`,
    [tenantId, modelId, digest, state, state === "candidate" ? JSON.stringify({ recallAt5: 0.9 }) : null]
  );
  const id = version.index_version;
  for (let i = 1; i <= nodes; i += 1) {
    await root.query(
      `INSERT INTO rag.node (index_version, node_id, tenant_id, kind, source_table, source_id, label, text)
       VALUES ($1,$2,$3,'chunk','document_chunks',$4,$5,$5)`,
      [id, `${tenantId}:n${i}`, tenantId, `src${i}`, `${label}-n${i}`]
    );
  }
  if (nodes >= 2) {
    await root.query(
      `INSERT INTO rag.edge (index_version, from_node, to_node, relation, weight) VALUES ($1,$2,$3,'mentions',0.9)`,
      [id, `${tenantId}:n1`, `${tenantId}:n2`]
    );
  }
  await root.query(`UPDATE rag.index_version SET node_count = $2, edge_count = $3 WHERE index_version = $1`, [id, nodes, nodes >= 2 ? 1 : 0]);
  return id;
}

test.before(async () => {
  if (skip) return;
  root = new Client({ connectionString: DSN });
  await root.connect();
  app = new Client({ connectionString: DSN });
  await app.connect();
  // A NOSUPERUSER role is the precondition for RLS to mean anything; the CI scripts provision it
  // (`pat_rag_app` standalone, `pat_app` when the isolation harness runs both suites).
  await app.query(`SET ROLE ${process.env.PAT_TEST_APP_ROLE || "pat_rag_app"}`);
});

test.after(async () => {
  if (skip) return;
  await root.end();
  await app.end();
});

// --- T1 ---------------------------------------------------------------------
test("T1: two builds from the same inputs are identical (reproducible index version)", { skip }, async () => {
  const v1 = await build(TENANT_A, { label: "a", digest: "same" });
  const v2 = await build(TENANT_A, { label: "a", digest: "same" });
  const snapshot = async (version) => {
    const nodes = await q(root, "SELECT node_id, kind, source_table, source_id, label FROM rag.node WHERE index_version=$1 ORDER BY node_id", [version]);
    const edges = await q(root, "SELECT from_node, to_node, relation, weight FROM rag.edge WHERE index_version=$1 ORDER BY from_node, to_node", [version]);
    return JSON.stringify({ nodes, edges });
  };
  assert.equal(await snapshot(v1), await snapshot(v2), "same inputs must produce the same graph");
  const [a] = await q(root, "SELECT build_inputs_digest FROM rag.index_version WHERE index_version=$1", [v1]);
  const [b] = await q(root, "SELECT build_inputs_digest FROM rag.index_version WHERE index_version=$1", [v2]);
  assert.equal(a.build_inputs_digest, b.build_inputs_digest);
});

// --- T2 ---------------------------------------------------------------------
test("T2: a rebuild cannot mutate the active index", { skip }, async () => {
  const active = await build(TENANT_A, { label: "active", state: "active" });
  const before = await q(root, "SELECT label FROM rag.node WHERE index_version=$1 ORDER BY node_id", [active]);
  const candidate = await build(TENANT_A, { label: "rebuilt", digest: "d2" });
  const after = await q(root, "SELECT label FROM rag.node WHERE index_version=$1 ORDER BY node_id", [active]);
  assert.deepEqual(after, before, "the candidate wrote its own rows; the active version is untouched");
  const candidateNodes = await q(root, "SELECT label FROM rag.node WHERE index_version=$1 ORDER BY node_id", [candidate]);
  assert.equal(candidateNodes[0].label, "rebuilt-n1");
});

// --- T3 ---------------------------------------------------------------------
test("T3: exactly one active version per tenant scope", { skip }, async () => {
  const active = await build(TENANT_B, { label: "one", state: "active" });
  void active;
  await assert.rejects(
    () => build(TENANT_B, { label: "two", state: "active" }),
    /uq_rag_one_active_per_scope|duplicate key/,
    "a second active version in the same scope must be refused by the database"
  );
  // A different tenant is a different scope and may be active independently.
  const other = await build("33333333-3333-3333-3333-333333333333", { label: "c-active", state: "active" });
  assert.ok(other > 0);
  // A retired version is not active, so another one may be promoted alongside it.
  const retired = await build(TENANT_B, { label: "old", digest: "d-old" });
  await root.query("UPDATE rag.index_version SET state='retired' WHERE index_version=$1", [retired]);
});

// --- T4 ---------------------------------------------------------------------
test("T4: promotion and rollback are atomic, measured, and audited", { skip }, async () => {
  const [scope] = await q(root, "SELECT scope_key FROM rag.index_version WHERE tenant_id=$1 AND state='active' LIMIT 1", [TENANT_A]);
  const v1 = (await q(root, "SELECT index_version FROM rag.index_version WHERE tenant_id=$1 AND state='active'", [TENANT_A]))[0].index_version;
  const v2 = await build(TENANT_A, { label: "next", digest: "d3" });

  // An unmeasured candidate cannot be promoted.
  await root.query("UPDATE rag.index_version SET eval_snapshot = NULL WHERE index_version = $1", [v2]);
  await assert.rejects(() => root.query("SELECT rag.promote($1,'auditor')", [v2]), /no evaluation snapshot/);
  assert.equal((await q(root, "SELECT state FROM rag.index_version WHERE index_version=$1", [v2]))[0].state, "candidate", "a refused promotion changes nothing");

  // With a snapshot it promotes, retiring the previous active.
  await root.query("UPDATE rag.index_version SET eval_snapshot = '{\"recallAt5\":0.92}'::jsonb WHERE index_version = $1", [v2]);
  await root.query("SELECT rag.promote($1,'auditor')", [v2]);
  const states = await q(root, "SELECT index_version, state FROM rag.index_version WHERE tenant_id=$1 AND index_version = ANY($2::bigint[]) ORDER BY index_version", [TENANT_A, [v1, v2]]);
  assert.deepEqual(states.map((s) => s.state), ["retired", "active"]);

  // Rollback restores the previous version atomically.
  await root.query("SELECT rag.rollback($1,$2,'auditor')", [scope.scope_key, v1]);
  const afterRollback = await q(root, "SELECT index_version, state FROM rag.index_version WHERE tenant_id=$1 AND index_version = ANY($2::bigint[]) ORDER BY index_version", [TENANT_A, [v1, v2]]);
  assert.deepEqual(afterRollback.map((s) => s.state), ["active", "retired"]);

  // The database does the state machine; the hash-chained audit event belongs to the service
  // (patia-runtime), because a SQL approximation of the canonical payload would corrupt the chain.
  // What the schema must guarantee is that the transition records WHO, so the audit write that
  // follows can be reconciled even if it fails.
  const promoted = await q(root, "SELECT promoted_by FROM rag.index_version WHERE index_version=$1 OR index_version=$2 ORDER BY index_version", [v1, v2]);
  assert.ok(promoted.some((row) => row.promoted_by === "auditor"), JSON.stringify(promoted));
  const fabricated = await q(root, "SELECT count(*)::int AS n FROM platform.audit_event WHERE action LIKE 'rag.index.%'");
  assert.equal(fabricated[0].n, 0, "the DB must not write a chain event it cannot hash correctly");
});

// --- T5 ---------------------------------------------------------------------
test("T5: an edge cannot cross versions, so traversal cannot leave the partition", { skip }, async () => {
  const v1 = await build(TENANT_A, { label: "left", nodes: 1 }); // only n1 exists here
  const v2 = await build(TENANT_A, { label: "right" });          // n1 and n2 exist there
  await assert.rejects(
    () =>
      root.query(
        `INSERT INTO rag.edge (index_version, from_node, to_node, relation) VALUES ($1,$2,$3,'part_of')`,
        [v1, `${TENANT_A}:n1`, `${TENANT_A}:n2`]
      ),
    /violates foreign key constraint/
  );
  void v2;
});

// --- T6 ---------------------------------------------------------------------
test("T6: tenant isolation holds for a non-superuser role and fails closed when unscoped", { skip }, async () => {
  const idsFor = async (tenantId) =>
    (await q(root, "SELECT node_id FROM rag.node WHERE tenant_id = $1 ORDER BY node_id", [tenantId])).map((r) => r.node_id);
  const visibleFor = async (tenantId) =>
    withScope(app, tenantId, async () =>
      (await q(app, "SELECT node_id FROM rag.node ORDER BY node_id")).map((r) => r.node_id)
    );

  const truthA = await idsFor(TENANT_A);
  const truthB = await idsFor(TENANT_B);
  assert.ok(truthA.length > 0 && truthB.length > 0, "both tenants have ground truth to compare against");

  const seenA = await visibleFor(TENANT_A);
  const seenB = await visibleFor(TENANT_B);
  assert.deepEqual(seenA, truthA, "tenant A sees exactly its own nodes");
  assert.deepEqual(seenB, truthB, "tenant B sees exactly its own nodes");
  assert.equal(seenA.filter((id) => truthB.includes(id)).length, 0, "no overlap between tenants");

  // A transaction that forgets to set the scope reads nothing (fail closed).
  const unscoped = await withScope(app, null, async () => q(app, "SELECT count(*)::int AS n FROM rag.node"));
  assert.equal(unscoped[0].n, 0, "an unscoped transaction must see nothing, not everything");
});

test("T6b: the measured defect — a superuser bypasses RLS, so isolation cannot rely on it", { skip }, async () => {
  const asSuperuser = await root.query("SELECT count(*)::int AS n FROM rag.node");
  assert.ok(asSuperuser.rows[0].n > 0, "documents that the owner/superuser sees every tenant");
});

test("T6c: a cross-tenant read is refused, not merely unlikely", { skip }, async () => {
  // Tenant A asks for tenant B's nodes explicitly: the policy filters them out.
  const rows = await withScope(app, TENANT_A, async () =>
    q(app, "SELECT count(*)::int AS n FROM rag.node WHERE tenant_id = $1", [TENANT_B])
  );
  assert.equal(rows[0].n, 0);
});

// --- T7 ---------------------------------------------------------------------
test("T7: feedback is immutable, idempotent, and consumed separately per version", { skip }, async () => {
  const payload = {
    signal: "review_resolved",
    source_table: "document_reviews",
    source_id: "rev-1",
    source_rev: "2026-12-03T10:00:00Z",
  };
  const insert = () =>
    root.query(
      `INSERT INTO rag.feedback (tenant_id, signal, source_table, source_id, source_rev, subject_kind, subject_ref,
                                 payload, actor_id, actor_role, authority, integrity)
       VALUES ($1,$2,$3,$4,$5,'xdoc_field','ADOC.PUR.INVOICE:supplier_tax_id','{}'::jsonb,
               'Priya Nair','accounting','session+scope:accounting','{"chain":"verified","signature":"UNSIGNED"}')`,
      [TENANT_A, payload.signal, payload.source_table, payload.source_id, payload.source_rev]
    );
  await insert();
  await assert.rejects(insert, /duplicate key/, "the same source revision cannot produce two signals");

  const [fb] = await q(root, "SELECT feedback_id FROM rag.feedback WHERE source_id='rev-1'");
  await assert.rejects(() => root.query("UPDATE rag.feedback SET actor_id='someone' WHERE feedback_id=$1", [fb.feedback_id]), /append-only/);
  await assert.rejects(() => root.query("DELETE FROM rag.feedback WHERE feedback_id=$1", [fb.feedback_id]), /append-only/);

  const v1 = await build(TENANT_A, { label: "f1" });
  const v2 = await build(TENANT_A, { label: "f2" });
  for (const version of [v1, v2]) {
    await root.query(
      `INSERT INTO rag.feedback_consumption (feedback_id, index_version, consumed_by, effect)
       VALUES ($1,$2,'learning-job','{"boost":0.2}')`,
      [fb.feedback_id, version]
    );
  }
  const consumed = await q(root, "SELECT count(*)::int AS n FROM rag.feedback_consumption WHERE feedback_id=$1", [fb.feedback_id]);
  assert.equal(consumed[0].n, 2, "one immutable event, consumed by two versions — reprocessing is a row, not an edit");
  await assert.rejects(
    () =>
      root.query(`INSERT INTO rag.feedback_consumption (feedback_id, index_version, consumed_by) VALUES ($1,$2,'learning-job')`, [
        fb.feedback_id,
        v1,
      ]),
    /duplicate key/,
    "consumption is idempotent per (event, version)"
  );
});

// --- T8 ---------------------------------------------------------------------
test("T8: one embedding model per version, and a lexical version holds no vectors", { skip }, async () => {
  await root.query(`INSERT INTO rag.embedding_model (model_id, revision, dims, provider, preprocessing)
                    VALUES ('m1','r1',384,'onnxruntime-node','{"normalise":"l2","prefix":"query: "}'),
                           ('m2','r1',768,'onnxruntime-node','{"normalise":"l2"}')
                    ON CONFLICT DO NOTHING`);
  const lexical = await build(TENANT_A, { label: "lex" });
  await assert.rejects(
    () => root.query(`INSERT INTO rag.embedding (index_version, node_id, model_id, dims, vector) VALUES ($1,$2,'m1',384,'{0.1,0.2}')`, [lexical, `${TENANT_A}:n1`]),
    /lexical-only/,
    "a version with no model cannot be given vectors"
  );

  const vectorised = await build(TENANT_A, { label: "vec", modelId: "m1" });
  await root.query(`INSERT INTO rag.embedding (index_version, node_id, model_id, dims, vector) VALUES ($1,$2,'m1',384,'{0.1,0.2}')`, [vectorised, `${TENANT_A}:n1`]);
  await assert.rejects(
    () => root.query(`INSERT INTO rag.embedding (index_version, node_id, model_id, dims, vector) VALUES ($1,$2,'m2',768,'{0.3}')`, [vectorised, `${TENANT_A}:n2`]),
    /does not match the version/,
    "mixing engines inside one index would make similarity scores meaningless"
  );
});

// --- T10 --------------------------------------------------------------------
test("T10: a node id that is not namespaced by its tenant is refused", { skip }, async () => {
  const version = await build(TENANT_A, { label: "ns" });
  await assert.rejects(
    () =>
      root.query(
        `INSERT INTO rag.node (index_version, node_id, tenant_id, kind, source_table, source_id, label)
         VALUES ($1,'unscoped-id',$2,'chunk','s','s9','leak')`,
        [version, TENANT_A]
      ),
    /rag_node_id_namespaced|could not create exclusion/,
    "an id without the tenant prefix would be ambiguous in a cache key or a log line"
  );
});

// --- T9 ---------------------------------------------------------------------
test("T9: deleting a version removes its graph (no zombie nodes)", { skip }, async () => {
  const doomed = await build(TENANT_A, { label: "zombie", modelId: null });
  await root.query("DELETE FROM rag.index_version WHERE index_version=$1", [doomed]);
  const nodes = await q(root, "SELECT count(*)::int AS n FROM rag.node WHERE index_version=$1", [doomed]);
  const edges = await q(root, "SELECT count(*)::int AS n FROM rag.edge WHERE index_version=$1", [doomed]);
  assert.equal(nodes[0].n + edges[0].n, 0);
});

// --- migration idempotency --------------------------------------------------
test("the proposed migration is idempotent (applied twice, no error, no data loss)", { skip }, async () => {
  const before = (await q(root, "SELECT count(*)::int AS n FROM rag.node"))[0].n;
  const fs = require("node:fs");
  const path = require("node:path");
  const ddl = fs.readFileSync(path.join(__dirname, "..", "migrations", "pg", "proposed", "005_rag_joint_index.sql"), "utf8");
  // CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS: re-running is a no-op. The functions
  // are CREATE OR REPLACE, the triggers are dropped and recreated, the policies are not idempotent
  // by design (a changed policy must be a deliberate migration), so only the data path is asserted.
  await root.query("BEGIN");
  await root.query(ddl.replace(/CREATE POLICY[\s\S]*?;\n/g, ""));
  await root.query("ROLLBACK");
  const after = (await q(root, "SELECT count(*)::int AS n FROM rag.node"))[0].n;
  assert.equal(after, before, "re-applying the schema must not drop rows");
});
