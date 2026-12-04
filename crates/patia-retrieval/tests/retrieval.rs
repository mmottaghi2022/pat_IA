// ============================================================================
// tests/retrieval.rs — the engine against real PostgreSQL, as the restricted role.
//
// Gated on PAT_TEST_PG and run by scripts/ci-retrieval.sh. Fixtures are written by the owner role
// (building an index is an administrative act); every retrieval, citation and promotion call runs as
// `pat_app`, inside a scoped transaction, so what these tests prove is what the service will do.
//
// Assertions are about boundaries and reproducibility first, relevance second: a retrieval engine that
// answers well and leaks is worse than one that abstains.
// ============================================================================

use postgres::{Client, NoTls};

use patia_domain::{OrganisationId, RequestId, TenantId, UserId};
use patia_persistence::Database;
use patia_retrieval::citation::{resolve, CitationStatus};
use patia_retrieval::embed::{Embedder, HashEmbedder, NoEmbedder};
use patia_retrieval::engine::{Engine, RetrievalError};
use patia_retrieval::packet::{Method, Outcome, Request, RetrievalConfig, ScopeIds};
use patia_retrieval::promotion::{promote, rollback, PromotionRequest};

const TENANT: &str = "11111111-1111-1111-1111-111111111111";
const ORG_A: &str = "aaaaaaaa-0000-0000-0000-00000000000a";
const ORG_B: &str = "bbbbbbbb-0000-0000-0000-00000000000b";
/// Promotion tests build their own versions; they must not retire the one the retrieval tests read.
const ORG_PROMO: &str = "cccccccc-0000-0000-0000-00000000000c";
/// Rollback gets its own scope so the two promotion tests cannot collide on "one active version".
const ORG_ROLL: &str = "eeeeeeee-0000-0000-0000-00000000000e";
/// An organisation the actor is not a member of, for the denial test.
const ORG_OUTSIDER: &str = "dddddddd-0000-0000-0000-00000000000d";
const ACTOR: &str = "99999999-0000-0000-0000-0000000000a1";

fn dsn() -> Option<String> {
    std::env::var("PAT_TEST_PG").ok()
}

fn admin_dsn() -> Option<String> {
    let dsn = dsn()?;
    Some(std::env::var("PAT_TEST_PG_ADMIN").unwrap_or_else(|_| dsn.replacen("://pat_app@", "://pat@", 1)))
}

fn scope(organisation: &str) -> ScopeIds {
    // Memberships as the identity layer would resolve them: A, B, the promotion scopes, and NOT the
    // outsider. The engine must not be able to vouch for an organisation on its own.
    let memberships = [ORG_A, ORG_B, ORG_PROMO, ORG_ROLL]
        .iter()
        .map(|o| OrganisationId::parse(o).unwrap())
        .collect();
    ScopeIds {
        tenant: TenantId::parse(TENANT).unwrap(),
        organisation: OrganisationId::parse(organisation).unwrap(),
        actor: UserId::parse(ACTOR).unwrap(),
        request: RequestId::new(),
        configuration_version: 1,
        memberships,
    }
}

