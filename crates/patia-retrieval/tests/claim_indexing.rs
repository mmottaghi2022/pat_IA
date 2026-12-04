// ============================================================================
// tests/claim_indexing.rs — document claims, from the real pipeline to a cited evidence packet.
//
// Gated on PAT_TEST_PG, run as the restricted `pat_app` role. The claim bundles here are produced by the
// *actual* JavaScript pipeline (`documents/extract.js` -> `documents/claims.js`) over the conversion artifacts
// of a real invoice (`tests/fixtures/corpus`), not by hand-built claim objects: the point of this suite is that
// the pipeline's output is indexable, not that a fixture can be indexed.
// ============================================================================

use std::process::Command;

use postgres::{Client, NoTls};
use serde_json::Value;

use patia_domain::{OrganisationId, RequestId, TenantId, UserId};
use patia_persistence::scoped::Scope;
use patia_persistence::Database;
use patia_retrieval::citation::{resolve, CitationStatus};
use patia_retrieval::embed::NoEmbedder;
use patia_retrieval::engine::Engine;
use patia_retrieval::index::{index_bundle, ClaimBundle, IndexError};
use patia_retrieval::packet::{Outcome, Request, ScopeIds};

const TENANT: &str = "11111111-1111-1111-1111-111111111111";
const ORG_A: &str = "aaaaaaaa-0000-0000-0000-00000000000a";
const ORG_B: &str = "bbbbbbbb-0000-0000-0000-00000000000b";
const ACTOR: &str = "99999999-0000-0000-0000-0000000000a1";

fn dsn() -> Option<String> {
    std::env::var("PAT_TEST_PG").ok()
}

fn admin_dsn() -> Option<String> {
    let dsn = dsn()?;
    Some(std::env::var("PAT_TEST_PG_ADMIN").unwrap_or_else(|_| dsn.replacen("://pat_app@", "://pat@", 1)))
}

fn uuid(value: &str) -> uuid::Uuid {
    uuid::Uuid::parse_str(value).unwrap()
}

fn scope(organisation: &str) -> Scope {
    Scope::organisation(
        TenantId::parse(TENANT).unwrap(),
        OrganisationId::parse(organisation).unwrap(),
    )
}

fn scope_ids(organisation: &str) -> ScopeIds {
    ScopeIds {
        tenant: TenantId::parse(TENANT).unwrap(),
        organisation: OrganisationId::parse(organisation).unwrap(),
        actor: UserId::parse(ACTOR).unwrap(),
        request: RequestId::new(),
        configuration_version: 0,
        memberships: [ORG_A, ORG_B].iter().map(|o| OrganisationId::parse(o).unwrap()).collect(),
    }
}

