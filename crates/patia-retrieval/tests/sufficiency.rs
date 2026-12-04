// ============================================================================
// tests/sufficiency.rs — evidence sufficiency and abstention against real PostgreSQL.
//
// Gated on PAT_TEST_PG and run by scripts/ci-retrieval.sh, as the restricted `pat_app` role inside scoped
// transactions. The properties under test are the ones a lexical score cannot express:
//
//   * a generic lexical match is not an answer;
//   * evidence spread across records can be;
//   * a record the caller names but cannot produce is missing evidence, not a complete answer;
//   * the same outcome is produced whether an inaccessible record exists or not (no existence oracle);
//   * conflict and supersession are reported without being resolved silently.
// ============================================================================

use postgres::{Client, NoTls};

use patia_domain::{OrganisationId, RequestId, TenantId, UserId};
use patia_persistence::Database;
use patia_retrieval::citation::{resolve, CitationStatus};
use patia_retrieval::embed::NoEmbedder;
use patia_retrieval::engine::Engine;
use patia_retrieval::packet::{Outcome, Request, ScopeIds, Sufficiency};
use patia_retrieval::sufficiency::{classify, TermClass};

const TENANT: &str = "11111111-1111-1111-1111-111111111111";
const OTHER_TENANT: &str = "33333333-3333-3333-3333-333333333333";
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

fn scope(organisation: &str) -> ScopeIds {
    ScopeIds {
        tenant: TenantId::parse(TENANT).unwrap(),
        organisation: OrganisationId::parse(organisation).unwrap(),
        actor: UserId::parse(ACTOR).unwrap(),
        request: RequestId::new(),
        configuration_version: 0,
        memberships: [ORG_A, ORG_B].iter().map(|o| OrganisationId::parse(o).unwrap()).collect(),
    }
}

fn node_id(slug: &str) -> String {
    format!("{TENANT}:{slug}")
}

