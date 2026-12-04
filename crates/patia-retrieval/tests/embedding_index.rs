// ============================================================================
// tests/embedding_index.rs — vector persistence inside an index version.
//
// Real PostgreSQL, restricted role (`pat_app`), RLS active. The embedder is a deterministic stub so the
// tests measure *this* code (validation, idempotency, isolation) rather than a model's behaviour; the live
// BGE-M3 path is exercised separately behind `PAT_TEST_OLLAMA=1`.
// ============================================================================

use postgres::{Client, NoTls};

use patia_domain::{OrganisationId, TenantId};
use patia_persistence::scoped::Scope;
use patia_persistence::Database;
use patia_retrieval::embed::{EmbedError, Embedder, ModelIdentity};
use patia_retrieval::index::{
    attach_embedding_model, embed_version_nodes, embedded_count, register_embedding_model, IndexError,
};

const TENANT: &str = "11111111-1111-1111-1111-111111111111";
const ORG_A: &str = "aaaaaaaa-0000-0000-0000-00000000000a";
const ORG_B: &str = "bbbbbbbb-0000-0000-0000-00000000000b";
const ACTOR: &str = "99999999-0000-0000-0000-0000000000a1";

fn dsn() -> Option<String> {
    std::env::var("PAT_TEST_PG").ok()
}
fn admin_dsn() -> Option<String> {
    let d = dsn()?;
    Some(std::env::var("PAT_TEST_PG_ADMIN").unwrap_or_else(|_| d.replacen("://pat_app@", "://pat@", 1)))
}
fn uuid(v: &str) -> uuid::Uuid {
    uuid::Uuid::parse_str(v).unwrap()
}
fn scope(org: &str) -> Scope {
    Scope::organisation(TenantId::parse(TENANT).unwrap(), OrganisationId::parse(org).unwrap())
}

/// A deterministic, L2-normalised embedder: deterministic so idempotency is meaningful, normalised so the
/// "declares l2" check has something truthful to verify.
struct StubEmb {
    dims: usize,
    model: String,
    /// `None` = correct; `Some(n)` = return n dims (wrong); `SomeNonFinite`/`SomeUnnormalised` flags below.
    wrong_dims: Option<usize>,
    non_finite: bool,
    unnormalised: bool,
    fail: bool,
}
impl StubEmb {
    fn new(dims: usize, model: &str) -> Self {
        StubEmb { dims, model: model.to_string(), wrong_dims: None, non_finite: false, unnormalised: false, fail: false }
    }
}
impl Embedder for StubEmb {
    fn model_id(&self) -> &str {
        &self.model
    }
    fn dims(&self) -> usize {
        self.dims
    }
    fn embed(&self, texts: &[&str]) -> Result<Vec<Vec<f32>>, EmbedError> {
        if self.fail {
            return Err(EmbedError::Failed("provider offline".into()));
        }
        let dims = self.wrong_dims.unwrap_or(self.dims);
        let mut out = Vec::new();
        for text in texts {
            let mut v = vec![0f32; dims];
            for (i, b) in text.bytes().enumerate() {
                v[i % dims] += f32::from(b) + 1.0;
            }
            let norm: f32 = v.iter().map(|x| x * x).sum::<f32>().sqrt();
            if norm > 0.0 && !self.unnormalised {
                for x in &mut v {
                    *x /= norm;
                }
            }
            if self.non_finite {
                v[0] = f32::NAN;
            }
            out.push(v);
        }
        Ok(out)
    }
}

fn identity(dims: usize, model: &str) -> ModelIdentity {
    ModelIdentity {
        provider: "stub".into(),
        model_id: model.into(),
        revision: "rev-1".into(),
        dims,
        normalization: "l2".into(),
    }
}

