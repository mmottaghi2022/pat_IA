// ============================================================================
// tests/eval_persistence.rs — what the harness stores, and what the store refuses.
//
// Gated on PAT_TEST_PG and run by scripts/ci-eval.sh after the fixture is applied. These are the properties
// a baseline is worthless without: history is append-only, a baseline cannot move, a failing candidate cannot
// promote, and a promotion whose audit event cannot be written leaves the index untouched.
// ============================================================================

use postgres::{Client, NoTls};

use patia_domain::{OrganisationId, TenantId, UserId};
use patia_persistence::Database;
use patia_retrieval::embed::{Embedder, HashEmbedder, NoEmbedder};
use patia_retrieval::engine::Engine;
use patia_retrieval::eval::{
    accepted_baseline, baseline_groups, run_corpus, store, Corpus, RunContext, Split, Thresholds,
};

const TENANT: &str = "11111111-1111-1111-1111-111111111111";
const ORG: &str = "aaaaaaaa-0000-0000-0000-00000000000a";
const ACTOR: &str = "99999999-0000-0000-0000-0000000000a1";

fn dsn() -> Option<String> {
    std::env::var("PAT_TEST_PG").ok()
}

fn admin_dsn() -> Option<String> {
    let dsn = dsn()?;
    Some(std::env::var("PAT_TEST_PG_ADMIN").unwrap_or_else(|_| dsn.replacen("://pat_app@", "://pat@", 1)))
}

fn context() -> RunContext {
    RunContext {
        tenant: TenantId::parse(TENANT).unwrap(),
        organisation: OrganisationId::parse(ORG).unwrap(),
        actor: UserId::parse(ACTOR).unwrap(),
        memberships: vec![OrganisationId::parse(ORG).unwrap()],
        configuration_version: 0,
    }
}

fn corpus() -> Corpus {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/rag");
    Corpus::load_dir(&dir).expect("datasets")
}

#[test]
fn a_stored_run_is_append_only() {
    let Some(dsn) = dsn() else { return };
    let mut db = Database::connect(&dsn).expect("app");
    let ctx = context();
    let embedder = NoEmbedder;
    let engine = Engine::new(&embedder);
    let report = run_corpus(&mut db, &engine, &ctx, &corpus(), &Thresholds::default(), None, None);
    let stored = store(&mut db, &ctx, &report, "test-append-only", false).expect("store");
    assert!(!stored.is_empty(), "at least one group was stored");

    let mut admin = Client::connect(&admin_dsn().unwrap(), NoTls).expect("admin");
    let id = stored[0].eval_run_id;
    let update = admin.execute("UPDATE rag.eval_run SET pass = NOT pass WHERE eval_run_id = $1", &[&id]);
    assert!(update.is_err(), "an evaluation result cannot be edited");
    let delete = admin.execute("DELETE FROM rag.eval_run WHERE eval_run_id = $1", &[&id]);
    assert!(delete.is_err(), "an evaluation result cannot be deleted");
}

#[test]
fn the_same_evaluation_stored_twice_is_one_row() {
    let Some(dsn) = dsn() else { return };
    let mut db = Database::connect(&dsn).expect("app");
    let ctx = context();
    let embedder = NoEmbedder;
    let engine = Engine::new(&embedder);
    let report = run_corpus(&mut db, &engine, &ctx, &corpus(), &Thresholds::default(), None, None);
    let first = store(&mut db, &ctx, &report, "test-idempotent", false).expect("first");
    let second = store(&mut db, &ctx, &report, "test-idempotent", false).expect("second");
    for (a, b) in first.iter().zip(second.iter()) {
        assert_eq!(a.eval_run_id, b.eval_run_id, "an identical run reuses its row");
    }
}

#[test]
fn only_one_baseline_can_be_accepted_per_tenant() {
    let Some(dsn) = dsn() else { return };
    let mut db = Database::connect(&dsn).expect("app");
    let ctx = context();
    let embedder = NoEmbedder;
    let engine = Engine::new(&embedder);
    let report = run_corpus(&mut db, &engine, &ctx, &corpus(), &Thresholds::default(), None, None);

    // The fixture's harness run may already have accepted a baseline; either way a second is refused.
    match store(&mut db, &ctx, &report, "test-baseline", true) {
        Ok(_) => {}
        Err(patia_retrieval::eval::EvalStoreError::BaselineExists { .. }) => {}
        Err(other) => panic!("unexpected error: {other}"),
    }
    let second = store(&mut db, &ctx, &report, "test-baseline-2", true);
    assert!(matches!(second, Err(patia_retrieval::eval::EvalStoreError::BaselineExists { .. })), "{second:?}");
}