fn seed(admin: &mut Client) -> i64 {
    admin
        .batch_execute(&format!(
            r#"
            INSERT INTO platform.tenant (tenant_id,name) VALUES ('{TENANT}','suff'),('{OTHER_TENANT}','other')
              ON CONFLICT DO NOTHING;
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

    let version: i64 = match admin.query_opt(
        "SELECT index_version FROM rag.index_version WHERE tenant_id = $1 AND state = 'active' LIMIT 1",
        &[&uuid(TENANT)],
    ) {
        Ok(Some(row)) => row.get(0),
        Ok(None) => admin
            .query_one(
                "INSERT INTO rag.index_version (tenant_id, build_inputs_digest, state, created_by, eval_snapshot)
                 VALUES ($1,'sufficiency-test','active','test','{}'::jsonb) RETURNING index_version",
                &[&uuid(TENANT)],
            )
            .expect("index version")
            .get(0),
        Err(e) => panic!("index version: {e}"),
    };

    // Deliberately sparse and realistic: a supplier invoice, the shipment it refers to, a price list, a
    // contract, and a lot of vernacular that a broadened query will match.
    let nodes: Vec<(&str, Option<&str>, &str, &str, &str, serde_json::Value)> = vec![
        ("inv", Some(ORG_A), "chunk", "ACM-1001 invoice", "Acme Metals invoice 1001 freight charge 120.00 EUR", serde_json::json!({})),
        ("ship", Some(ORG_A), "chunk", "SHIP-77 shipping document", "Shipment SHIP-77 to Acme Metals, 40 units, delivered", serde_json::json!({})),
        ("price", Some(ORG_A), "object", "Freight tariff", "Freight tariff per kilometre for bulk deliveries", serde_json::json!({})),
        ("priceold", Some(ORG_A), "object", "Freight tariff 2024", "Freight tariff superseded 2024 rate per kilometre", serde_json::json!({"superseded": true})),
        ("contract", Some(ORG_A), "chunk", "Acme Metals supply contract", "Acme Metals supply contract: late delivery penalty 2% per week", serde_json::json!({})),
        ("pair1", Some(ORG_A), "object", "Bracket price revision A", "Bracket BR-9 price 3.00 EUR revision A", serde_json::json!({"rev": "A", "subject": "item:BR-9", "field": "price", "value": "3.00 EUR", "effective_from": "2026-01-01"})),
        ("pair2", Some(ORG_A), "object", "Bracket price revision B", "Bracket BR-9 price 3.40 EUR revision B", serde_json::json!({"rev": "B", "subject": "item:BR-9", "field": "price", "value": "3.40 EUR", "effective_from": "2026-01-01"})),
        // the same record at two revisions: the conflict rule compares table + key + version
        ("secret", Some(ORG_B), "chunk", "B confidential rebate agreement", "confidential supplier rebate agreement, organisation B", serde_json::json!({})),
    ];
    for (slug, organisation, kind, label, text, meta) in nodes {
        admin
            .execute(
                "INSERT INTO rag.node (index_version, node_id, tenant_id, organisation_id, kind, source_table, source_id, label, text, trust, meta)
                 VALUES ($1,$2,$3,$4,$5,'test',$2,$6,$7,'untrusted',CAST($8 AS jsonb))
                 ON CONFLICT (index_version, node_id) DO NOTHING",
                &[&version, &node_id(slug), &uuid(TENANT), &organisation.map(uuid), &kind, &label, &text, &meta],
            )
            .expect("node");
    }
    // The two revisions of the same record must share a key to be recognised as a conflict.
    admin
        .execute(
            "UPDATE rag.node SET source_table = 'items', source_id = 'BR-9',
                    source_rev = CASE WHEN node_id LIKE '%:pair1' THEN 'A' ELSE 'B' END
              WHERE node_id LIKE '%:pair1' OR node_id LIKE '%:pair2'",
            &[],
        )
        .expect("conflict pair metadata");

    // Another tenant holding an identically-worded record: tenancy must hold through every path.
    let other_version: i64 = match admin.query_opt(
        "SELECT index_version FROM rag.index_version WHERE tenant_id = $1 AND state = 'active' LIMIT 1",
        &[&uuid(OTHER_TENANT)],
    ) {
        Ok(Some(row)) => row.get(0),
        Ok(None) => admin
            .query_one(
                "INSERT INTO rag.index_version (tenant_id, build_inputs_digest, state, created_by, eval_snapshot)
                 VALUES ($1,'sufficiency-other','active','test','{}'::jsonb) RETURNING index_version",
                &[&uuid(OTHER_TENANT)],
            )
            .expect("other version")
            .get(0),
        Err(e) => panic!("other version: {e}"),
    };
    admin
        .execute(
            "INSERT INTO rag.node (index_version, node_id, tenant_id, organisation_id, kind, source_table, source_id, label, text, trust, meta)
             VALUES ($1,$2,$3,NULL,'chunk','test',$2,'Foreign freight invoice','Acme Metals invoice freight charge 120.00 EUR','untrusted','{}'::jsonb)
             ON CONFLICT (index_version, node_id) DO NOTHING",
            &[&other_version, &format!("{OTHER_TENANT}:foreign"), &uuid(OTHER_TENANT)],
        )
        .expect("other tenant node");

    version
}

fn connect() -> Option<(Client, Database)> {
    let dsn = dsn()?;
    let mut admin = Client::connect(&admin_dsn().unwrap(), NoTls).expect("admin");
    seed(&mut admin);
    let app = Database::connect(&dsn).expect("app role");
    Some((admin, app))
}

fn verdict(outcome: &Outcome) -> Option<Sufficiency> {
    match outcome {
        Outcome::Evidence { sufficiency, .. }
        | Outcome::InsufficientEvidence { sufficiency, .. }
        | Outcome::ConflictingEvidence { sufficiency, .. } => Some(*sufficiency),
        _ => None,
    }
}

fn labels(packet: &patia_retrieval::packet::Packet) -> Vec<String> {
    packet.items.iter().map(|i| i.label.clone()).collect()
}

#[test]
fn a_generic_lexical_match_is_not_an_answer() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    // "price freight" is vernacular + a specific word that exists. The packet must not claim the question is
    // answered just because rows mention prices.
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("invoice total payment")).expect("retrieve");
    assert!(!packet.items.is_empty(), "vernacular still retrieves candidates: {:?}", labels(&packet));
    let outcome = verdict(&packet.outcome).expect("a verdict");
    assert_eq!(outcome, Sufficiency::Partial, "nothing in the query identifies a record: {:?}", packet.outcome);
    assert!(matches!(packet.outcome, Outcome::InsufficientEvidence { .. }), "candidates are offered, not asserted");
}

#[test]
fn evidence_spread_across_records_is_recognised_as_sufficient() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    // The invoice and the shipment are separate records; both references are covered, so the packet is
    // answerable even though no single row holds both.
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("ACM-1001 SHIP-77")).expect("retrieve");
    assert_eq!(verdict(&packet.outcome), Some(Sufficiency::Distributed), "{:?}", packet.outcome);
    let found = labels(&packet);
    assert!(found.iter().any(|l| l.contains("ACM-1001")), "{found:?}");
    assert!(found.iter().any(|l| l.contains("SHIP-77")), "{found:?}");
}

#[test]
fn incomplete_multi_record_evidence_is_insufficient_not_an_answer() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    // The second reference does not exist in this scope. Naming a record by code is a claim that it exists, so
    // the packet cannot be complete — even though the first reference resolves perfectly.
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("ACM-1001 ZZZ-404")).expect("retrieve");
    match &packet.outcome {
        Outcome::InsufficientEvidence { missing, .. } => {
            assert!(missing.iter().any(|m| m == "zzz-404"), "the missing reference is named: {missing:?}");
        }
        other => panic!("expected insufficient evidence, got {other:?}"),
    }
}

#[test]
fn conflicting_records_are_reported_rather_than_resolved() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("BR-9")).expect("retrieve");
    assert!(matches!(packet.outcome, Outcome::ConflictingEvidence { .. }), "{:?}", packet.outcome);
    let conflicting: Vec<&str> = packet
        .items
        .iter()
        .filter(|i| !i.conflicts_with.is_empty())
        .map(|i| i.label.as_str())
        .collect();
    assert_eq!(conflicting.len(), 2, "both revisions are carried: {conflicting:?}");
}