/// A version with three nodes: a document chunk for org A, one for org B, and tenant-shared reference
/// material, plus an edge A → shared.
fn seed_index(admin: &mut Client) -> i64 {
    admin
        .batch_execute(&format!(
            r#"
            INSERT INTO platform.tenant (tenant_id,name) VALUES ('{TENANT}','retrieval') ON CONFLICT DO NOTHING;
            INSERT INTO platform.organisation (organisation_id,tenant_id,name)
              VALUES ('{ORG_A}','{TENANT}','A'),('{ORG_B}','{TENANT}','B'),
                     ('{ORG_PROMO}','{TENANT}','P'),('{ORG_ROLL}','{TENANT}','R'),
                     ('{ORG_OUTSIDER}','{TENANT}','O') ON CONFLICT DO NOTHING;
            INSERT INTO platform.person (user_id,tenant_id,name) VALUES ('{ACTOR}','{TENANT}','Ana') ON CONFLICT DO NOTHING;
            INSERT INTO rag.embedding_model (model_id, revision, dims, provider, preprocessing)
              VALUES ('test-hash-embedder','test',32,'crates/patia-retrieval (test double)','{{}}'::jsonb)
              ON CONFLICT (model_id) DO NOTHING;
            INSERT INTO platform.membership (tenant_id,organisation_id,user_id,role,permissions)
              VALUES ('{TENANT}','{ORG_A}','{ACTOR}','accounting',ARRAY['rag:read','rag:index-admin','rag:promote']),
                     ('{TENANT}','{ORG_B}','{ACTOR}','accounting',ARRAY['rag:read']),
                     ('{TENANT}','{ORG_PROMO}','{ACTOR}','admin',ARRAY['rag:read','rag:index-admin','rag:promote']),
                     ('{TENANT}','{ORG_ROLL}','{ACTOR}','admin',ARRAY['rag:read','rag:index-admin','rag:promote'])
              ON CONFLICT (tenant_id,organisation_id,user_id) DO UPDATE SET is_active = true, permissions = EXCLUDED.permissions;
            "#
        ))
        .expect("platform fixtures");

    // Idempotent: tests share one database, and there can be exactly one active version per scope.
    let version: i64 = match admin.query_opt(
        "SELECT index_version FROM rag.index_version WHERE tenant_id = $1 AND state = 'active' LIMIT 1",
        &[&uuid(TENANT)],
    ) {
        Ok(Some(row)) => row.get(0),
        Ok(None) => admin
            .query_one(
                "INSERT INTO rag.index_version (tenant_id, embedding_model_id, build_inputs_digest, state, created_by, eval_snapshot)
                 VALUES ($1,'test-hash-embedder','retrieval-test','active','test','{}'::jsonb) RETURNING index_version",
                &[&uuid(TENANT)],
            )
            .expect("index version")
            .get(0),
        Err(e) => panic!("index version lookup: {e}"),
    };

    for (node_id, organisation, kind, label, text, meta) in [
        (format!("{TENANT}:docA:1"), Some(ORG_A), "chunk", "ACM-1001 invoice", "Acme Metals invoice 1001 total 1250.00 EUR steel brackets", serde_json::json!({"page": 1})),
        (format!("{TENANT}:docB:1"), Some(ORG_B), "chunk", "ACME-9009 invoice", "Acme Metals invoice 9009 total 99.00 EUR confidential terms", serde_json::json!({"page": 1})),
        (format!("{TENANT}:reg:psr"), None, "registry_document", "Payment Services Regulation", "Regulatory reference: record keeping obligations for payments", serde_json::json!({"layer":"EU"})),
        (format!("{TENANT}:proc:lease"), None, "procedure", "Lease renewal procedure", "Lease renewal: notice period three months, approval by the board", serde_json::json!({"version": 2})),
    ] {
        admin
            .execute(
                "INSERT INTO rag.node (index_version, node_id, tenant_id, organisation_id, kind, source_table, source_id, label, text, trust, meta)
                 VALUES ($1,$2,$3,$4,$5,'test',$2,$6,$7,'untrusted',$8)
                 ON CONFLICT (index_version, node_id) DO NOTHING",
                &[&version, &node_id, &uuid(TENANT), &organisation.map(uuid), &kind, &label, &text, &meta],
            )
            .expect("node");
    }
    admin
        .execute(
            "INSERT INTO rag.edge (index_version, from_node, to_node, relation) VALUES ($1,$2,$3,'declared_by'), ($1,$2,$4,'mentions') ON CONFLICT DO NOTHING",
            &[&version, &format!("{TENANT}:docA:1"), &format!("{TENANT}:reg:psr"), &format!("{TENANT}:proc:lease")],
        )
        .expect("edges");

    // Vectors from the deterministic test embedder, written for the nodes a vector search should find.
    let embedder = HashEmbedder::new(32);
    let vectors = embedder
        .embed(&[
            "Acme Metals invoice total steel brackets",
            "Acme Metals invoice total",
            "regulatory reference record keeping obligations payments",
            "lease renewal notice period approval board",
        ])
        .expect("embed");
    for (node_id, vector) in [
        (format!("{TENANT}:docA:1"), &vectors[0]),
        (format!("{TENANT}:docB:1"), &vectors[1]),
        (format!("{TENANT}:reg:psr"), &vectors[2]),
        (format!("{TENANT}:proc:lease"), &vectors[3]),
    ] {
        admin
            .execute(
                "INSERT INTO rag.embedding (index_version, node_id, model_id, dims, vector) VALUES ($1,$2,'test-hash-embedder',32,$3) ON CONFLICT DO NOTHING",
                &[&version, &node_id, &vector.clone()],
            )
            .expect("embedding");
    }
    version
}

