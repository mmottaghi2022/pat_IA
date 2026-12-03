// ============================================================================
// tests/tenant-isolation.test.js — the isolation requirements the authorisation lists, exercised
// through a connection pool as the RESTRICTED role (`pat_app`), not as the owner.
//
// Gated and run by scripts/ci-isolation.sh against a throwaway cluster:
//   schema.sql + seed.sql + platform + proposed RAG + proposed RLS hardening, then pat_app.
//
// What is asserted (each maps to a line of the authorisation):
//   · the role is NOSUPERUSER and NOBYPASSRLS — otherwise every other assertion is theatre;
//   · missing scope reads nothing (fail closed), an empty scope reads nothing and does not raise;
//   · an invalid scope is refused by the type system (TenantId) and, if forced into the GUC directly,
//     is a SQL error rather than a silent full read;
//   · tenant switching inside one transaction is not possible with SET LOCAL semantics — the setting
//     is per transaction, so a new transaction starts unscoped;
//   · the same pooled connection, borrowed for A then B, never shows A's rows to B;
//   · a cross-tenant read is refused even when the id is supplied explicitly;
//   · an organisation boundary holds underneath the tenant boundary.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");

const DSN = process.env.PAT_TEST_PG || "";
const skip = DSN ? false : "set PAT_TEST_PG (run ./scripts/ci-isolation.sh)";

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const TENANT_B = "22222222-2222-2222-2222-222222222222";
const ORG_A1 = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_A2 = "aaaaaaaa-0000-0000-0000-000000000002";

let admin; // the owner role, for fixtures only — never used for the assertions
let pool; // the restricted role's pool: every assertion goes through here

/** One transaction with the tenant declared, the way patia_persistence::ScopedTransaction does it. */
async function withScope(tenantId, fn, { organisationId = null } = {}) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('patia.tenant_id', $1, true), set_config('patia.organisation_id', $2, true)", [
      tenantId,
      organisationId,
    ]);
    return await fn(client);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

test.before(async () => {
  if (skip) return;
  admin = new Pool({ connectionString: DSN.replace(/\/\/[^@]+@/, "//pat@") });
  pool = new Pool({ connectionString: DSN, max: 2 });

  // Fixtures as the owner: two tenants, one organisation each plus a second for A, and one audit row
  // per tenant (audit_event is the FORCE-RLS table every service touches).
  const owner = await admin.connect();
  try {
    await owner.query(
      `INSERT INTO platform.tenant (tenant_id, name) VALUES ($1,'A'),($2,'B')
       ON CONFLICT (tenant_id) DO NOTHING`,
      [TENANT_A, TENANT_B]
    );
    await owner.query(
      `INSERT INTO platform.organisation (organisation_id, tenant_id, name)
       VALUES ($1,$2,'A-one'),($3,$2,'A-two'),(gen_random_uuid(),$4,'B-one')
       ON CONFLICT (organisation_id) DO NOTHING`,
      [ORG_A1, TENANT_A, ORG_A2, TENANT_B]
    );
    for (const [tenant, org] of [
      [TENANT_A, ORG_A1],
      [TENANT_B, null],
    ]) {
      const subject = `isolation.fixture.${tenant}`;
      await owner.query(
        `INSERT INTO platform.audit_event (event_id, tenant_id, organisation_id, action, subject, payload, previous_hash, hash)
         VALUES (gen_random_uuid(), $1::uuid, $2::uuid, 'isolation.fixture', $3, '{}'::jsonb, 'GENESIS', md5($3))`,
        [tenant, org, subject]
      );
    }
  } finally {
    owner.release();
  }
});

test.after(async () => {
  if (skip) return;
  await pool.end();
  await admin.end();
});

test("the application role cannot bypass row security", { skip }, async () => {
  const { rows } = await withScope(TENANT_A, (c) =>
    c.query("SELECT current_user AS u, current_setting('is_superuser') AS superuser, r.rolsuper, r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user")
  );
  assert.equal(rows[0].rolsuper, false, "the app role must not be a superuser");
  assert.equal(rows[0].rolbypassrls, false, "the app role must not bypass RLS");
});

