// ============================================================================
// tests/indexing_jobs.rs — the job lifecycle, on real PostgreSQL, as the restricted role.
//
// Covers the properties that only a database can prove: atomic claiming under concurrency, lease expiry and
// reclaim, ownership loss, idempotent re-delivery, retry classification and bounded attempts, cross-organisation
// isolation of jobs and results, and the complete path from a real document fixture to a cited conflict packet.
// ============================================================================

use std::process::Command;

use postgres::{Client, NoTls};
use serde_json::Value;

use patia_domain::{OrganisationId, RequestId, TenantId, UserId};
use patia_persistence::scoped::Scope;
use patia_persistence::Database;
use patia_retrieval::embed::NoEmbedder;
use patia_retrieval::engine::Engine;
use patia_retrieval::index::{self, ClaimBundle};
use patia_retrieval::jobs::{
    self, count_jobs, idempotency_key, FailureClass, IndexDocumentJob, JobError, JobState, RetryPolicy,
};
use patia_retrieval::packet::{Outcome, Request, ScopeIds};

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
fn org(id: &str) -> OrganisationId {
    OrganisationId::parse(id).unwrap()
}
fn scope(id: &str) -> Scope {
    Scope::organisation(TenantId::parse(TENANT).unwrap(), org(id))
}
fn scope_ids(id: &str) -> ScopeIds {
    ScopeIds {
        tenant: TenantId::parse(TENANT).unwrap(),
        organisation: org(id),
        actor: UserId::parse(ACTOR).unwrap(),
        request: RequestId::new(),
        configuration_version: 0,
        memberships: [ORG_A, ORG_B].iter().map(|o| org(o)).collect(),
    }
}

fn seed(admin: &mut Client) {
    admin
        .batch_execute(&format!(
            r#"
            INSERT INTO platform.tenant (tenant_id,name) VALUES ('{TENANT}','jobs') ON CONFLICT DO NOTHING;
            INSERT INTO platform.organisation (organisation_id,tenant_id,name)
              VALUES ('{ORG_A}','{TENANT}','A'),('{ORG_B}','{TENANT}','B') ON CONFLICT DO NOTHING;
            INSERT INTO platform.person (user_id,tenant_id,name) VALUES ('{ACTOR}','{TENANT}','Ana')
              ON CONFLICT DO NOTHING;
            INSERT INTO platform.membership (tenant_id,organisation_id,user_id,role,permissions)
              VALUES ('{TENANT}','{ORG_A}','{ACTOR}','accounting',ARRAY['rag:read']),
                     ('{TENANT}','{ORG_B}','{ACTOR}','accounting',ARRAY['rag:read'])
              ON CONFLICT (tenant_id,organisation_id,user_id) DO UPDATE SET is_active = true;
            "#
        ))
        .expect("platform");
    admin
        .execute(
            "INSERT INTO rag.index_version (tenant_id, build_inputs_digest, state, created_by, eval_snapshot)
             VALUES ($1,'jobs-test','active','test','{}'::jsonb) ON CONFLICT DO NOTHING",
            &[&uuid(TENANT)],
        )
        .ok();
    // Jobs and claim rows are per-test state.
    admin.execute("DELETE FROM platform.event_outbox", &[]).expect("clear outbox");
    admin.execute("DELETE FROM rag.node WHERE source_table = 'documents'", &[]).expect("clear claims");
}

fn connect() -> Option<(Client, Database)> {
    let dsn = dsn()?;
    let mut admin = Client::connect(&admin_dsn().unwrap(), NoTls).expect("admin");
    seed(&mut admin);
    Some((admin, Database::connect(&dsn).expect("app role")))
}

/// The real pipeline: conversion artifact -> extract.js -> claims.js -> bundle.
fn pipeline_bundle(document: &str, organisation: &str, revision: Option<&str>) -> ClaimBundle {
    let script = r#"
const fs = require("node:fs");
const ex = require("./documents/extract.js");
const claims = require("./documents/claims.js");
const [name, org, revision] = process.argv.slice(1);
(async () => {
  const md = fs.readFileSync(`tests/fixtures/corpus/md/${name}.md`, "utf8");
  const doclingJson = JSON.parse(fs.readFileSync(`tests/fixtures/corpus/json/${name}.json`, "utf8"));
  const extraction = await ex.extract({ doclingJson, markdown: md, filename: `${name}.pdf`, pageCount: 1 });
  process.stdout.write(JSON.stringify(claims.buildBundle({
    documentId: name + ".pdf",
    tenantId: "11111111-1111-1111-1111-111111111111",
    organisationId: org,
    revision: revision === "none" ? null : revision,
    extraction,
  })));
})().catch((e) => { console.error(e); process.exit(1); });
"#;
    let out = Command::new("node")
        .arg("-e").arg(script)
        .arg(document).arg(organisation).arg(revision.unwrap_or("none"))
        .current_dir(env!("CARGO_MANIFEST_DIR").to_string() + "/../..")
        .output()
        .expect("run pipeline");
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    serde_json::from_slice(&out.stdout).expect("bundle")
}

