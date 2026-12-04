// ============================================================================
// tests/lexical_fallback.rs — the AND→OR fallback against real PostgreSQL, as the restricted role.
//
// Gated on PAT_TEST_PG and run by scripts/ci-retrieval.sh. These tests exist because the defect they cover
// was invisible to unit tests: the query text was fine, the SQL was fine, the *conjunction* was wrong. Only a
// real `tsvector`/`tsquery` can show that "match the Acme invoice to its receipt and PO" matches nothing under
// strict AND and something useful once broadened.
//
// Assertions are ordered the way the architecture orders them: scope first, relevance second. A fallback that
// finds the right evidence across an organisation boundary is a worse defect than one that finds nothing.
// ============================================================================

use postgres::{Client, NoTls};

use patia_domain::{OrganisationId, RequestId, TenantId, UserId};
use patia_persistence::Database;
use patia_retrieval::citation::{resolve, CitationStatus};
use patia_retrieval::embed::NoEmbedder;
use patia_retrieval::engine::{Engine, LexicalStrategy};
use patia_retrieval::packet::{Outcome, Request, ScopeIds};
use patia_retrieval::query;

const TENANT: &str = "11111111-1111-1111-1111-111111111111";
/// The tenant that must never be visible, whatever the fallback does.
const OTHER_TENANT: &str = "22222222-2222-2222-2222-222222222222";
const ORG_A: &str = "aaaaaaaa-0000-0000-0000-00000000000a";
const ORG_B: &str = "bbbbbbbb-0000-0000-0000-00000000000b";
const ORG_OUTSIDER: &str = "dddddddd-0000-0000-0000-00000000000d";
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
    let memberships = [ORG_A, ORG_B]
        .iter()
        .map(|o| OrganisationId::parse(o).unwrap())
        .collect();
    ScopeIds {
        tenant: TenantId::parse(TENANT).unwrap(),
        organisation: OrganisationId::parse(organisation).unwrap(),
        actor: UserId::parse(ACTOR).unwrap(),
        request: RequestId::new(),
        memberships,
        configuration_version: 0,
    }
}