#[test]
fn a_superseded_revision_is_not_offered_as_current_evidence() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("freight tariff per kilometre")).expect("retrieve");
    let found = labels(&packet);
    assert!(!found.iter().any(|l| l.contains("2024")), "the superseded tariff is excluded: {found:?}");
    assert!(found.iter().any(|l| l.contains("Freight tariff")), "the current tariff is served: {found:?}");
}

#[test]
fn a_query_about_another_organisation_abstains_without_revealing_it_exists() {
    let Some((mut admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("confidential rebate agreement")).expect("retrieve");
    // The words the query is *about* (rebate/confidential) exist only in organisation B, which RLS hides. What
    // comes back is either nothing at all or candidates that do not cover the subject — never an assertion.
    assert!(
        !matches!(packet.outcome, Outcome::Evidence { .. }),
        "another organisation's subject must not be answered: {:?}",
        packet.outcome
    );
    assert!(!labels(&packet).iter().any(|l| l.contains("confidential")), "{:?}", labels(&packet));

    // The packet is byte-identical in shape to the same query when no such record exists anywhere: the engine
    // cannot tell the two apart, which is what stops it becoming an existence oracle.
    admin
        .execute("DELETE FROM rag.node WHERE node_id = $1", &[&node_id(&format!("{ORG_B}:secret"))])
        .expect("remove the foreign record");
    let mut db2 = Database::connect(&dsn().unwrap()).expect("app role");
    let without = Engine::new(&NoEmbedder)
        .retrieve(&mut db2, &scope(ORG_A), &Request::new("confidential rebate agreement"))
        .expect("retrieve");
    assert_eq!(
        std::mem::discriminant(&packet.outcome),
        std::mem::discriminant(&without.outcome),
        "the outcome must not depend on whether an inaccessible record exists"
    );
    assert_eq!(packet.items.len(), without.items.len(), "nor may the item count");
    // Restore for other tests in the same database.
    seed(&mut admin);
}

#[test]
fn inaccessible_evidence_stays_inaccessible_in_both_paths() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    for query in ["confidential rebate agreement", "ACM-1001 confidential"] {
        let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new(query)).expect("retrieve");
        assert!(
            packet.items.iter().all(|i| i.organisation_id.as_deref() != Some(ORG_B)),
            "{query}: {:?}",
            labels(&packet)
        );
    }
    let citation = resolve(
        &mut db,
        TenantId::parse(TENANT).unwrap(),
        OrganisationId::parse(ORG_A).unwrap(),
        &node_id(&format!("{ORG_B}:secret")),
        None,
    )
    .expect("citation");
    assert!(matches!(citation, CitationStatus::NotVisible { .. }), "{citation:?}");
}

#[test]
fn a_non_member_cannot_ask_at_all() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    let mut outsider = scope(ORG_A);
    outsider.organisation = OrganisationId::parse("cccccccc-0000-0000-0000-00000000000c").unwrap();
    assert!(engine.retrieve(&mut db, &outsider, &Request::new("ACM-1001")).is_err());
}

#[test]
fn sufficiency_is_deterministic_and_recorded_in_the_packet() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    let first = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("ACM-1001 SHIP-77")).expect("first");
    let second = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("ACM-1001 SHIP-77")).expect("second");
    assert_eq!(first.integrity.hash, second.integrity.hash, "the packet hash covers the verdict");
    match (&first.outcome, &second.outcome) {
        (Outcome::Evidence { coverage: a, .. }, Outcome::Evidence { coverage: b, .. }) => assert_eq!(a, b),
        (a, b) => assert_eq!(std::mem::discriminant(a), std::mem::discriminant(b)),
    }
}

#[test]
fn the_verdict_is_derived_from_terms_not_from_a_score() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    // A high score floor cannot turn a covered query into an answer, and a low one cannot turn an uncovered
    // query into one: sufficiency is a property of the terms, so the two settings agree on the verdict.
    let strict = Engine::new(&NoEmbedder).with_config(patia_retrieval::packet::RetrievalConfig {
        min_score: 0.99,
        ..Default::default()
    });
    let loose = Engine::new(&NoEmbedder).with_config(patia_retrieval::packet::RetrievalConfig {
        min_score: 0.0,
        ..Default::default()
    });
    let a = strict.retrieve(&mut db, &scope(ORG_A), &Request::new("ACM-1001 SHIP-77")).expect("strict");
    let b = loose.retrieve(&mut db, &scope(ORG_A), &Request::new("ACM-1001 SHIP-77")).expect("loose");
    assert_eq!(verdict(&a.outcome), Some(Sufficiency::Distributed));
    assert_eq!(verdict(&b.outcome), Some(Sufficiency::Distributed));
}

#[test]
fn vernacular_and_identifiers_are_classified_for_the_reason_a_reader_expects() {
    assert_eq!(classify("invoice"), TermClass::Generic);
    assert_eq!(classify("ship-77"), TermClass::Identifier);
    assert_eq!(classify("acme"), TermClass::Specific);
    assert_eq!(classify("freight"), TermClass::Specific);
}