fn enqueue_bundle(db: &mut Database, org_id: &str, bundle: &ClaimBundle) -> bool {
    let job = IndexDocumentJob {
        document_id: bundle.document.document_id.clone(),
        revision: bundle.document.revision.clone(),
        claims_artifact: format!("{}/claims.json", bundle.document.document_id),
        claims_digest: bundle.content_sha256.clone(),
        processing_version: 1,
    };
    db.scoped(&scope(org_id), |tx| jobs::enqueue(tx, org(org_id), &job)).expect("enqueue")
}

#[test]
fn a_notification_creates_one_job_and_repeats_are_absorbed() {
    let Some((_admin, mut db)) = connect() else { return };
    let bundle = pipeline_bundle("acme-inv-1001", ORG_A, Some("r1"));
    assert!(enqueue_bundle(&mut db, ORG_A, &bundle), "first notification creates a job");
    assert!(!enqueue_bundle(&mut db, ORG_A, &bundle), "the same notification is absorbed by the idempotency key");
    assert_eq!(count_jobs(&mut db, scope(ORG_A), JobState::Pending).expect("count"), 1);
}

#[test]
fn two_workers_claim_different_jobs_and_never_the_same_one() {
    let Some((_admin, mut db)) = connect() else { return };
    for (doc, rev) in [("acme-inv-1001", "r1"), ("acme-inv-1002-multipage", "r1"), ("acme-inv-9999", "r1")] {
        if doc == "acme-inv-9999" {
            continue; // no fixture for that name
        }
        let bundle = pipeline_bundle(doc, ORG_A, Some(rev));
        enqueue_bundle(&mut db, ORG_A, &bundle);
    }
    let policy = RetryPolicy::default();
    let a = db
        .scoped(&scope(ORG_A), |tx| jobs::claim_jobs(tx, org(ORG_A), "worker-a", 2, policy.lease_secs))
        .expect("a claims");
    let b = db
        .scoped(&scope(ORG_A), |tx| jobs::claim_jobs(tx, org(ORG_A), "worker-b", 2, policy.lease_secs))
        .expect("b claims");
    assert_eq!(a.len(), 2);
    assert_eq!(b.len(), 0, "the second worker takes nothing: the first holds both leases");
    assert!(a.iter().all(|j| j.attempts == 1), "an attempt is counted at claim time");
}

#[test]
fn an_expired_lease_is_reclaimed_and_the_previous_owner_cannot_complete_it() {
    let Some((mut admin, mut db)) = connect() else { return };
    let bundle = pipeline_bundle("acme-inv-1001", ORG_A, Some("r1"));
    enqueue_bundle(&mut db, ORG_A, &bundle);
    let job = db
        .scoped(&scope(ORG_A), |tx| jobs::claim_jobs(tx, org(ORG_A), "worker-a", 1, 60))
        .expect("claim")
        .pop()
        .expect("one job");

    // The first worker stalls past its lease (the same state a crash leaves).
    admin
        .execute(
            "UPDATE platform.event_outbox SET lease_until = now() - interval '1 minute' WHERE outbox_id = $1",
            &[&job.outbox_id],
        )
        .expect("expire lease");

    let reclaimed = db
        .scoped(&scope(ORG_A), |tx| jobs::claim_jobs(tx, org(ORG_A), "worker-b", 1, 60))
        .expect("reclaim");
    assert_eq!(reclaimed.len(), 1, "an expired lease makes the job claimable again");
    assert_eq!(reclaimed[0].attempts, 2);

    // The original owner has lost ownership: it must not be able to declare success.
    let completed = db
        .scoped(&scope(ORG_A), |tx| jobs::complete(tx, job.outbox_id, "worker-a"))
        .expect("complete attempt");
    assert!(!completed, "a worker that lost its lease cannot complete the job");

    // The current owner can.
    assert!(db.scoped(&scope(ORG_A), |tx| jobs::complete(tx, job.outbox_id, "worker-b")).expect("complete"));
    assert_eq!(count_jobs(&mut db, scope(ORG_A), JobState::Delivered).expect("count"), 1);
}