test("a missing scope reads nothing (fail closed, and not loudly)", { skip }, async () => {
  const client = await pool.connect();
  try {
    const { rows } = await client.query("SELECT count(*)::int AS n FROM platform.audit_event");
    assert.equal(rows[0].n, 0, "an unscoped connection must see zero audit rows, not every tenant's");
  } finally {
    client.release();
  }
});

test("an empty scope reads nothing and does not raise", { skip }, async () => {
  // The policy uses NULLIF(...,''): an empty setting must mean "no rows", not a 500. A raising policy
  // hides the bug behind an error page.
  const { rows } = await withScope("", (c) => c.query("SELECT count(*)::int AS n FROM platform.audit_event"));
  assert.equal(rows[0].n, 0);
});

test("an invalid scope is a refusal, not a silent full read", { skip }, async () => {
  // `set_config` takes text and accepts anything; the *policy* casts to uuid, so the refusal happens
  // when a statement runs under it. That is the behaviour worth asserting: an invalid scope cannot
  // silently degrade into "no policy applies".
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('patia.tenant_id', 'not-a-uuid', true)");
    await assert.rejects(
      () => client.query("SELECT count(*) FROM platform.audit_event"),
      /invalid input syntax for type uuid/i,
      "a malformed scope must fail the query, not bypass the policy"
    );
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
});

test("each tenant sees exactly its own audit rows", { skip }, async () => {
  const countFor = (tenant) => withScope(tenant, (c) => c.query("SELECT count(*)::int AS n FROM platform.audit_event"));
  const a = await countFor(TENANT_A);
  const b = await countFor(TENANT_B);
  // Seed rows exist for both tenants; the assertion is that neither sees the other's.
  const { rows: truth } = await admin.query("SELECT tenant_id, count(*)::int AS n FROM platform.audit_event GROUP BY 1");
  const expected = new Map(truth.map((r) => [r.tenant_id, r.n]));
  assert.equal(a.rows[0].n, expected.get(TENANT_A) ?? 0);
  assert.equal(b.rows[0].n, expected.get(TENANT_B) ?? 0);
});

test("a cross-tenant read is refused even when the id is supplied explicitly", { skip }, async () => {
  const { rows } = await withScope(TENANT_A, (c) =>
    c.query("SELECT count(*)::int AS n FROM platform.audit_event WHERE tenant_id = $1", [TENANT_B])
  );
  assert.equal(rows[0].n, 0, "asking for the other tenant by id must return nothing");
});

test("the scope does not survive the transaction, so a pooled connection cannot leak it", { skip }, async () => {
  // Borrow the same physical connection twice and interleave tenants. With SET LOCAL the setting is
  // discarded at ROLLBACK; with a session SET, the second borrow would inherit A's tenant.
  const client = await pool.connect();
  try {
    const a = await (async () => {
      await client.query("BEGIN");
      await client.query("SELECT set_config('patia.tenant_id', $1, true)", [TENANT_A]);
      const seen = await client.query("SELECT count(*)::int AS n FROM platform.audit_event");
      await client.query("ROLLBACK");
      return seen.rows[0].n;
    })();
    assert.ok(a > 0, "tenant A saw its own rows");

    const leaked = await client.query("SELECT NULLIF(current_setting('patia.tenant_id', true), '') AS t");
    assert.equal(leaked.rows[0].t, null, "after ROLLBACK the setting must be gone");

    const unscoped = await client.query("SELECT count(*)::int AS n FROM platform.audit_event");
    assert.equal(unscoped.rows[0].n, 0, "the reused connection must not inherit tenant A");

    const b = await (async () => {
      await client.query("BEGIN");
      await client.query("SELECT set_config('patia.tenant_id', $1, true)", [TENANT_B]);
      const seen = await client.query("SELECT count(*)::int AS n FROM platform.audit_event");
      await client.query("ROLLBACK");
      return seen.rows[0].n;
    })();
    assert.ok(b > 0, "tenant B then saw its own rows on the same connection");
  } finally {
    client.release();
  }
});