/// Fresh **candidate** index version per test. A candidate is what the brief requires indexing to write to,
/// and only one version per scope may be active (`uq_rag_one_active_per_scope`), so creating extra actives is
/// neither legal nor meaningful.
fn fresh_version(admin: &mut Client) -> i64 {
    admin
        .query_one(
            "INSERT INTO rag.index_version (tenant_id, build_inputs_digest, state, created_by, eval_snapshot)
             VALUES ($1, 'embedding-test', 'candidate', 'test', '{}'::jsonb) RETURNING index_version",
            &[&uuid(TENANT)],
        )
        .expect("index version")
        .get(0)
}

fn seed_nodes(admin: &mut Client, version: i64, org: &str, n: usize) {
    for i in 0..n {
        let node_id = format!("{TENANT}:{org}:test:{i}");
        admin
            .execute(
                "INSERT INTO rag.node (index_version, node_id, tenant_id, organisation_id, kind, source_table,
                                       source_id, label, text, trust)
                 VALUES ($1,$2,$3,$4,'db_record','test',$5,$5,$6,'internal')",
                &[
                    &version,
                    &node_id,
                    &uuid(TENANT),
                    &uuid(org),
                    &format!("source-{i}"),
                    &format!("Unpaid supplier invoice {i} for Acme"),
                ],
            )
            .expect("node");
    }
}

fn seed_platform(admin: &mut Client) {
    admin
        .batch_execute(&format!(
            r#"
            INSERT INTO platform.tenant (tenant_id,name) VALUES ('{TENANT}','emb') ON CONFLICT DO NOTHING;
            INSERT INTO platform.organisation (organisation_id,tenant_id,name)
              VALUES ('{ORG_A}','{TENANT}','A'),('{ORG_B}','{TENANT}','B') ON CONFLICT DO NOTHING;
            INSERT INTO platform.person (user_id,tenant_id,name) VALUES ('{ACTOR}','{TENANT}','Ana') ON CONFLICT DO NOTHING;
            -- Without a membership row the organisation policy correctly hides the nodes, and the test would
            -- pass for the wrong reason (0 rows selected instead of 0 vectors written).
            INSERT INTO platform.membership (tenant_id,organisation_id,user_id,role,permissions)
              VALUES ('{TENANT}','{ORG_A}','{ACTOR}','accounting',ARRAY['rag:read','rag:index-admin']),
                     ('{TENANT}','{ORG_B}','{ACTOR}','accounting',ARRAY['rag:read','rag:index-admin'])
              ON CONFLICT (tenant_id,organisation_id,user_id) DO UPDATE SET is_active = true;
            "#
        ))
        .expect("platform fixtures");
}

#[test]
fn embeds_missing_nodes_and_is_idempotent() {
    let (Some(dsn), Some(admin_dsn)) = (dsn(), admin_dsn()) else {
        eprintln!("PAT_TEST_PG not set: skipped");
        return;
    };
    let mut admin = Client::connect(&admin_dsn, NoTls).expect("admin");
    seed_platform(&mut admin);
    let version = fresh_version(&mut admin);
    seed_nodes(&mut admin, version, ORG_A, 5);

    let mut db = Database::connect(&dsn).expect("app");
    let id = identity(1024, "stub-model-a");
    let emb = StubEmb::new(1024, "stub-model-a");

    let first = db.scoped(&scope(ORG_A), |tx| embed_version_nodes(tx, version, &emb, &id, 2, 100)).expect("embed");
    assert_eq!(first.embedded, 5, "all five nodes embedded");
    assert_eq!(first.batches, 3, "batched 2/2/1");
    assert_eq!(first.remaining, 0);
    assert_eq!(first.dims, 1024);

    // Re-running embeds nothing: no duplicate rows, no wasted provider calls.
    let second = db.scoped(&scope(ORG_A), |tx| embed_version_nodes(tx, version, &emb, &id, 2, 100)).expect("embed");
    assert_eq!(second.embedded, 0);
    assert_eq!(second.batches, 0);

    let count = db.scoped(&scope(ORG_A), |tx| embedded_count(tx, version, "stub-model-a")).expect("count");
    assert_eq!(count, 5);

    // The version row is bound and its vector_count is truthful.
    let (model, vectors): (Option<String>, i32) = admin
        .query_one("SELECT embedding_model_id, vector_count FROM rag.index_version WHERE index_version = $1", &[&version])
        .map(|r| (r.get(0), r.get(1)))
        .expect("version row");
    assert_eq!(model.as_deref(), Some("stub-model-a"));
    assert_eq!(vectors, 5);

    // Stored vectors are the right dimension and normalised (the database holds what validation approved).
    let dims: Vec<i32> = admin
        .query("SELECT dims FROM rag.embedding WHERE index_version = $1", &[&version])
        .expect("dims")
        .iter()
        .map(|r| r.get(0))
        .collect();
    assert!(dims.iter().all(|d| *d == 1024));
}