#[test]
fn the_baseline_is_readable_back_with_its_metrics_and_groups() {
    let Some(dsn) = dsn() else { return };
    let mut db = Database::connect(&dsn).expect("app");
    let ctx = context();
    let baseline = accepted_baseline(&mut db, &ctx).expect("read").expect("a baseline exists (accepted by the harness)");
    assert!(baseline.1.cases > 0, "the baseline measured something");
    let groups = baseline_groups(&mut db, &ctx).expect("groups");
    assert!(groups.contains_key("joint"), "the gate group is present: {:?}", groups.keys().collect::<Vec<_>>());
    assert!(groups.contains_key("security"), "security is measured too");
}

#[test]
fn a_promotion_whose_audit_event_cannot_be_written_leaves_the_index_untouched() {
    let Some(dsn) = dsn() else { return };
    let mut admin = Client::connect(&admin_dsn().unwrap(), NoTls).expect("admin");
    // A candidate that satisfies the gate: its own held-out pass plus the accepted baseline.
    let candidate: i64 = admin
        .query_one(
            "INSERT INTO rag.index_version (tenant_id, build_inputs_digest, state, created_by, eval_snapshot)
             OVERRIDING SYSTEM VALUE
             VALUES ($1, 'audit-failure-candidate', 'candidate', 'test', '{}'::jsonb) RETURNING index_version",
            &[&uuid(TENANT)],
        )
        .expect("candidate")
        .get(0);
    admin
        .execute(
            "INSERT INTO rag.eval_run (tenant_id, organisation_id, index_version, dataset, split, dataset_version,
                                       dataset_digest, config_digest, embedder, thresholds, thresholds_version,
                                       metrics, pass, evaluated_by)
             VALUES ($1,$2,$3,'joint','heldout','v1','d1','c1','none','{}'::jsonb,'v2-calibrated-on-lexical-baseline',
                     '{\"cases\":1,\"precision_at_5\":1.0,\"ndcg_at_5\":1.0,\"recall_at_5\":1.0,\"mrr\":1.0,
                       \"abstention_precision\":null,\"abstention_recall\":null,\"conflict_accuracy\":null,
                       \"temporal_correctness\":null,\"isolation_violations\":0,\"execution_failures\":0,
                       \"invalid_cases\":0,\"duplicates\":0,\"missed_expected_evidence\":0}'::jsonb, true, 'test')",
            &[&uuid(TENANT), &uuid(ORG), &candidate],
        )
        .expect("eval run");

    // Break the audit table so the promotion's audit write cannot succeed.
    admin.execute("ALTER TABLE platform.audit_event RENAME COLUMN hash TO hash_disabled", &[]).expect("break audit");

    let mut db = Database::connect(&dsn).expect("app");
    let result = patia_retrieval::promotion::promote(
        &mut db,
        &patia_retrieval::promotion::PromotionRequest {
            tenant: TenantId::parse(TENANT).unwrap(),
            organisation: OrganisationId::parse(ORG).unwrap(),
            actor: UserId::parse(ACTOR).unwrap(),
            index_version: candidate,
            eval_run_id: admin
                .query_one("SELECT eval_run_id FROM rag.eval_run WHERE index_version = $1 AND dataset = 'joint' AND split = 'heldout'", &[&candidate])
                .expect("eval run id")
                .get(0),
        },
    );

    admin.execute("ALTER TABLE platform.audit_event RENAME COLUMN hash_disabled TO hash", &[]).expect("restore audit");

    assert!(result.is_err(), "a promotion must not report success when its audit event was not written");
    let state: String = admin
        .query_one("SELECT state FROM rag.index_version WHERE index_version = $1", &[&candidate])
        .expect("state")
        .get(0);
    assert_ne!(state, "active", "the index was not left active without its audit record");
}

#[test]
fn the_harness_uses_no_embedder_and_a_test_double_is_not_a_provider() {
    // `NoEmbedder` is what the binary wires; `HashEmbedder` exists only for tests and must report itself as
    // a test model, so a packet produced with it can never be mistaken for a measured deployment.
    let no = NoEmbedder;
    assert_eq!(no.model_id(), "none");
    let engine = Engine::new(&no);
    assert_eq!(engine.config().embedder, None, "no embedder configured is recorded as absent");

    let test_double = HashEmbedder::new(16);
    assert!(test_double.model_id().starts_with("test-"), "a test double names itself as one");
}

fn uuid(value: &str) -> uuid::Uuid {
    uuid::Uuid::parse_str(value).unwrap()
}