test("a write for another tenant is refused by the policy's WITH CHECK", { skip }, async () => {
  await assert.rejects(
    () =>
      withScope(TENANT_A, (c) =>
        c.query(
          `INSERT INTO platform.audit_event (event_id, tenant_id, action, subject, payload, previous_hash, hash)
           VALUES (gen_random_uuid(), $1, 'isolation.attack', 'x', '{}'::jsonb, 'GENESIS', 'x')`,
          [TENANT_B]
        )
      ),
    /row-level security|violates/i,
    "an audit row cannot be written for a tenant the transaction is not scoped to"
  );
});

// --- §6.1 additional role and RLS requirements -------------------------------
test("the application role owns no protected table", { skip }, async () => {
  // Ownership bypasses RLS unless FORCE is set, and FORCE does not help against a superuser. A role
  // that owns the tables is one migration away from an accidental bypass.
  const { rows } = await withScope(TENANT_A, (c) =>
    c.query(
      `SELECT count(*)::int AS n FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind = 'r' AND n.nspname IN ('platform','ledger','core','rag')
         AND pg_get_userbyid(c.relowner) = current_user`
    )
  );
  assert.equal(rows[0].n, 0, "pat_app must not own any protected table");
});

test("the application role cannot create roles, alter policies, or disable RLS", { skip }, async () => {
  const attempts = [
    ["CREATE ROLE is refused", "CREATE ROLE escalation_attempt"],
    ["ALTER TABLE … DISABLE ROW LEVEL SECURITY is refused", "ALTER TABLE platform.audit_event DISABLE ROW LEVEL SECURITY"],
    ["ALTER TABLE … NO FORCE ROW LEVEL SECURITY is refused", "ALTER TABLE platform.audit_event NO FORCE ROW LEVEL SECURITY"],
    ["CREATE POLICY is refused", "CREATE POLICY escalation ON platform.audit_event USING (true)"],
    ["CREATE TABLE in a protected schema is refused", "CREATE TABLE platform.backdoor (id int)"],
    ["TRUNCATE is refused", "TRUNCATE platform.audit_event"],
  ];
  for (const [label, sql] of attempts) {
    await assert.rejects(() => withScope(TENANT_A, (c) => c.query(sql)), /permission denied|must be owner|not permitted|cannot/i, label);
  }
});

