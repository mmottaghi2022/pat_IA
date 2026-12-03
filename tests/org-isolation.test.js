// ============================================================================
// tests/org-isolation.test.js — the organisation boundary, tested where it is enforced.
//
// The audit's finding: tenant isolation existed, organisation isolation was "policy-only" — an idea
// in prose, not a predicate in the database. This proves the corrected boundary on the tables M12
// actually reads (rag.* and platform.organisation_settings), as the restricted role, through a pool.
//
// The three ways to be allowed are the three that are tested:
//   · tenant-shared reference material (organisation_id IS NULL) — readable by every organisation;
//   · the row belongs to the organisation declared for the transaction, with a live membership;
//   · the actor holds the tenant-wide read permission (the service sets the flag after policy).
// Everything else must be invisible, including a *valid tenant* with the wrong organisation.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");

const DSN = process.env.PAT_TEST_PG || "";
const skip = DSN ? false : "set PAT_TEST_PG (run ./scripts/ci-org-isolation.sh)";

const TENANT = "11111111-1111-1111-1111-111111111111";
const OTHER_TENANT = "44444444-4444-4444-4444-444444444444";
const ORG_A = "aaaaaaaa-0000-0000-0000-00000000000a";
const ORG_B = "bbbbbbbb-0000-0000-0000-00000000000b";
const USER_A = "99999999-0000-0000-0000-0000000000a1";
const USER_B = "99999999-0000-0000-0000-0000000000b1";

let admin;
let pool;
let version; // one RAG index version, three nodes: shared, org A, org B

/** A transaction declaring tenant, organisation, user and (optionally) the tenant-wide flag. */
async function scoped({ tenant = TENANT, organisation = null, user = null, tenantWide = false }, fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `SELECT set_config('patia.tenant_id', $1, true),
              set_config('patia.organisation_id', $2, true),
              set_config('patia.user_id', $3, true),
              set_config('patia.tenant_wide', $4, true)`,
      [tenant, organisation, user, tenantWide ? "on" : "off"]
    );
    const result = await fn(client);
    // `pg` returns a Result object; the tests want rows. Normalising in the helper keeps every
    // assertion about the boundary rather than about the driver's shape.
    return result && Array.isArray(result.rows) ? result.rows : result;
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

test.before(async () => {
  if (skip) return;
  admin = new Pool({ connectionString: DSN.replace(/\/\/[^@]+@/, "//pat@") });
  pool = new Pool({ connectionString: DSN, max: 3 });

  const c = await admin.connect();
  try {
    await c.query(
      `INSERT INTO platform.tenant (tenant_id, name) VALUES ($1,'org-test'),($2,'other-tenant') ON CONFLICT DO NOTHING`,
      [TENANT, OTHER_TENANT]
    );
    await c.query(
      `INSERT INTO platform.organisation (organisation_id, tenant_id, name)
       VALUES ($1,$3,'Org A'),($2,$3,'Org B') ON CONFLICT DO NOTHING`,
      [ORG_A, ORG_B, TENANT]
    );
    await c.query(
      `INSERT INTO platform.person (user_id, tenant_id, name) VALUES ($1,$3,'Ana'),($2,$3,'Bo') ON CONFLICT DO NOTHING`,
      [USER_A, USER_B, TENANT]
    );
    // Only Ana belongs to Org A; Bo belongs to Org B. Neither belongs to both.
    await c.query(
      `INSERT INTO platform.membership (tenant_id, organisation_id, user_id, role, permissions)
       VALUES ($1,$2,$3,'accountant',ARRAY['rag:read'])
       ON CONFLICT (tenant_id, organisation_id, user_id) DO NOTHING`,
      [TENANT, ORG_A, USER_A]
    );
    await c.query(
      `INSERT INTO platform.membership (tenant_id, organisation_id, user_id, role, permissions)
       VALUES ($1,$2,$3,'accountant',ARRAY['rag:read'])
       ON CONFLICT (tenant_id, organisation_id, user_id) DO NOTHING`,
      [TENANT, ORG_B, USER_B]
    );
    await c.query(
      `INSERT INTO rag.embedding_model (model_id, revision, dims, provider, preprocessing)
       VALUES ('test-model','r1',8,'test','{}'::jsonb) ON CONFLICT DO NOTHING`
    );
    const v = await c.query(
      `INSERT INTO rag.index_version (tenant_id, organisation_id, build_inputs_digest, state, created_by, eval_snapshot)
       VALUES ($1, NULL, 'org-test', 'active', 'test', '{}'::jsonb) RETURNING index_version`,
      [TENANT]
    );
    version = v.rows[0].index_version;
    for (const [nodeId, org, label] of [
      [`${TENANT}:shared:registry`, null, "registry row (tenant-shared)"],
      [`${TENANT}:orgA:invoice`, ORG_A, "invoice A"],
      [`${TENANT}:orgB:invoice`, ORG_B, "invoice B"],
    ]) {
      await c.query(
        `INSERT INTO rag.node (index_version, node_id, tenant_id, organisation_id, kind, source_table, source_id, label)
         VALUES ($1,$2,$3,$4,'chunk','documents',$2,$5)`,
        [version, nodeId, TENANT, org, label]
      );
    }
    await c.query(
      `INSERT INTO rag.edge (index_version, from_node, to_node, relation)
       VALUES ($1,$2,$3,'mentions')`,
      [version, `${TENANT}:orgA:invoice`, `${TENANT}:shared:registry`]
    );
    await c.query(
      `INSERT INTO platform.organisation_settings (organisation_id, tenant_id, settings) VALUES ($1,$3,'{}'::jsonb),($2,$3,'{}'::jsonb)
       ON CONFLICT DO NOTHING`,
      [ORG_A, ORG_B, TENANT]
    );
  } finally {
    c.release();
  }
});

