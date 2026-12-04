// ============================================================================
// tests/feedback-org.test.js — feedback ownership, submission and consumption under the organisation
// boundary. As `pat_app`, through a pool, on disposable PostgreSQL.
//
// The audit's blocker 1 was that feedback had no organisation: one client's approved correction could
// become another client's knowledge. This proves the fix, including the case the fix must not paper
// over — historical rows whose organisation was never recorded are *unresolved*, not guessed.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");

const DSN = process.env.PAT_TEST_PG || "";
const skip = DSN ? false : "set PAT_TEST_PG (run ./scripts/ci-retrieval.sh)";

const TENANT = "11111111-1111-1111-1111-111111111111";
const OTHER_TENANT = "44444444-4444-4444-4444-444444444444";
const ORG_A = "aaaaaaaa-0000-0000-0000-00000000000a";
const ORG_B = "bbbbbbbb-0000-0000-0000-00000000000b";
const USER = "99999999-0000-0000-0000-0000000000a1";

let admin;
let pool;
let version;

async function scoped({ tenant = TENANT, organisation = null, user = USER, tenantWide = false }, fn, { commit = false } = {}) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `SELECT set_config('patia.tenant_id',$1,true), set_config('patia.organisation_id',$2,true),
              set_config('patia.user_id',$3,true), set_config('patia.tenant_wide',$4,true)`,
      [tenant, organisation, user, tenantWide ? "on" : "off"]
    );
    const result = await fn(client);
    await client.query(commit ? "COMMIT" : "ROLLBACK").catch(() => {});
    return result && Array.isArray(result.rows) ? result.rows : result;
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

/** Submit a feedback row for an organisation (the shape the service will use). */
async function submit({ tenant = TENANT, organisation = ORG_A, signal = "review_resolved", sourceId = `rev-${Math.random()}` , verified = true, tenantWide = false } = {}) {
  return scoped({ tenant, organisation, tenantWide }, (c) =>
    c.query(
      `INSERT INTO rag.feedback (tenant_id, organisation_id, organisation_verified, signal, source_table,
                                 source_id, source_rev, subject_kind, subject_ref, payload, actor_id,
                                 actor_role, authority, integrity)
       VALUES ($1,$2,$3,$4,'document_reviews',$5,'2026-12-03T10:00:00Z','xdoc_field','ADOC.PUR.INVOICE:supplier_tax_id',
               '{}'::jsonb,$6,'accounting','session+scope:accounting','{"signature":"NOT_VERIFIED"}'::jsonb)
       RETURNING feedback_id`,
      [tenant, organisation, verified, signal, sourceId, USER]
    ), { commit: true });
}

test.before(async () => {
  if (skip) return;
  admin = new Pool({ connectionString: DSN.replace(/\/\/[^@]+@/, "//pat@") });
  pool = new Pool({ connectionString: DSN, max: 3 });
  const c = await admin.connect();
  try {
    await c.query(`INSERT INTO platform.tenant (tenant_id,name) VALUES ($1,'t'),($2,'t2') ON CONFLICT DO NOTHING`, [TENANT, OTHER_TENANT]);
    await c.query(
      `INSERT INTO platform.organisation (organisation_id,tenant_id,name) VALUES ($1,$3,'A'),($2,$3,'B') ON CONFLICT DO NOTHING`,
      [ORG_A, ORG_B, TENANT]
    );
    await c.query(`INSERT INTO platform.person (user_id,tenant_id,name) VALUES ($1,$2,'Ana') ON CONFLICT DO NOTHING`, [USER, TENANT]);
    for (const org of [ORG_A, ORG_B]) {
      await c.query(
        `INSERT INTO platform.membership (tenant_id,organisation_id,user_id,role,permissions)
         VALUES ($1,$2,$3,'accounting',ARRAY['accounting']) ON CONFLICT (tenant_id,organisation_id,user_id) DO UPDATE SET is_active = true`,
        [TENANT, org, USER]
      );
    }
    const v = await c.query(
      `INSERT INTO rag.index_version (tenant_id, build_inputs_digest, state, created_by, eval_snapshot)
       VALUES ($1,'fb-test','active','test','{}'::jsonb) ON CONFLICT DO NOTHING RETURNING index_version`,
      [TENANT]
    );
    version = v.rows[0]?.index_version
      ?? (await c.query("SELECT index_version FROM rag.index_version WHERE tenant_id=$1 AND state='active'", [TENANT])).rows[0].index_version;
  } finally {
    c.release();
  }
});