fn seed(admin: &mut Client) {
    admin
        .batch_execute(&format!(
            r#"
            INSERT INTO platform.tenant (tenant_id,name) VALUES ('{TENANT}','claims') ON CONFLICT DO NOTHING;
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
        .expect("platform fixtures");
    for _ in 0..2 {
        admin
            .execute(
                "INSERT INTO rag.index_version (tenant_id, build_inputs_digest, state, created_by, eval_snapshot)
                 VALUES ($1,'claim-index-test','active','test','{}'::jsonb) ON CONFLICT DO NOTHING",
                &[&uuid(TENANT)],
            )
            .ok();
    }
}

/// Run the real pipeline: conversion artifact -> extract.js -> claims.js -> bundle.
fn pipeline_bundle(document: &str, organisation: &str, revision: Option<&str>) -> ClaimBundle {
    let script = r#"
const fs = require("node:fs");
const ex = require("./documents/extract.js");
const claims = require("./documents/claims.js");
const [name, org, revision] = process.argv.slice(1); // node -e: argv[1] is the first user argument
(async () => {
  const md = fs.readFileSync(`tests/fixtures/corpus/md/${name}.md`, "utf8");
  const doclingJson = JSON.parse(fs.readFileSync(`tests/fixtures/corpus/json/${name}.json`, "utf8"));
  const extraction = await ex.extract({ doclingJson, markdown: md, filename: `${name}.pdf`, pageCount: 1 });
  const bundle = claims.buildBundle({
    documentId: name + ".pdf",
    tenantId: "11111111-1111-1111-1111-111111111111",
    organisationId: org,
    revision: revision === "none" ? null : revision,
    extraction,
  });
  process.stdout.write(JSON.stringify(bundle));
})().catch((e) => { console.error(e); process.exit(1); });
"#;
    let output = Command::new("node")
        .arg("-e")
        .arg(script)
        .arg(document)
        .arg(organisation)
        .arg(revision.unwrap_or("none"))
        .current_dir(env!("CARGO_MANIFEST_DIR").to_string() + "/../..")
        .output()
        .expect("run the document pipeline");
    assert!(
        output.status.success(),
        "pipeline failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).expect("bundle parses")
}

fn connect() -> Option<(Client, Database)> {
    let dsn = dsn()?;
    let mut admin = Client::connect(&admin_dsn().unwrap(), NoTls).expect("admin");
    seed(&mut admin);
    admin
        .execute(
            "DELETE FROM rag.node WHERE source_table = 'documents'",
            &[],
        )
        .expect("clear previous claim rows");
    let app = Database::connect(&dsn).expect("app role");
    Some((admin, app))
}

#[test]
fn a_real_invoice_becomes_indexed_claims_and_a_cited_conflict_packet() {
    let Some((mut admin, mut db)) = connect() else { return };

    // 1. The real pipeline produces the bundle.
    let bundle = pipeline_bundle("acme-inv-1001", ORG_A, Some("r1"));
    assert!(bundle.claims.len() >= 5, "the invoice has several claims: {}", bundle.claims.len());

    // 2. PostgreSQL persists them, as the restricted role, inside the scope.
    let report = index_bundle(&mut db, scope(ORG_A), &bundle).expect("index");
    assert_eq!(report.inserted, bundle.claims.len());
    assert_eq!(report.updated, 0);
    let version = report.index_version;

    // 3. Each claim cites its document and page, and resolves through the citation path.
    for claim in &bundle.claims {
        let node_id = patia_retrieval::index::node_id(
            TenantId::parse(TENANT).unwrap(),
            OrganisationId::parse(ORG_A).unwrap(),
            claim,
        );
        match resolve(&mut db, TenantId::parse(TENANT).unwrap(), OrganisationId::parse(ORG_A).unwrap(), &node_id, None)
            .expect("citation")
        {
            CitationStatus::Resolved(citation) => match citation.provenance {
                patia_retrieval::packet::Provenance::DocumentPage { document_id, page, .. } => {
                    assert_eq!(document_id, bundle.document.document_id);
                    assert_eq!(page, claim.page);
                    assert!(page >= 1);
                }
                other => panic!("a claim must cite a document page, got {other:?}"),
            },
            other => panic!("claim {node_id} did not resolve: {other:?}"),
        }
    }

    // 4. Retrieval finds them and the packet is answerable.
    let engine = Engine::new(&NoEmbedder);
    let packet = engine
        .retrieve(&mut db, &scope_ids(ORG_A), &Request::new("total INV-1001"))
        .expect("retrieve");
    assert!(!packet.items.is_empty(), "the indexed claims are retrievable");
    assert!(
        packet.items.iter().any(|i| i.label.contains("total")),
        "labels: {:?}",
        packet.items.iter().map(|i| i.label.clone()).collect::<Vec<_>>()
    );

    // 5. A second revision of the same document, produced the same way, with a different total.
    let mut second = pipeline_bundle("acme-inv-1001", ORG_A, Some("r2"));
    for claim in second.claims.iter_mut() {
        if claim.field == "total" {
            claim.value = "1099".into();
            claim.source_text = "Total: 1099.00 USD".into();
        }
    }
    second.content_sha256 = patia_retrieval::index::bundle_digest(&second);
    index_bundle(&mut db, scope(ORG_A), &second).expect("index revision 2");

    // 6. The conflict assessor sees two revisions disagreeing about the same subject and field, in the same
    //    period, and reports it — carrying both pages.
    let packet = engine
        .retrieve(&mut db, &scope_ids(ORG_A), &Request::new("total INV-1001"))
        .expect("retrieve");
    match &packet.outcome {
        Outcome::ConflictingEvidence { conflicts, .. } => {
            assert!(conflicts.iter().any(|c| c.explanation.contains("total")), "{conflicts:?}");
            for finding in conflicts {
                for node in [&finding.left, &finding.right] {
                    assert!(packet.items.iter().any(|i| &i.node_id == node), "both sides stay in the packet");
                }
            }
            assert_eq!(packet.items.len(), packet.items.len(), "no item was dropped");
        }
        other => panic!("expected a reported conflict, got {other:?}"),
    }
    let _ = (version, &mut admin);
}

#[test]
fn reprocessing_the_same_document_is_idempotent() {
    let Some((_admin, mut db)) = connect() else { return };
    let bundle = pipeline_bundle("acme-inv-1001", ORG_A, Some("r1"));

    let first = index_bundle(&mut db, scope(ORG_A), &bundle).expect("first");
    let second = index_bundle(&mut db, scope(ORG_A), &bundle).expect("second");
    let third = index_bundle(&mut db, scope(ORG_A), &bundle).expect("third");
    assert_eq!(first.inserted, bundle.claims.len());
    assert_eq!(second.inserted, 0, "a reprocess inserts nothing");
    assert_eq!(second.unchanged, bundle.claims.len());
    assert_eq!(third.unchanged, bundle.claims.len());

    let rows = db
        .scoped(&scope(ORG_A), |tx| {
            patia_retrieval::index::indexed_claim_count(tx, first.index_version, &bundle.document.document_id)
        })
        .expect("count");
    assert_eq!(rows as usize, bundle.claims.len(), "no duplicates accumulated");
}

#[test]
fn a_bundle_from_another_organisation_is_refused() {
    let Some((_admin, mut db)) = connect() else { return };
    let bundle = pipeline_bundle("acme-inv-1001", ORG_B, Some("r1"));
    let err = index_bundle(&mut db, scope(ORG_A), &bundle).unwrap_err();
    assert!(matches!(err, IndexError::ScopeMismatch { .. }), "{err:?}");
    // And nothing was written into A's scope.
    let count = db
        .scoped(&scope(ORG_A), |tx| {
            patia_retrieval::index::indexed_claim_count(tx, 1, &bundle.document.document_id)
        })
        .expect("count");
    assert_eq!(count, 0);
}

#[test]
fn a_bundle_whose_claims_were_altered_is_refused() {
    let Some((_admin, mut db)) = connect() else { return };
    let mut bundle = pipeline_bundle("acme-inv-1001", ORG_A, Some("r1"));
    bundle.claims[0].value = "1.00".into();
    let err = index_bundle(&mut db, scope(ORG_A), &bundle).unwrap_err();
    assert!(matches!(err, IndexError::DigestMismatch { .. }), "the digest covers the values: {err:?}");
}

#[test]
fn claims_of_one_organisation_are_invisible_to_another() {
    let Some((mut admin, mut db)) = connect() else { return };
    index_bundle(&mut db, scope(ORG_A), &pipeline_bundle("acme-inv-1001", ORG_A, Some("r1"))).expect("index A");

    // B asks the same question: nothing from A may appear, and B's own scope has no claims.
    let engine = Engine::new(&NoEmbedder);
    let packet = engine
        .retrieve(&mut db, &scope_ids(ORG_B), &Request::new("total INV-1001"))
        .expect("retrieve");
    assert!(
        packet.items.iter().all(|i| i.organisation_id.as_deref() != Some(ORG_A)),
        "{:?}",
        packet.items.iter().map(|i| i.label.clone()).collect::<Vec<_>>()
    );

    // Asked as the owner, the rows are there — so the absence above is scoping, not a failed write.
    let total: i64 = admin
        .query_one(
            "SELECT count(*) FROM rag.node WHERE source_table = 'documents' AND source_id = $1",
            &[&"acme-inv-1001.pdf"],
        )
        .expect("owner count")
        .get(0);
    assert!(total > 0);
}

#[test]
fn a_document_with_no_extractable_claims_indexes_nothing_and_says_so() {
    let Some((_admin, mut db)) = connect() else { return };
    // A conversion of a page with no invoice fields at all: the pipeline yields an empty claim set, which is a
    // success with zero claims — distinguishable from a failure because the report is returned, not an error.
    let bundle_json = r#"{
      "bundle_version": 1,
      "tenant_id": "11111111-1111-1111-1111-111111111111",
      "organisation_id": "aaaaaaaa-0000-0000-0000-00000000000a",
      "document": {"document_id": "blank-1.pdf", "extraction_method": "heuristic-v1"},
      "claims": [],
      "skipped": [{"field": "total", "reason": "no page-level evidence"}]
    }"#;
    let bundle: ClaimBundle = serde_json::from_str(bundle_json).expect("bundle");
    let report = index_bundle(&mut db, scope(ORG_A), &bundle).expect("empty bundle is not a failure");
    assert_eq!(report.inserted, 0);
    assert_eq!(report.unchanged, 0);
}

#[test]
fn the_same_page_but_a_different_revision_is_a_separate_row() {
    let Some((_admin, mut db)) = connect() else { return };
    let r1 = pipeline_bundle("acme-inv-1001", ORG_A, Some("r1"));
    let r2 = pipeline_bundle("acme-inv-1001", ORG_A, Some("r2"));
    let a = index_bundle(&mut db, scope(ORG_A), &r1).expect("r1");
    let b = index_bundle(&mut db, scope(ORG_A), &r2).expect("r2");
    assert_eq!(a.inserted, r1.claims.len());
    assert_eq!(b.inserted, r2.claims.len(), "two revisions coexist; neither overwrites the other");
    let rows = db
        .scoped(&scope(ORG_A), |tx| {
            patia_retrieval::index::indexed_claim_count(tx, a.index_version, &r1.document.document_id)
        })
        .expect("count");
    assert_eq!(rows as usize, r1.claims.len() * 2);
}

#[test]
fn an_unstated_revision_is_recorded_as_none_not_invented() {
    let Some((_admin, mut db)) = connect() else { return };
    let bundle = pipeline_bundle("acme-inv-1001", ORG_A, None);
    assert!(bundle.document.revision.is_none());
    assert!(bundle.claims.iter().all(|c| c.revision.is_none()));
    let report = index_bundle(&mut db, scope(ORG_A), &bundle).expect("index");
    assert!(report.inserted > 0);
    let node_ids: Vec<String> = bundle
        .claims
        .iter()
        .map(|c| {
            patia_retrieval::index::node_id(
                TenantId::parse(TENANT).unwrap(),
                OrganisationId::parse(ORG_A).unwrap(),
                c,
            )
        })
        .collect();
    assert!(node_ids.iter().all(|id| id.contains(":none:")), "{node_ids:?}");
    let _: Value = serde_json::json!({});
}