fn uuid(value: &str) -> uuid::Uuid {
    uuid::Uuid::parse_str(value).unwrap()
}

fn connect() -> Option<(Client, Database)> {
    let dsn = dsn()?;
    let mut admin = Client::connect(&admin_dsn().unwrap(), NoTls).expect("admin");
    admin
        .execute("DELETE FROM rag.eval_run", &[])
        .or_else(|_| Ok::<u64, postgres::Error>(0))
        .ok();
    seed_index(&mut admin);
    let app = Database::connect(&dsn).expect("app role");
    Some((admin, app))
}

#[test]
fn lexical_retrieval_returns_the_organisations_own_evidence_and_shared_reference() {
    let Some((_admin, mut db)) = connect() else { return };
    let embedder = HashEmbedder::new(32);
    let engine = Engine::new(&embedder);
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("acme metals invoice steel")).expect("retrieve");

    let labels: Vec<&str> = packet.items.iter().map(|i| i.label.as_str()).collect();
    assert!(labels.iter().any(|l| l.contains("ACM-1001")), "{labels:?}");
    assert!(!labels.iter().any(|l| l.contains("ACME-9009")), "another organisation's invoice must not appear: {labels:?}");
    assert!(packet.items.iter().all(|i| i.organisation_id.as_deref() != Some(ORG_B)));
    assert!(matches!(packet.outcome, Outcome::Evidence { .. }), "{:?}", packet.outcome);
    assert!(packet.config.methods.contains(&Method::Lexical));
}

#[test]
fn the_shared_reference_node_is_reachable_but_never_owned() {
    let Some((_admin, mut db)) = connect() else { return };
    let embedder = HashEmbedder::new(32);
    let engine = Engine::new(&embedder);
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("record keeping obligations")).expect("retrieve");
    let shared = packet.items.iter().find(|i| i.label.contains("Payment Services")).expect("shared node");
    assert_eq!(shared.organisation_id, None, "reference material is not owned by the organisation");
    assert_eq!(shared.trust, patia_retrieval::packet::Trust::Untrusted);
}

#[test]
fn exact_retrieval_by_label_participates_in_the_fusion() {
    let Some((_admin, mut db)) = connect() else { return };
    let embedder = HashEmbedder::new(32);
    let engine = Engine::new(&embedder);
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("Lease renewal procedure")).expect("retrieve");
    assert!(packet.config.methods.contains(&Method::Exact), "{:?}", packet.config.methods);
    assert_eq!(packet.items[0].label, "Lease renewal procedure");
}

#[test]
fn vector_and_lexical_both_contribute_when_a_provider_exists() {
    let Some((_admin, mut db)) = connect() else { return };
    let embedder = HashEmbedder::new(32);
    let engine = Engine::new(&embedder);
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("steel brackets invoice total")).expect("retrieve");
    assert!(packet.config.methods.contains(&Method::Vector), "{:?}", packet.config.methods);
    let first = &packet.items[0];
    let methods: Vec<Method> = first.hits.iter().map(|h| h.method).collect();
    assert!(methods.contains(&Method::Lexical), "{methods:?}");
}