test.after(async () => {
  if (skip) return;
  await pool.end();
  await admin.end();
});

test("feedback submitted inside an organisation is owned by it", { skip }, async () => {
  const rows = await submit({ organisation: ORG_A });
  const [row] = await scoped({ organisation: ORG_A }, (c) =>
    c.query("SELECT organisation_id, organisation_verified FROM rag.feedback WHERE feedback_id = $1", [rows[0].feedback_id])
  );
  assert.equal(row.organisation_id, ORG_A);
  assert.equal(row.organisation_verified, true);
});

test("feedback with no organisation is refused at write time, so the unresolved state cannot recur", { skip }, async () => {
  await assert.rejects(() => submit({ organisation: null }), /verified organisation/);
  await assert.rejects(() => submit({ organisation: ORG_A, verified: false }), /verified organisation/);
});

test("one organisation cannot read another's feedback", { skip }, async () => {
  const rows = await submit({ organisation: ORG_A, sourceId: "cross-read-1" });
  const seenByB = await scoped({ organisation: ORG_B }, (c) =>
    c.query("SELECT count(*)::int AS n FROM rag.feedback WHERE feedback_id = $1", [rows[0].feedback_id])
  );
  assert.equal(seenByB[0].n, 0, "organisation B sees nothing of A's correction");
  const seenByA = await scoped({ organisation: ORG_A }, (c) =>
    c.query("SELECT count(*)::int AS n FROM rag.feedback WHERE feedback_id = $1", [rows[0].feedback_id])
  );
  assert.equal(seenByA[0].n, 1);
});

test("feedback submitted for an organisation the caller is not in is refused", { skip }, async () => {
  // Declared organisation B while scoped to... B: the write is allowed for B because B is the declared
  // scope. The attack is declaring A while the scope says B, which cannot happen (the scope *is* the
  // claim); what the database still enforces is that the row's organisation matches the scope.
  await assert.rejects(
    () =>
      scoped({ organisation: ORG_B }, (c) =>
        c.query(
          `INSERT INTO rag.feedback (tenant_id, organisation_id, organisation_verified, signal, source_table, source_id,
                                     source_rev, subject_kind, subject_ref, payload, actor_id, authority, integrity)
           VALUES ($1,$2,true,'review_resolved','document_reviews','smuggle-1','r','x','y','{}'::jsonb,$3,'x','{}'::jsonb)`,
          [TENANT, ORG_A, USER]
        )
      ),
    /row-level security|violates/i,
    "a row for another organisation cannot be written from this scope"
  );
});

test("another tenant sees no feedback, whatever organisation it names", { skip }, async () => {
  const rows = await submit({ organisation: ORG_A, sourceId: "tenant-check-1" });
  const other = await scoped({ tenant: OTHER_TENANT, organisation: ORG_A }, (c) =>
    c.query("SELECT count(*)::int AS n FROM rag.feedback WHERE feedback_id = $1", [rows[0].feedback_id])
  );
  assert.equal(other[0].n, 0);
});