#[test]
fn a_transient_failure_is_retried_with_bounded_backoff_and_a_permanent_one_is_not() {
    let Some((_admin, mut db)) = connect() else { return };
    let bundle = pipeline_bundle("acme-inv-1001", ORG_A, Some("r1"));
    enqueue_bundle(&mut db, ORG_A, &bundle);
    let policy = RetryPolicy { max_attempts: 3, base_delay_secs: 5, max_delay_secs: 20, lease_secs: 60 };

    let job = db.scoped(&scope(ORG_A), |tx| jobs::claim_jobs(tx, org(ORG_A), "w", 1, 60)).expect("claim").pop().unwrap();
    let outcome = db
        .scoped(&scope(ORG_A), |tx| jobs::fail(tx, job.outbox_id, "w", FailureClass::Transient, "connection reset", policy))
        .expect("fail");
    assert_eq!(outcome.state, JobState::Pending);
    assert_eq!(outcome.when_secs, Some(5), "retry delay is bounded and visible");

    // Not yet due: backoff is respected rather than retried immediately.
    let early = db.scoped(&scope(ORG_A), |tx| jobs::claim_jobs(tx, org(ORG_A), "w", 1, 60)).expect("claim");
    assert_eq!(early.len(), 0, "a delayed job is not claimable before its time");

    // Exhaust attempts: the job becomes terminal, not endlessly retried.
    for _ in 0..3 {
        db.scoped(&scope(ORG_A), |tx| -> Result<(), jobs::JobError> {
            tx.execute("UPDATE platform.event_outbox SET next_attempt_at = now() - interval '1 minute'", &[])
                .map_err(|e| jobs::JobError::Database(patia_persistence::DbError::from(e)))?;
            Ok(())
        })
        .expect("make due");
        let claimed = db.scoped(&scope(ORG_A), |tx| jobs::claim_jobs(tx, org(ORG_A), "w", 1, 60)).expect("claim");
        if claimed.is_empty() {
            break;
        }
        db.scoped(&scope(ORG_A), |tx| {
            jobs::fail(tx, claimed[0].outbox_id, "w", FailureClass::Transient, "still down", policy)
        })
        .expect("fail");
    }
    let view = db
        .scoped(&scope(ORG_A), |tx| jobs::job_view(tx, org(ORG_A), &bundle.document.document_id))
        .expect("view")
        .expect("job exists");
    assert_eq!(view.state, "abandoned", "max attempts is enforced: {view:?}");
    assert!(view.last_error.is_some(), "a failed job stays inspectable");

    // A permanent failure is never retried, whatever the attempt count.
    let second = pipeline_bundle("acme-inv-1002-multipage", ORG_A, Some("r1"));
    enqueue_bundle(&mut db, ORG_A, &second);
    let job = db.scoped(&scope(ORG_A), |tx| jobs::claim_jobs(tx, org(ORG_A), "w", 1, 60)).expect("claim").pop().unwrap();
    let outcome = db
        .scoped(&scope(ORG_A), |tx| jobs::fail(tx, job.outbox_id, "w", FailureClass::Permanent, "digest mismatch", policy))
        .expect("fail");
    assert_eq!(outcome.state, JobState::Abandoned);
    assert_eq!(outcome.when_secs, None, "a validation failure is not retried as an outage");
}

#[test]
fn a_worker_cannot_execute_another_organisations_job() {
    let Some((_admin, mut db)) = connect() else { return };
    let bundle = pipeline_bundle("acme-inv-1001", ORG_B, Some("r1"));
    enqueue_bundle(&mut db, ORG_B, &bundle);
    assert_eq!(count_jobs(&mut db, scope(ORG_B), JobState::Pending).expect("count"), 1);
    // Organisation A sees no job and cannot claim it.
    assert_eq!(count_jobs(&mut db, scope(ORG_A), JobState::Pending).expect("count"), 0);
    let claimed = db.scoped(&scope(ORG_A), |tx| jobs::claim_jobs(tx, org(ORG_A), "w", 10, 60)).expect("claim");
    assert!(claimed.is_empty(), "cross-organisation claiming is refused by the scope, not by a filter");
}

#[test]
fn tenant_wide_indexing_is_refused() {
    let Some((_admin, mut db)) = connect() else { return };
    let tenant_scope = Scope::tenant(TenantId::parse(TENANT).unwrap());
    let err = count_jobs(&mut db, tenant_scope, JobState::Pending).unwrap_err();
    assert!(matches!(err, JobError::TenantWide), "{err:?}");
}