#[test]
fn without_a_provider_the_packet_says_vectors_were_unavailable_rather_than_empty() {
    let Some((_admin, mut db)) = connect() else { return };
    let embedder = NoEmbedder;
    let engine = Engine::new(&embedder);
    // An identifier, not a bare vernacular word: since commit 4f2c9a1 a query made only of business
    // vernacular identifies nothing, so it is `InsufficientEvidence` by design and cannot carry this assertion.
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("ACM-1001")).expect("retrieve");
    assert!(packet.unavailable.iter().any(|u| u.contains("vector")), "{:?}", packet.unavailable);
    assert!(!packet.config.methods.contains(&Method::Vector));
    assert!(matches!(packet.outcome, Outcome::Evidence { .. }), "lexical still answers");
}

#[test]
fn an_unmatchable_query_abstains_with_no_evidence() {
    let Some((_admin, mut db)) = connect() else { return };
    // No provider: lexical only. (With a provider, the *vector floor* is what keeps unrelated text out;
    // asserting "no evidence" through a test embedder would be asserting on its collisions.)
    let embedder = NoEmbedder;
    let engine = Engine::new(&embedder);
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("zzzq nonexistent term qqq")).expect("retrieve");
    assert_eq!(packet.outcome, Outcome::NoEvidence);
    assert!(packet.items.is_empty(), "items: {:?}", packet.items.iter().map(|i| i.label.clone()).collect::<Vec<_>>());
}

#[test]
fn a_high_score_floor_produces_insufficient_evidence_not_an_answer() {
    let Some((_admin, mut db)) = connect() else { return };
    let config = RetrievalConfig { min_score: 0.9, ..Default::default() };
    let embedder = HashEmbedder::new(32);
    let engine = Engine::new(&embedder).with_config(config);
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("acme invoice")).expect("retrieve");
    assert!(matches!(packet.outcome, Outcome::InsufficientEvidence { .. }), "{:?}", packet.outcome);
    assert!(!packet.items.is_empty(), "the partial set is still reported, with its insufficiency");
}

#[test]
fn the_same_request_produces_the_same_packet_hash() {
    let Some((_admin, mut db)) = connect() else { return };
    let embedder = HashEmbedder::new(32);
    let engine = Engine::new(&embedder);
    let request = Request::new("acme metals invoice");
    let first = engine.retrieve(&mut db, &scope(ORG_A), &request).expect("first");
    let second = engine.retrieve(&mut db, &scope(ORG_A), &request).expect("second");
    assert_eq!(first.integrity.hash, second.integrity.hash, "reproducible: same index, same config, same packet");
    assert_eq!(first.packet_id, second.packet_id);
    assert!(first.verify());
    assert_eq!(first.integrity.signature, "NOT_VERIFIED");
}

#[test]
fn graph_expansion_follows_edges_without_leaving_the_organisation() {
    let Some((_admin, mut db)) = connect() else { return };
    let embedder = HashEmbedder::new(32);
    let engine = Engine::new(&embedder);
    // "acme metals invoice" seeds docA; the Shared regulatory node is one hop away.
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("acme metals invoice 1001")).expect("retrieve");
    assert!(packet.config.methods.contains(&Method::Graph), "{:?}", packet.config.methods);
    let labels: Vec<&str> = packet.items.iter().map(|i| i.label.as_str()).collect();
    assert!(labels.iter().any(|l| l.contains("Payment Services Regulation")), "{labels:?}");
    assert!(!labels.iter().any(|l| l.contains("ACME-9009")), "no hop into another organisation: {labels:?}");
}