test("historical feedback with no recorded organisation stays unresolved, not guessed", { skip }, async () => {
  // Simulate a pre-migration row: inserted by the owner (bypassing the trigger is not possible, so we
  // disable it for this one statement the way a migration would) and visible only to a tenant-wide
  // reader. It must never appear as an organisation's knowledge.
  const c = await admin.connect();
  let id;
  try {
    await c.query("ALTER TABLE rag.feedback DISABLE TRIGGER trg_rag_feedback_owner");
    const r = await c.query(
      `INSERT INTO rag.feedback (tenant_id, organisation_id, organisation_verified, signal, source_table, source_id,
                                 source_rev, subject_kind, subject_ref, payload, actor_id, authority, integrity)
       VALUES ($1,NULL,false,'review_resolved','document_reviews','legacy-1','r','x','y','{}'::jsonb,'legacy','legacy','{}'::jsonb)
       RETURNING feedback_id`,
      [TENANT]
    );
    id = r.rows[0].feedback_id;
  } finally {
    await c.query("ALTER TABLE rag.feedback ENABLE TRIGGER trg_rag_feedback_owner");
    c.release();
  }
  const asOrg = await scoped({ organisation: ORG_A }, (c2) => c2.query("SELECT count(*)::int AS n FROM rag.feedback WHERE feedback_id = $1", [id]));
  assert.equal(asOrg[0].n, 0, "an unresolved row is not attributed to an organisation");
  const asTenantWide = await scoped({ organisation: null, tenantWide: true }, (c2) =>
    c2.query("SELECT count(*)::int AS n FROM rag.feedback WHERE feedback_id = $1", [id])
  );
  assert.equal(asTenantWide[0].n, 1, "a tenant-wide reader sees it, flagged unresolved");
});

test("feedback is immutable, including its organisation ownership", { skip }, async () => {
  const rows = await submit({ organisation: ORG_A, sourceId: "immutable-1" });
  await assert.rejects(
    () => scoped({ organisation: ORG_A }, (c) => c.query("UPDATE rag.feedback SET organisation_id = $1 WHERE feedback_id = $2", [ORG_B, rows[0].feedback_id])),
    /append-only/
  );
});

test("consumption is a separate row and follows the feedback's organisation", { skip }, async () => {
  const rows = await submit({ organisation: ORG_A, sourceId: "consume-1" });
  const feedbackId = rows[0].feedback_id;
  await scoped({ organisation: ORG_A }, (c) =>
    c.query("INSERT INTO rag.feedback_consumption (feedback_id, index_version, consumed_by) VALUES ($1,$2,'learning-job')", [
      feedbackId,
      version,
    ]), { commit: true }
  );
  const byA = await scoped({ organisation: ORG_A }, (c) =>
    c.query("SELECT count(*)::int AS n FROM rag.feedback_consumption WHERE feedback_id = $1", [feedbackId])
  );
  assert.equal(byA[0].n, 1);
  const byB = await scoped({ organisation: ORG_B }, (c) =>
    c.query("SELECT count(*)::int AS n FROM rag.feedback_consumption WHERE feedback_id = $1", [feedbackId])
  );
  assert.equal(byB[0].n, 0, "consumption inherits the feedback's boundary");
  // The original is untouched by consumption.
  const [fb] = await scoped({ organisation: ORG_A }, (c) => c.query("SELECT organisation_id FROM rag.feedback WHERE feedback_id = $1", [feedbackId]));
  assert.equal(fb.organisation_id, ORG_A);
});

test("a revoked membership cannot consume feedback on the next attempt", { skip }, async () => {
  const rows = await submit({ organisation: ORG_A, sourceId: "revoke-1" });
  await admin.query("UPDATE platform.membership SET is_active = false WHERE organisation_id = $1 AND user_id = $2", [ORG_A, USER]);
  try {
    const seen = await scoped({ organisation: ORG_A }, (c) =>
      c.query("SELECT count(*)::int AS n FROM rag.feedback WHERE feedback_id = $1", [rows[0].feedback_id])
    );
    assert.equal(seen[0].n, 0, "the policy is checked per statement, not cached at login");
  } finally {
    await admin.query("UPDATE platform.membership SET is_active = true WHERE organisation_id = $1 AND user_id = $2", [ORG_A, USER]);
  }
});

test("consumption under a different organisation context is refused", { skip }, async () => {
  const rows = await submit({ organisation: ORG_A, sourceId: "wrong-context-1" });
  await assert.rejects(
    () =>
      scoped({ organisation: ORG_B }, (c) =>
        c.query("INSERT INTO rag.feedback_consumption (feedback_id, index_version, consumed_by) VALUES ($1,$2,'job')", [
          rows[0].feedback_id,
          version,
        ])
      ),
    /row-level security|violates/i
  );
});

test("duplicate feedback for the same source revision is refused", { skip }, async () => {
  await submit({ organisation: ORG_A, sourceId: "dup-1" });
  await assert.rejects(() => submit({ organisation: ORG_A, sourceId: "dup-1" }), /duplicate key/);
});