/// A corpus built to exercise the fallback and nothing else: multi-term business documents whose evidence is
/// deliberately *distributed*, so a joint question needs several records and one record never contains the
/// whole question.
fn seed(admin: &mut Client) -> i64 {
    admin
        .batch_execute(&format!(
            r#"
            INSERT INTO platform.tenant (tenant_id,name) VALUES ('{TENANT}','lexical'),('{OTHER_TENANT}','other')
              ON CONFLICT DO NOTHING;
            INSERT INTO platform.organisation (organisation_id,tenant_id,name)
              VALUES ('{ORG_A}','{TENANT}','A'),('{ORG_B}','{TENANT}','B'),('{ORG_OUTSIDER}','{TENANT}','O')
              ON CONFLICT DO NOTHING;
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
                 VALUES ($1,'lexical-fallback-test','active','test','{}'::jsonb) RETURNING index_version",
                &[&uuid(TENANT)],
            )
            .expect("index version")
            .get(0),
        Err(e) => panic!("index version: {e}"),
    };

    // Evidence is spread across records on purpose: invoice, goods receipt, purchase order, item master.
    let nodes: Vec<(&str, Option<&str>, &str, &str, &str)> = vec![
        ("inv", Some(ORG_A), "invoice", "ACM-1001 invoice", "Acme Metals invoice 1001 freight charge 120.00 EUR"),
        ("inv2", Some(ORG_A), "invoice", "ACM-1002 invoice", "Acme Metals invoice 1002 freight charge 80.00 EUR"),
        ("grn", Some(ORG_A), "goods_receipt", "GRN-2026-0104 goods receipt", "Goods receipt 0104 accepted 40 brackets from the supplier"),
        ("po", Some(ORG_A), "purchase_order", "PUR-2026-0007 purchase order (PO)", "Purchase order PO 0007 agreed price 3.00 EUR per bracket"),
        ("item", Some(ORG_A), "item", "STL-2201 steel sheet", "Steel sheet STL-2201 sheet metal gauge 2 mm price 18.40 EUR"),
        ("es", Some(ORG_A), "chunk", "Hoja de acero", "El precio de la hoja de acero es 18,40 EUR por unidad"),
        ("fa", Some(ORG_A), "chunk", "فاکتور خرید", "فاکتور خرید شماره ۱۰۴ مبلغ ۱۲۰ یورو برای حمل"),
        ("sig", Some(ORG_A), "procedure", "Bill of lading signature", "Bill of lading must be signed by the carrier before dispatch"),
        ("dispatch", Some(ORG_A), "procedure", "Dispatch note procedure", "Dispatch note accompanies the carrier booking"),
        // A superseded revision of the item: the fallback's broadened words match it, and it must not be
        // offered as current evidence.
        ("itemold", Some(ORG_A), "item", "STL-2201 superseded price", "STL-2201 superseded price list 2024, no longer current"),
        // Another organisation's identically-worded record: must never be reachable from A.
        ("invB", Some(ORG_B), "invoice", "ACME-9009 invoice", "Acme Metals invoice 9009 freight charge 99.00 EUR confidential"),
    ];
    for (slug, organisation, kind, label, text) in nodes {
        admin
            .execute(
                "INSERT INTO rag.node (index_version, node_id, tenant_id, organisation_id, kind, source_table, source_id, label, text, trust, meta)
                 VALUES ($1,$2,$3,$4,$5,'test',$2,$6,$7,'untrusted','{\"page\":1}'::jsonb)
                 ON CONFLICT (index_version, node_id) DO NOTHING",
                &[&version, &format!("{TENANT}:{slug}"), &uuid(TENANT), &organisation.map(uuid), &kind, &label, &text],
            )
            .expect("node");
    }

    // A node in a different tenant with the same wording: tenant isolation must hold even in the fallback.
    let other_version: i64 = match admin.query_opt(
        "SELECT index_version FROM rag.index_version WHERE tenant_id = $1 AND state = 'active' LIMIT 1",
        &[&uuid(OTHER_TENANT)],
    ) {
        Ok(Some(row)) => row.get(0),
        Ok(None) => admin
            .query_one(
                "INSERT INTO rag.index_version (tenant_id, build_inputs_digest, state, created_by, eval_snapshot)
                 VALUES ($1,'lexical-fallback-other','active','test','{}'::jsonb) RETURNING index_version",
                &[&uuid(OTHER_TENANT)],
            )
            .expect("other index version")
            .get(0),
        Err(e) => panic!("other index version: {e}"),
    };
    admin
        .execute(
            "INSERT INTO rag.node (index_version, node_id, tenant_id, organisation_id, kind, source_table, source_id, label, text, trust, meta)
             VALUES ($1,$2,$3,NULL,'invoice','test',$2,'Foreign invoice','Acme Metals invoice receipt purchase order freight charge','untrusted','{}'::jsonb)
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

/// The query Stage 6 measured at zero: eight words, none of which co-occur in one node.
const JOINT: &str = "match the Acme invoice to its receipt and PO";

#[test]
fn strict_and_answers_when_it_has_enough_evidence_and_no_broadening_happens() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    // "freight charge" matches both invoices under strict AND: two hits is a rankable set, so the strict pass
    // stands alone and no broadened query is run at all.
    let (count, strategy) = engine.lexical_diagnosis(&mut db, &scope(ORG_A), "freight charge").expect("diagnosis");
    assert_eq!(strategy, LexicalStrategy::Strict, "no broadening when the strict pass already has evidence");
    assert_eq!(count, 2, "both invoices matched strictly");

    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("freight charge")).expect("retrieve");
    let found = labels(&packet);
    assert!(found.iter().any(|l| l.contains("ACM-1001")), "{found:?}");
    assert!(found.iter().any(|l| l.contains("ACM-1002")), "{found:?}");
}

#[test]
fn a_single_strict_hit_is_treated_as_insufficient_and_the_broadened_pass_is_appended() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    // "carrier booking" conjoins to exactly one node (the dispatch procedure). One hit cannot be ranked, so the
    // fallback runs; "carrier or booking" also reaches the bill of lading procedure. The strict hit must still
    // come first, ahead of anything the broadened pass added.
    let (count, strategy) = engine.lexical_diagnosis(&mut db, &scope(ORG_A), "carrier booking").expect("diagnosis");
    assert_eq!(strategy, LexicalStrategy::FallbackOr, "one strict hit is insufficient: {count}");
    assert_eq!(count, 2, "the broadened pass added exactly the bill of lading procedure: {count}");

    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("carrier booking")).expect("retrieve");
    assert_eq!(
        packet.items[0].label,
        "Dispatch note procedure",
        "the strict hit keeps rank one; the broadened match is appended below it: {:?}",
        labels(&packet)
    );
}

#[test]
fn a_broadened_pass_that_finds_nothing_new_invents_nothing() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    // "bill or lading" matches nothing beyond the strict hit. The fallback ran, and the result is exactly the
    // strict evidence — no padding, no fabricated candidates to reach a rankable set of two.
    let (count, strategy) = engine.lexical_diagnosis(&mut db, &scope(ORG_A), "bill of lading").expect("diagnosis");
    assert_eq!(strategy, LexicalStrategy::FallbackOr);
    assert_eq!(count, 1, "one hit stayed one hit: {count}");

    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("bill of lading")).expect("retrieve");
    assert_eq!(packet.items[0].label, "Bill of lading signature");
}