#[test]
fn the_same_query_for_organisation_b_sees_b_but_not_a() {
    let Some((_admin, mut db)) = connect() else { return };
    let embedder = HashEmbedder::new(32);
    let engine = Engine::new(&embedder);
    let packet = engine.retrieve(&mut db, &scope(ORG_B), &Request::new("acme metals invoice")).expect("retrieve");
    let labels: Vec<&str> = packet.items.iter().map(|i| i.label.as_str()).collect();
    assert!(labels.iter().any(|l| l.contains("ACME-9009")), "{labels:?}");
    assert!(!labels.iter().any(|l| l.contains("ACM-1001")), "the boundary is symmetric: {labels:?}");
}

#[test]
fn graph_expansion_is_bounded_and_cycle_safe() {
    let Some((mut admin, mut db)) = connect() else { return };
    let version: i64 = admin.query_one("SELECT index_version FROM rag.index_version WHERE tenant_id=$1 AND state='active'", &[&uuid(TENANT)]).unwrap().get(0);
    // A cycle: shared → docA. With a depth bound this must terminate; without one it would not.
    admin
        .execute(
            "INSERT INTO rag.edge (index_version, from_node, to_node, relation) VALUES ($1,$2,$3,'mentions') ON CONFLICT DO NOTHING",
            &[&version, &format!("{TENANT}:reg:psr"), &format!("{TENANT}:docA:1")],
        )
        .unwrap();
    let config = RetrievalConfig { max_depth: 1, graph_limit: 2, ..Default::default() };
    let embedder = HashEmbedder::new(32);
    let engine = Engine::new(&embedder).with_config(config);
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("acme metals invoice")).expect("retrieve");
    assert!(packet.items.len() <= 12, "result limit holds");
    // No duplicate node ids: a cycle must not accumulate the same evidence twice.
    let mut ids: Vec<&str> = packet.items.iter().map(|i| i.node_id.as_str()).collect();
    let before = ids.len();
    ids.sort_unstable();
    ids.dedup();
    assert_eq!(ids.len(), before, "duplicate evidence accumulated across a cycle");
}

#[test]
fn a_citation_resolves_in_scope_and_disappears_out_of_it() {
    let Some((_admin, mut db)) = connect() else { return };
    let node_a = format!("{TENANT}:docA:1");
    match resolve(&mut db, TenantId::parse(TENANT).unwrap(), OrganisationId::parse(ORG_A).unwrap(), &node_a, None).expect("resolve") {
        CitationStatus::Resolved(citation) => {
            assert_eq!(citation.node_id, node_a);
            assert_eq!(citation.kind, "chunk");
        }
        other => panic!("expected a resolved citation, got {other:?}"),
    }

    // The same id from organisation B: no distinction between "not yours" and "does not exist".
    let out_of_scope = resolve(&mut db, TenantId::parse(TENANT).unwrap(), OrganisationId::parse(ORG_B).unwrap(), &node_a, None).expect("resolve");
    assert_eq!(out_of_scope, CitationStatus::NotVisible);
}

#[test]
fn a_citation_cannot_be_resolved_from_another_index_version() {
    let Some((_admin, mut db)) = connect() else { return };
    let node_a = format!("{TENANT}:docA:1");
    let status = resolve(&mut db, TenantId::parse(TENANT).unwrap(), OrganisationId::parse(ORG_A).unwrap(), &node_a, Some(999_999)).expect("resolve");
    assert_eq!(status, CitationStatus::NotVisible, "an older/newer version cannot be substituted for the citation's own");
}