#[test]
fn a_completed_job_is_not_reprocessed_as_a_new_revision() {
    let Some((_admin, mut db)) = connect() else { return };
    let bundle = pipeline_bundle("acme-inv-1001", ORG_A, Some("r1"));
    enqueue_bundle(&mut db, ORG_A, &bundle);
    let job = db.scoped(&scope(ORG_A), |tx| jobs::claim_jobs(tx, org(ORG_A), "w", 1, 60)).expect("claim").pop().unwrap();
    index::index_bundle(&mut db, scope(ORG_A), &bundle).expect("index");
    assert!(db.scoped(&scope(ORG_A), |tx| jobs::complete(tx, job.outbox_id, "w")).expect("complete"));
    assert!(!enqueue_bundle(&mut db, ORG_A, &bundle), "a completed artifact does not become a second job");

    // A different explicit revision is independent, and both remain indexed.
    let r2 = pipeline_bundle("acme-inv-1001", ORG_A, Some("r2"));
    assert!(enqueue_bundle(&mut db, ORG_A, &r2), "a different revision is its own job");
    assert_eq!(count_jobs(&mut db, scope(ORG_A), JobState::Pending).expect("count"), 1);
}

#[test]
fn stats_report_the_lifecycle_without_document_contents() {
    let Some((_admin, mut db)) = connect() else { return };
    let bundle = pipeline_bundle("acme-inv-1001", ORG_A, Some("r1"));
    enqueue_bundle(&mut db, ORG_A, &bundle);
    let stats = db.scoped(&scope(ORG_A), |tx| jobs::stats(tx, org(ORG_A))).expect("stats");
    assert_eq!(stats.pending, 1);
    assert_eq!(stats.delivered, 0);
    assert!(stats.oldest_pending_secs.is_some());
    let text = serde_json::to_string(&stats).expect("json");
    assert!(!text.contains("acme"), "counts only: no document identity in the metrics: {text}");
}

#[test]
fn the_full_lifecycle_produces_searchable_cited_conflicting_evidence() {
    let Some((_admin, mut db)) = connect() else { return };
    let bundle = pipeline_bundle("acme-inv-1001", ORG_A, Some("r1"));
    assert!(enqueue_bundle(&mut db, ORG_A, &bundle));

    // Claim -> index -> verify -> complete, exactly as the worker does it.
    let job = db.scoped(&scope(ORG_A), |tx| jobs::claim_jobs(tx, org(ORG_A), "worker", 1, 60)).expect("claim").pop().unwrap();
    let report = index::index_bundle(&mut db, scope(ORG_A), &bundle).expect("index");
    let verified = db
        .scoped(&scope(ORG_A), |tx| index::indexed_claim_count(tx, report.index_version, &bundle.document.document_id))
        .expect("verify");
    assert_eq!(verified as usize, bundle.claims.len());
    assert!(db.scoped(&scope(ORG_A), |tx| jobs::complete(tx, job.outbox_id, "worker")).expect("complete"));

    // Evidence is searchable.
    let engine = Engine::new(&NoEmbedder);
    let packet = engine
        .retrieve(&mut db, &scope_ids(ORG_A), &Request::new("total INV-1001"))
        .expect("retrieve");
    assert!(packet.items.iter().any(|i| i.label.contains("total")));

    // A second revision with a different total makes the contradiction visible, with both sides cited.
    let mut r2 = pipeline_bundle("acme-inv-1001", ORG_A, Some("r2"));
    for claim in r2.claims.iter_mut() {
        if claim.field == "total" {
            claim.value = "1099".into();
            claim.source_text = "Total: 1099.00 USD".into();
        }
    }
    r2.content_sha256 = index::bundle_digest(&r2);
    index::index_bundle(&mut db, scope(ORG_A), &r2).expect("index r2");

    let packet = engine
        .retrieve(&mut db, &scope_ids(ORG_A), &Request::new("total INV-1001"))
        .expect("retrieve");
    match &packet.outcome {
        Outcome::ConflictingEvidence { conflicts, .. } => assert!(!conflicts.is_empty()),
        other => panic!("expected a conflict, got {other:?}"),
    }

    // The job is complete and the metrics say so.
    let stats = db.scoped(&scope(ORG_A), |tx| jobs::stats(tx, org(ORG_A))).expect("stats");
    assert_eq!(stats.delivered, 1);
    assert_eq!(stats.pending, 0);
    let key = idempotency_key(&bundle.document.document_id, Some("r1"), &bundle.content_sha256);
    assert!(key.starts_with("index:acme-inv-1001.pdf:r1:"));
    let _: Value = serde_json::json!({});
}