#[test]
fn insufficient_strict_results_trigger_the_or_fallback() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);

    // Under strict AND this query needs all eight words in one node: nothing matches.
    let strict_only = engine.lexical_diagnosis(&mut db, &scope(ORG_A), "match the Acme invoice to its receipt and PO").expect("diagnosis");
    assert_eq!(strict_only.1, LexicalStrategy::FallbackOr, "the fallback must fire: {strict_only:?}");
    assert!(strict_only.0 >= 2, "the fallback produced a rankable set: {strict_only:?}");

    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new(JOINT)).expect("retrieve");
    assert!(matches!(packet.outcome, Outcome::Evidence { .. }), "{:?}", packet.outcome);
    assert!(!packet.items.is_empty());
}

#[test]
fn a_joint_question_reaches_evidence_distributed_across_records() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new(JOINT)).expect("retrieve");
    let found = labels(&packet);
    assert!(found.iter().any(|l| l.contains("ACM-1001")), "the invoice is reachable: {found:?}");
    assert!(found.iter().any(|l| l.contains("GRN-2026-0104")), "the goods receipt is reachable: {found:?}");
    assert!(found.iter().any(|l| l.contains("PUR-2026-0007")), "the purchase order is reachable: {found:?}");
}

#[test]
fn a_stopword_heavy_question_finds_its_subject() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    // "what did we pay for the freight" → content terms are "pay" and "freight"; strict AND on the whole
    // sentence cannot match, and the fallback must still land on the invoice's freight line.
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("what did we pay for the freight")).expect("retrieve");
    assert!(labels(&packet).iter().any(|l| l.contains("ACM-1001")), "{:?}", labels(&packet));
}

#[test]
fn sku_and_product_codes_are_matched_by_the_exact_and_lexical_paths_together() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("STL-2201 steel sheet price")).expect("retrieve");
    assert_eq!(packet.items[0].label, "STL-2201 steel sheet", "{:?}", labels(&packet));
}

#[test]
fn technical_terminology_is_matched_lexically() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("gauge sheet metal")).expect("retrieve");
    assert!(labels(&packet).iter().any(|l| l.contains("STL-2201")), "{:?}", labels(&packet));
}

#[test]
fn spanish_queries_match_spanish_documents_through_the_fallback() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    // "el precio de la hoja de acero" — strict AND includes el/precio/de/la/hoja/acero; the document says
    // "El precio de la hoja de acero es …", so strict may already succeed. Either way the answer must appear.
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("precio de la hoja de acero")).expect("retrieve");
    assert!(labels(&packet).iter().any(|l| l.contains("Hoja de acero")), "{:?}", labels(&packet));
}

#[test]
fn persian_queries_are_searchable_at_all() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    // Under the JavaScript reference this query produced no terms at all (its filter requires [a-z0-9]).
    // Postgres `simple` tokenises Arabic script, so a Persian query must reach a Persian document.
    let (count, strategy) = engine.lexical_diagnosis(&mut db, &scope(ORG_A), "فاکتور خرید").expect("diagnosis");
    assert!(count >= 1, "a Persian query matched a Persian node (strategy {strategy:?})");

    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("فاکتور خرید")).expect("retrieve");
    assert!(labels(&packet).iter().any(|l| l.contains("فاکتور")), "{:?}", labels(&packet));
}

#[test]
fn one_content_term_does_not_trigger_a_broadened_pass() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    // "invoice" alone: an OR over one term is the same query, so the strategy stays strict (or none).
    let (_, strategy) = engine.lexical_diagnosis(&mut db, &scope(ORG_A), "invoice").expect("diagnosis");
    assert_ne!(strategy, LexicalStrategy::FallbackOr, "a single term cannot be broadened");
    assert_eq!(query::or_expression("invoice"), None);
}

#[test]
fn the_fallback_never_outranks_a_strict_match() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    // "acme freight" matches the invoice on both words (strict). The broadened pass may add the receipt and
    // the order, but they must sit below the strict match.
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("acme freight")).expect("retrieve");
    assert_eq!(packet.items[0].label, "ACM-1001 invoice", "{:?}", labels(&packet));
}