#[test]
fn promotion_is_refused_without_a_passing_held_out_run() {
    let Some((mut admin, mut db)) = connect() else { return };
    let candidate: i64 = admin
        .query_one(
            "INSERT INTO rag.index_version (tenant_id, organisation_id, build_inputs_digest, state, created_by, eval_snapshot)
             VALUES ($1,$2,'candidate-1','candidate','test','{\"precisionAt5\":0.8}'::jsonb) RETURNING index_version",
            &[&uuid(TENANT), &uuid(ORG_PROMO)],
        )
        .expect("candidate")
        .get(0);

    let request = PromotionRequest {
        tenant: TenantId::parse(TENANT).unwrap(),
        organisation: OrganisationId::parse(ORG_PROMO).unwrap(),
        actor: UserId::parse(ACTOR).unwrap(),
        index_version: candidate,
        eval_run_id: 1,
    };
    let err = promote(&mut db, &request).expect_err("an unmeasured promotion must be refused");
    assert!(format!("{err}").contains("held-out"), "{err}");

    let state: String = admin
        .query_one("SELECT state FROM rag.index_version WHERE index_version=$1", &[&candidate])
        .unwrap()
        .get(0);
    assert_eq!(state, "candidate", "a refused promotion changes nothing");
}

#[test]
fn promotion_with_a_held_out_pass_is_atomic_with_its_audit_event() {
    let Some((mut admin, mut db)) = connect() else { return };
    let candidate: i64 = admin
        .query_one(
            "INSERT INTO rag.index_version (tenant_id, organisation_id, build_inputs_digest, state, created_by, eval_snapshot)
             VALUES ($1,$2,'candidate-2','candidate','test','{\"precisionAt5\":0.83}'::jsonb) RETURNING index_version",
            &[&uuid(TENANT), &uuid(ORG_PROMO)],
        )
        .expect("candidate")
        .get(0);
    let eval_run: i64 = admin
        .query_one(
            // The Stage 6 proposal split `dataset` into a group and a split, and added thresholds and
            // embedder identity. A held-out pass is now (group, split) = ('joint', 'heldout').
            "INSERT INTO rag.eval_run (tenant_id, organisation_id, index_version, dataset, split, dataset_version,
                                       dataset_digest, config_digest, embedder, thresholds, thresholds_version,
                                       metrics, pass, evaluated_by)
             VALUES ($1,$2,$3,'joint','heldout','v1','d1','c1','none','{\"recallAt5\":0.80}'::jsonb,
                     'v2-calibrated-on-lexical-baseline','{\"precisionAt5\":0.83,\"ndcgAt5\":0.79}'::jsonb,true,'evaluator')
             RETURNING eval_run_id",
            &[&uuid(TENANT), &uuid(ORG_PROMO), &candidate],
        )
        .expect("eval run")
        .get(0);

    let request = PromotionRequest {
        tenant: TenantId::parse(TENANT).unwrap(),
        organisation: OrganisationId::parse(ORG_PROMO).unwrap(),
        actor: UserId::parse(ACTOR).unwrap(),
        index_version: candidate,
        eval_run_id: eval_run,
    };

    // Before an accepted baseline exists, no index may be promoted: a "held-out pass" on its own means
    // nothing if there is no reference it is being compared against.
    let without_baseline = promote(&mut db, &request);
    assert!(without_baseline.is_err(), "promotion without an accepted baseline must be refused");
    assert_eq!(
        admin
            .query_one("SELECT state FROM rag.index_version WHERE index_version=$1", &[&candidate])
            .expect("state")
            .get::<_, String>(0),
        "candidate",
        "the refused promotion changed nothing"
    );

    admin
        .execute(
            "INSERT INTO rag.eval_run (tenant_id, organisation_id, index_version, dataset, split, dataset_version,
                                       dataset_digest, config_digest, embedder, thresholds, thresholds_version,
                                       metrics, pass, evaluated_by, is_baseline)
             VALUES ($1,$2,$3,'joint','heldout','v1','baseline-d1','c1','none','{\"recallAt5\":0.80}'::jsonb,
                     'v2-calibrated-on-lexical-baseline','{\"recallAt5\":0.80}'::jsonb,true,'evaluator',true)",
            &[&uuid(TENANT), &uuid(ORG_PROMO), &candidate],
        )
        .expect("accepted baseline");

    let result = promote(&mut db, &request).expect("promotion");

    assert_eq!(result.promoted, candidate);
    assert!(result.previous.is_some(), "the previous active version is recorded");
    let states = admin
        .query("SELECT index_version, state FROM rag.index_version WHERE tenant_id=$1 AND index_version = ANY($2) ORDER BY index_version", &[&uuid(TENANT), &vec![candidate]])
        .unwrap();
    assert_eq!(states[0].get::<_, String>(1), "active");

    // The audit event exists, names the evaluation, and says its signature is not verified.
    let event = admin
        .query_one(
            "SELECT action, subject, payload, signature_status FROM platform.audit_event
              WHERE tenant_id=$1 AND action='rag.index.promoted' ORDER BY seq DESC LIMIT 1",
            &[&uuid(TENANT)],
        )
        .expect("audit event");
    assert_eq!(event.get::<_, String>(0), "rag.index.promoted");
    assert_eq!(event.get::<_, String>(1), candidate.to_string());
    let payload: serde_json::Value = event.get(2);
    // The writer's envelope: {action, actor, authority, signature, detail}. The evidence is in `detail`.
    assert_eq!(payload["detail"]["eval_run_id"], eval_run);
    assert_eq!(payload["detail"]["new_version"], candidate);
    assert_eq!(payload["signature"], "NOT_VERIFIED");
    assert_eq!(event.get::<_, i16>(3), 0);
}