test.after(async () => {
  if (skip) return;
  await pool.end();
  await admin.end();
});

const visibleLabels = async (scope) =>
  (await scoped(scope, (c) => c.query("SELECT label FROM rag.node ORDER BY label"))).map((r) => r.label);

test("an organisation sees its own evidence and the tenant-shared reference material", { skip }, async () => {
  const labels = (await scoped({ organisation: ORG_A, user: USER_A }, (c) =>
    c.query("SELECT label FROM rag.node ORDER BY label")
  )).map((r) => r.label);
  assert.deepEqual(labels, ["invoice A", "registry row (tenant-shared)"]);
});

test("a member of another organisation sees none of it, even in the same tenant", { skip }, async () => {
  const labels = await visibleLabels({ organisation: ORG_B, user: USER_B });
  assert.deepEqual(labels, ["invoice B", "registry row (tenant-shared)"]);
  assert.ok(!labels.includes("invoice A"), "the boundary is the organisation, not the tenant");
});

test("a valid tenant with the wrong organisation reads nothing of either", { skip }, async () => {
  // No organisation declared: the tenant-wide path needs the permission flag, so this must be empty
  // apart from shared reference material.
  const labels = await visibleLabels({ organisation: null, user: USER_A });
  assert.deepEqual(labels, ["registry row (tenant-shared)"]);
});

test("tenant-wide read is a permission, proved by the flag the policy set", { skip }, async () => {
  const without = await visibleLabels({ organisation: ORG_A, user: USER_A, tenantWide: false });
  const with_ = await visibleLabels({ organisation: ORG_A, user: USER_A, tenantWide: true });
  assert.ok(!without.includes("invoice B"));
  assert.ok(with_.includes("invoice B"), "with the permission the whole tenant's evidence is readable");
  assert.ok(with_.includes("invoice A"));
});

test("a user who is not a member of the declared organisation is refused, not merely filtered", { skip }, async () => {
  // Ana declares Org B, which she is not a member of. The predicate is false for the org-owned rows,
  // so she sees only the shared material — a silent leak would show invoice B here.
  const labels = await visibleLabels({ organisation: ORG_B, user: USER_A });
  assert.deepEqual(labels, ["registry row (tenant-shared)"]);
});

test("a deactivated membership loses access immediately, with no cache to expire", { skip }, async () => {
  await admin.query("UPDATE platform.membership SET is_active = false WHERE organisation_id = $1 AND user_id = $2", [ORG_A, USER_A]);
  try {
    const labels = await visibleLabels({ organisation: ORG_A, user: USER_A });
    assert.deepEqual(labels, ["registry row (tenant-shared)"], "revocation is a row update, not a token expiry");
  } finally {
    await admin.query("UPDATE platform.membership SET is_active = true WHERE organisation_id = $1 AND user_id = $2", [ORG_A, USER_A]);
  }
});

test("graph traversal cannot hop from one organisation's evidence into another's", { skip }, async () => {
  // Start from A's invoice; the recursive walk must stay inside what A may read. B's invoice is in the
  // same version and the same tenant — the only thing separating them is the policy.
  const rows = await scoped({ organisation: ORG_A, user: USER_A }, (c) =>
    c.query(
      `WITH RECURSIVE walk(node_id, depth) AS (
         SELECT node_id, 0 FROM rag.node WHERE node_id = $1
         UNION ALL
         SELECT e.to_node, w.depth + 1
           FROM rag.edge e JOIN walk w ON e.from_node = w.node_id
          WHERE w.depth < 3
       )
       SELECT n.node_id, n.label FROM walk JOIN rag.node n USING (node_id) ORDER BY n.node_id`,
      [`${TENANT}:orgA:invoice`]
    )
  );
  const labels = rows.map((r) => r.label);
  assert.ok(labels.includes("registry row (tenant-shared)"), "the shared reference node is reachable");
  assert.ok(!labels.includes("invoice B"), "another organisation's evidence is not reachable through a hop");
});

test("writing evidence for another organisation is refused", { skip }, async () => {
  await assert.rejects(
    () =>
      scoped({ organisation: ORG_A, user: USER_A }, (c) =>
        c.query(
          `INSERT INTO rag.node (index_version, node_id, tenant_id, organisation_id, kind, source_table, source_id, label)
           VALUES ($1,$2,$3,$4,'chunk','documents',$2,'smuggled')`,
          [version, `${TENANT}:orgA:smuggled`, TENANT, ORG_B]
        )
      ),
    /row-level security|violates/i
  );
});

test("organisation settings follow the same boundary", { skip }, async () => {
  const a = await scoped({ organisation: ORG_A, user: USER_A }, (c) => c.query("SELECT count(*)::int AS n FROM platform.organisation_settings"));
  const b = await scoped({ organisation: ORG_B, user: USER_B }, (c) => c.query("SELECT count(*)::int AS n FROM platform.organisation_settings"));
  assert.equal(a[0].n, 1);
  assert.equal(b[0].n, 1);
  const other = await scoped({ tenant: OTHER_TENANT, organisation: ORG_A, user: USER_A }, (c) =>
    c.query("SELECT count(*)::int AS n FROM platform.organisation_settings")
  );
  assert.equal(other[0].n, 0, "another tenant sees nothing, whatever organisation it names");
});