test("row-level security is effective for a non-superuser table owner because it is FORCED", { skip }, async () => {
  // FORCE is what makes the owner subject to its own policies. Without it, ownership is a bypass, and
  // ownership is one `CREATE TABLE` away from any migration that forgets to set it.
  const { rows } = await withScope(TENANT_A, (c) =>
    c.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'audit_event' AND relnamespace = 'platform'::regnamespace`
    )
  );
  assert.equal(rows[0].relrowsecurity, true);
  assert.equal(rows[0].relforcerowsecurity, true, "ENABLE without FORCE leaves the owner exempt");
});

test("concurrent requests with different tenant scopes remain isolated", { skip }, async () => {
  // The pooling tests are sequential; concurrency is where a session-scoped (`SET`, not `SET LOCAL`)
  // implementation fails: two requests interleave on different connections and must still each see
  // only their own tenant. Run both many times to give an interleaving a chance to happen.
  const rounds = 25;
  const tenantA = { tenant: TENANT_A, org: ORG_A1 };
  const tenantB = { tenant: TENANT_B, org: null };
  const truthA = (await admin.query("SELECT count(*)::int AS n FROM platform.audit_event WHERE tenant_id = $1", [TENANT_A])).rows[0].n;
  const truthB = (await admin.query("SELECT count(*)::int AS n FROM platform.audit_event WHERE tenant_id = $1", [TENANT_B])).rows[0].n;

  await Promise.all(
    Array.from({ length: rounds }, async (_, i) => {
      const [a, b] = await Promise.all([
        withScope(tenantA.tenant, (c) => c.query("SELECT count(*)::int AS n FROM platform.audit_event")),
        withScope(tenantB.tenant, (c) => c.query("SELECT count(*)::int AS n FROM platform.audit_event"), { organisationId: tenantB.org }),
      ]);
      assert.equal(a.rows[0].n, truthA, `round ${i}: tenant A saw ${a.rows[0].n}`);
      assert.equal(b.rows[0].n, truthB, `round ${i}: tenant B saw ${b.rows[0].n}`);
    })
  );
});

test("a failed transaction leaves no residual scope on the connection", { skip }, async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('patia.tenant_id', $1, true)", [TENANT_A]);
    await assert.rejects(() => client.query("SELECT 1/0"), /division by zero/);
    await client.query("ROLLBACK");
    const { rows } = await client.query("SELECT NULLIF(current_setting('patia.tenant_id', true), '') AS t");
    assert.equal(rows[0].t, null, "a failed transaction must not leave the scope behind");
    const after = await client.query("SELECT count(*)::int AS n FROM platform.audit_event");
    assert.equal(after.rows[0].n, 0, "and the next statement on that connection is unscoped");
  } finally {
    client.release();
  }
});

test("no HTTP route takes a tenant or organisation from the request body", { skip: false }, () => {
  // The identity rule is enforced in Rust (policy reads only the ExecutionContext), but the JS
  // surface is where a client-supplied tenant would first appear. This is a structural guard: it
  // fails the moment someone adds `req.body.tenant_id` to a query.
  const fs = require("node:fs");
  const server = fs.readFileSync(require("node:path").join(__dirname, "..", "server.js"), "utf8");
  const offenders = [...server.matchAll(/req\.body\??\.(tenant_id|tenantId|organisation_id|organisationId)/g)].map((m) => m[0]);
  assert.deepEqual(offenders, [], `request-supplied scope must never reach a query: ${offenders.join(", ")}`);
  // And the session/policy path: the actor comes from the token, never from the body.
  assert.match(server, /req\.actor/, "routes use req.actor (resolved from the session)");
});

test("the organisation boundary sits underneath the tenant boundary", { skip }, async () => {
  // A tenant-wide scope sees both organisations; an organisation-scoped read sees one. The policy
  // function is what a service calls before it builds the scope.
  await admin.query(
    `INSERT INTO platform.organisation_settings (organisation_id, tenant_id, settings) VALUES ($1,$2,'{}'::jsonb),($3,$2,'{}'::jsonb)
     ON CONFLICT (organisation_id) DO NOTHING`,
    [ORG_A1, TENANT_A, ORG_A2]
  );
  // A live membership for ORG_A1 only: the organisation boundary is membership-derived, so without
  // this the "one organisation sees its own rows" assertion would be testing nothing.
  await admin.query(
    `INSERT INTO platform.membership (tenant_id, organisation_id, user_id, role, permissions)
     VALUES ($1,$2,'99999999-0000-0000-0000-0000000000f1','accountant',ARRAY['rag:read'])
     ON CONFLICT (tenant_id, organisation_id, user_id) DO UPDATE SET is_active = true`,
    [TENANT_A, ORG_A1]
  );
  const tenantWide = await withScope(TENANT_A, (c) => c.query("SELECT count(*)::int AS n FROM platform.organisation_settings"));
  const oneOrg = await withScope(TENANT_A, (c) => c.query("SELECT count(*)::int AS n FROM platform.organisation_settings"), {
    organisationId: ORG_A1,
  });
  // Migration 006 (organisation isolation) tightened this table: a tenant-wide scope with no
  // organisation now sees nothing, and an organisation scope sees only its own rows. The looser
  // assertion this test used to make ("tenant-wide sees both organisations") is exactly the
  // policy-only isolation the audit rejected, so it is corrected rather than kept.
  assert.equal(tenantWide.rows[0].n, 0, "without an organisation, an organisation-scoped table reads nothing");
  assert.equal(oneOrg.rows[0].n, 1, "a member of the organisation sees its settings");
  const notAMember = await withScope(TENANT_A, (c) => c.query("SELECT count(*)::int AS n FROM platform.organisation_settings"), {
    organisationId: ORG_A2,
  });
  assert.equal(notAMember.rows[0].n, 0, "the same tenant, an organisation this actor is not a member of: nothing");
  const otherTenant = await withScope(TENANT_B, (c) => c.query("SELECT count(*)::int AS n FROM platform.organisation_settings"));
  assert.equal(otherTenant.rows[0].n, 0);
});