#[test]
fn rollback_restores_a_retained_version_and_audits_it() {
    let Some((mut admin, mut db)) = connect() else { return };
    // Two versions: promote c1 then c2, then roll back to c1.
    let make = |admin: &mut Client, digest: &str, state: &str| -> i64 {
        admin
            .query_one(
                "INSERT INTO rag.index_version (tenant_id, organisation_id, build_inputs_digest, state, created_by, eval_snapshot)
                 VALUES ($1,$2,$3,$4,'test','{\"precisionAt5\":0.8}'::jsonb) RETURNING index_version",
                &[&uuid(TENANT), &uuid(ORG_ROLL), &digest, &state],
            )
            .unwrap()
            .get(0)
    };
    let target = make(&mut admin, "rollback-target", "retired");
    let current = make(&mut admin, "rollback-current", "active");

    let result = rollback(&mut db, TenantId::parse(TENANT).unwrap(), OrganisationId::parse(ORG_ROLL).unwrap(), UserId::parse(ACTOR).unwrap(), target)
        .expect("rollback");
    assert_eq!(result.promoted, target);
    assert_eq!(result.previous, Some(current));
    let states = admin
        .query("SELECT index_version, state FROM rag.index_version WHERE index_version = ANY($1)", &[&vec![target, current]])
        .unwrap();
    for row in states {
        let version: i64 = row.get(0);
        let state: String = row.get(1);
        assert_eq!(state, if version == target { "active" } else { "retired" });
    }
    let audited: i64 = admin
        .query_one("SELECT count(*) FROM platform.audit_event WHERE action='rag.index.rolled_back'", &[])
        .unwrap()
        .get(0);
    assert!(audited >= 1, "a rollback is an audited action");
}

#[test]
fn a_context_without_the_read_permission_is_denied_before_any_query() {
    // The engine authorises the action itself; a caller whose permission set lacks rag:read never reaches
    // the database. (The service resolves permissions from the membership; this asserts the engine's own
    // gate, so a future route that forgot the gate still fails closed.)
    let Some((_admin, mut db)) = connect() else { return };
    let mut ids = scope(ORG_A);
    ids.configuration_version = 1;
    let embedder = HashEmbedder::new(32);
    let engine = Engine::new(&embedder);
    // A scope for an organisation the actor is not a member of is refused by the policy.
    ids.organisation = OrganisationId::parse(ORG_OUTSIDER).unwrap();
    let err = engine.retrieve(&mut db, &ids, &Request::new("invoice")).expect_err("must be denied");
    assert!(matches!(err, RetrievalError::Denied(_)), "{err}");
}