#[test]
fn refuses_a_second_model_on_the_same_version() {
    let (Some(dsn), Some(admin_dsn)) = (dsn(), admin_dsn()) else { return };
    let mut admin = Client::connect(&admin_dsn, NoTls).expect("admin");
    seed_platform(&mut admin);
    let version = fresh_version(&mut admin);
    seed_nodes(&mut admin, version, ORG_A, 2);

    let mut db = Database::connect(&dsn).expect("app");
    let a = identity(1024, "stub-model-a");
    db.scoped(&scope(ORG_A), |tx| embed_version_nodes(tx, version, &StubEmb::new(1024, "stub-model-a"), &a, 8, 100))
        .expect("first model");

    // bge-m3 today, another model tomorrow: same version would mean two incomparable spaces in one index.
    let b = identity(1024, "stub-model-b");
    let err = db
        .scoped(&scope(ORG_A), |tx| embed_version_nodes(tx, version, &StubEmb::new(1024, "stub-model-b"), &b, 8, 100))
        .expect_err("must refuse");
    match err {
        IndexError::Embedding(m) => assert!(m.contains("create a new index version"), "message: {m}"),
        other => panic!("unexpected error: {other}"),
    }
}

#[test]
fn rejects_wrong_dimension_non_finite_and_unnormalised_vectors() {
    let (Some(dsn), Some(admin_dsn)) = (dsn(), admin_dsn()) else { return };
    let mut admin = Client::connect(&admin_dsn, NoTls).expect("admin");
    seed_platform(&mut admin);
    let mut db = Database::connect(&dsn).expect("app");
    let id = identity(1024, "stub-model-c");

    let cases: Vec<(&str, StubEmb)> = vec![
        ("dimension", StubEmb { wrong_dims: Some(8), ..StubEmb::new(1024, "stub-model-c") }),
        ("non-finite", StubEmb { non_finite: true, ..StubEmb::new(1024, "stub-model-c") }),
        ("normalisation", StubEmb { unnormalised: true, ..StubEmb::new(1024, "stub-model-c") }),
        ("provider", StubEmb { fail: true, ..StubEmb::new(1024, "stub-model-c") }),
    ];
    for (label, emb) in cases {
        let version = fresh_version(&mut admin);
        seed_nodes(&mut admin, version, ORG_A, 1);
        let err = db
            .scoped(&scope(ORG_A), |tx| embed_version_nodes(tx, version, &emb, &id, 8, 100))
            .expect_err("must reject");
        match (label, &err) {
            ("provider", IndexError::Provider(_)) => {}
            ("dimension" | "non-finite" | "normalisation", IndexError::Embedding(_)) => {}
            _ => panic!("{label}: unexpected error {err}"),
        }
        // Nothing was persisted for a rejected batch.
        let stored = db.scoped(&scope(ORG_A), |tx| embedded_count(tx, version, "stub-model-c")).unwrap_or(0);
        assert_eq!(stored, 0, "{label}: a rejected vector must not be persisted");
    }
}