#[test]
fn results_are_deduplicated_and_deterministic() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    let first = engine.retrieve(&mut db, &scope(ORG_A), &Request::new(JOINT)).expect("first");
    let second = engine.retrieve(&mut db, &scope(ORG_A), &Request::new(JOINT)).expect("second");

    let ids: Vec<&str> = first.items.iter().map(|i| i.node_id.as_str()).collect();
    let mut unique = ids.clone();
    unique.sort_unstable();
    unique.dedup();
    assert_eq!(ids.len(), unique.len(), "no node appears twice: {ids:?}");

    let second_ids: Vec<&str> = second.items.iter().map(|i| i.node_id.as_str()).collect();
    assert_eq!(ids, second_ids, "the same query returns the same order");
    assert_eq!(first.integrity.hash, second.integrity.hash, "and the same packet hash");
}

#[test]
fn the_fallback_does_not_cross_an_organisation_boundary() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    // ORG_B's node matches every fallback term ("acme", "invoice", "freight"); it must stay invisible from A.
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new(JOINT)).expect("retrieve");
    assert!(!packet.items.iter().any(|i| i.label.contains("ACME-9009")), "{:?}", labels(&packet));
    assert!(packet.items.iter().all(|i| i.organisation_id.as_deref() != Some(ORG_B)));

    // And the citation for that node is not visible either.
    let citation = resolve(
        &mut db,
        TenantId::parse(TENANT).unwrap(),
        OrganisationId::parse(ORG_A).unwrap(),
        &format!("{TENANT}:invB"),
        None,
    )
    .expect("citation");
    assert!(matches!(citation, CitationStatus::NotVisible { .. }), "another organisation's evidence stays inaccessible: {citation:?}");
}

#[test]
fn the_fallback_does_not_cross_a_tenant_boundary() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("Acme Metals invoice receipt purchase order freight charge")).expect("retrieve");
    assert!(packet.items.iter().all(|i| !i.node_id.starts_with(OTHER_TENANT)), "{:?}", labels(&packet));
}

#[test]
fn a_non_member_is_denied_even_though_the_fallback_would_find_evidence() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    // The outsider scope has no membership: the diagnostic surface must refuse exactly like retrieval does.
    let denied = engine.lexical_diagnosis(&mut db, &scope(ORG_OUTSIDER), JOINT);
    assert!(denied.is_err(), "the diagnostic is not a way around authorisation: {denied:?}");
}

#[test]
fn abstention_survives_the_fallback_when_nothing_matches_in_scope() {
    let Some((_admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("zebra quantum thermostat")).expect("retrieve");
    assert!(
        matches!(packet.outcome, Outcome::NoEvidence | Outcome::OutOfScope | Outcome::InsufficientEvidence { .. }),
        "no evidence in scope must abstain, not assert: {:?}",
        packet.outcome
    );
    assert!(packet.items.is_empty() || matches!(packet.outcome, Outcome::InsufficientEvidence { .. }));
}

#[test]
fn the_fallback_reaches_only_evidence_the_restricted_role_can_see() {
    let Some((mut admin, mut db)) = connect() else { return };
    let engine = Engine::new(&NoEmbedder);
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new(JOINT)).expect("retrieve");

    // Every returned node must be one the database itself would hand to this scope, checked as the owner so
    // the answer does not depend on the app role's RLS.
    for item in &packet.items {
        let row = admin
            .query_opt(
                "SELECT organisation_id::text FROM rag.node WHERE node_id = $1",
                &[&item.node_id],
            )
            .expect("lookup")
            .expect("node exists");
        let organisation: Option<String> = row.get(0);
        assert!(
            organisation.as_deref() == Some(ORG_A) || organisation.is_none(),
            "{} belongs to {organisation:?}, which is outside the caller's scope",
            item.node_id
        );
    }
}

#[test]
fn the_broadened_pass_does_not_surface_a_superseded_revision() {
    let Some((mut admin, mut db)) = connect() else { return };
    admin
        .execute(
            "UPDATE rag.node SET meta = jsonb_set(coalesce(meta,'{}'::jsonb), '{superseded}', 'true')
              WHERE node_id LIKE '%:itemold'",
            &[],
        )
        .expect("mark superseded");
    let engine = Engine::new(&NoEmbedder);
    // "price sheet metal" is a joint-ish query: strict AND finds nothing (no node has all three words with the
    // same form), so the broadened pass runs and would reach the 2024 price list on "price" alone.
    let packet = engine.retrieve(&mut db, &scope(ORG_A), &Request::new("price sheet metal")).expect("retrieve");
    let found = labels(&packet);
    assert!(
        !found.iter().any(|l| l.contains("superseded")),
        "a superseded revision is not current evidence: {found:?}"
    );
    assert!(found.iter().any(|l| l.contains("STL-2201 steel sheet")), "the current revision is served: {found:?}");
}

fn labels(packet: &patia_retrieval::packet::Packet) -> Vec<String> {
    packet.items.iter().map(|i| i.label.clone()).collect()
}