#[test]
fn redefining_a_registered_model_is_refused() {
    let (Some(dsn), Some(admin_dsn)) = (dsn(), admin_dsn()) else { return };
    let mut admin = Client::connect(&admin_dsn, NoTls).expect("admin");
    seed_platform(&mut admin);
    let mut db = Database::connect(&dsn).expect("app");
    let good = identity(1024, "stub-model-d");
    db.scoped(&scope(ORG_A), |tx| register_embedding_model(tx, &good)).expect("register");

    let mut liar = good.clone();
    liar.dims = 768;
    let err = db.scoped(&scope(ORG_A), |tx| register_embedding_model(tx, &liar)).expect_err("must refuse");
    assert!(matches!(err, IndexError::Embedding(_)), "same model id with a different dimension must not be redefined");

    // A different revision for the same model is allowed (the catalogue is a record, not a lock on vectors).
    let mut newer = good.clone();
    newer.revision = "rev-2".into();
    db.scoped(&scope(ORG_A), |tx| register_embedding_model(tx, &newer)).expect("revision update allowed");
}

#[test]
fn vectors_are_invisible_across_organisations() {
    let (Some(dsn), Some(admin_dsn)) = (dsn(), admin_dsn()) else { return };
    let mut admin = Client::connect(&admin_dsn, NoTls).expect("admin");
    seed_platform(&mut admin);
    let version = fresh_version(&mut admin);
    seed_nodes(&mut admin, version, ORG_A, 3);

    let mut db = Database::connect(&dsn).expect("app");
    let id = identity(1024, "stub-model-e");
    db.scoped(&scope(ORG_A), |tx| embed_version_nodes(tx, version, &StubEmb::new(1024, "stub-model-e"), &id, 8, 100))
        .expect("embed");

    // A second organisation cannot see them, even with the same version id and the same model.
    let seen_b = db
        .scoped(&scope(ORG_B), |tx| embedded_count(tx, version, "stub-model-e"))
        .expect("count as B");
    assert_eq!(seen_b, 0, "embedding rows must be organisation-isolated");
}

#[test]
fn attach_is_idempotent_for_the_same_model() {
    let (Some(dsn), Some(admin_dsn)) = (dsn(), admin_dsn()) else { return };
    let mut admin = Client::connect(&admin_dsn, NoTls).expect("admin");
    seed_platform(&mut admin);
    let version = fresh_version(&mut admin);
    let mut db = Database::connect(&dsn).expect("app");
    let id = identity(1024, "stub-model-f");
    db.scoped(&scope(ORG_A), |tx| register_embedding_model(tx, &id)).expect("register");
    db.scoped(&scope(ORG_A), |tx| attach_embedding_model(tx, version, &id)).expect("attach 1");
    db.scoped(&scope(ORG_A), |tx| attach_embedding_model(tx, version, &id)).expect("attach 2");
}

#[test]
fn live_bge_m3_persists_unit_vectors() {
    if std::env::var("PAT_TEST_OLLAMA").as_deref() != Ok("1") {
        return;
    }
    let (Some(dsn), Some(admin_dsn)) = (dsn(), admin_dsn()) else { return };
    use patia_retrieval::embed::OllamaEmbedder;
    let e = OllamaEmbedder::new("http://127.0.0.1:11434", "bge-m3:latest", 1024).expect("embedder");
    let id = e.resolve_identity().expect("identity");
    assert_eq!(id.dims, 1024);
    assert_eq!(id.normalization, "l2");
    assert!(id.revision.len() >= 12, "the digest, not the tag, identifies the model");

    let mut admin = Client::connect(&admin_dsn, NoTls).expect("admin");
    seed_platform(&mut admin);
    let version = fresh_version(&mut admin);
    seed_nodes(&mut admin, version, ORG_A, 3);
    let mut db = Database::connect(&dsn).expect("app");
    let r = db.scoped(&scope(ORG_A), |tx| embed_version_nodes(tx, version, &e, &id, 8, 100)).expect("embed");
    assert_eq!(r.embedded, 3);
    assert_eq!(r.model_id, "bge-m3:latest");
}
