//! The runtime against a real PostgreSQL.
//!
//! Gated: needs a live database with the platform schema.
//!
//!   ./scripts/pg-runtime-check.sh
//!
//! What is asserted here is the contract a unit test cannot reach: a configuration is read
//! from the database, validated, activated atomically, audited — and an invalid candidate
//! never takes effect.

use std::sync::Arc;

use patia_domain::TenantId;
use patia_runtime::{ConfigSnapshot, PlatformConfig, PlatformRuntime};
use postgres::{Client, NoTls};

/// Fixtures connect as the administrative role; the runtime under test connects as the *restricted*
/// application role. That split is the point: with `FORCE` row-level security, a runtime that does not
/// declare its tenant is refused, so these tests only pass if `PlatformRuntime` scopes its transactions.
fn dsn_admin() -> Option<String> {
    std::env::var("PAT_TEST_PG").ok()
}

/// The application role. Falls back to the admin DSN so a developer running the suite against a plain
/// database still gets a result — but the isolation harness sets it, which is where the guarantee comes
/// from.
fn dsn_app() -> Option<String> {
    std::env::var("PAT_TEST_PG_APP").ok().or_else(dsn_admin)
}

fn dsn() -> Option<String> {
    dsn_admin()
}

fn client() -> Client {
    Client::connect(&dsn_admin().expect("PAT_TEST_PG"), NoTls).expect("connect")
}

fn tenant() -> TenantId {
    TenantId::new()
}

fn seed_tenant(c: &mut Client, tenant: TenantId) {
    c.execute("INSERT INTO platform.tenant (tenant_id, name) VALUES ($1,$2)", &[&tenant.as_uuid(), &"runtime test"])
        .unwrap();
}

fn insert_config(c: &mut Client, tenant: TenantId, version: i64, config: &PlatformConfig, state: &str) {
    c.execute(
        "INSERT INTO platform.platform_config_versions (tenant_id, version, config, state)
         VALUES ($1,$2,$3::jsonb,$4)",
        &[&tenant.as_uuid(), &version, &serde_json::to_value(config).unwrap(), &state],
    )
    .unwrap();
}

#[test]
fn activates_the_newest_valid_configuration_and_audits_it() {
    let Some(_) = dsn() else { return };
    let mut c = client();
    let tenant = tenant();
    seed_tenant(&mut c, tenant);

    let mut v1 = PlatformConfig::default();
    v1.max_journal_lines = 100;
    insert_config(&mut c, tenant, 1, &v1, "active");

    let runtime = PlatformRuntime::new(&dsn_app().expect("PAT_TEST_PG_APP or PAT_TEST_PG")).expect("runtime");
    let snapshot = runtime.load(tenant, Some("test".into())).expect("load");
    assert_eq!(snapshot.version(), 1);
    assert_eq!(snapshot.config().max_journal_lines, 100);

    let events: i64 = c
        .query_one(
            "SELECT count(*) FROM platform.audit_event WHERE tenant_id = $1 AND action = 'config.activated'",
            &[&tenant.as_uuid()],
        )
        .unwrap()
        .get(0);
    assert_eq!(events, 1, "the activation is recorded");
}

#[test]
fn an_invalid_configuration_never_becomes_a_snapshot() {
    let Some(_) = dsn() else { return };
    let mut c = client();
    let tenant = tenant();
    seed_tenant(&mut c, tenant);

    let mut broken = PlatformConfig::default();
    broken.functional_currency = "XYZ".into();
    insert_config(&mut c, tenant, 1, &broken, "active");

    let runtime = PlatformRuntime::new(&dsn_app().expect("PAT_TEST_PG_APP or PAT_TEST_PG")).expect("runtime");
    let err = runtime.load(tenant, None).unwrap_err();
    assert!(err.to_string().contains("functional_currency"), "{err}");
    assert!(runtime.snapshot().is_err(), "nothing was activated");
}

#[test]
fn an_operation_keeps_the_snapshot_it_started_with() {
    let Some(_) = dsn() else { return };
    let mut c = client();
    let tenant = tenant();
    seed_tenant(&mut c, tenant);

    let mut v1 = PlatformConfig::default();
    v1.max_journal_lines = 10;
    insert_config(&mut c, tenant, 1, &v1, "active");

    let runtime = Arc::new(PlatformRuntime::new(&dsn().unwrap()).expect("runtime"));
    let first = runtime.load(tenant, None).expect("load v1");

    // A tenant has at most one active version (partial unique index), so activating a change
    // means superseding the current row first — the test models the real transition.
    c.execute("UPDATE platform.platform_config_versions SET state = 'superseded' WHERE tenant_id = $1 AND version = 1", &[&tenant.as_uuid()]).unwrap();
    let mut v2 = PlatformConfig::default();
    v2.max_journal_lines = 999;
    insert_config(&mut c, tenant, 2, &v2, "active");
    let second = runtime.load(tenant, None).expect("load v2");

    assert_eq!(first.version(), 1);
    assert_eq!(second.version(), 2);
    assert_eq!(first.config().max_journal_lines, 10, "the held snapshot did not change");
    assert_eq!(second.config().max_journal_lines, 999);
}

#[test]
fn a_tenant_with_no_active_configuration_is_refused_rather_than_defaulted() {
    let Some(_) = dsn() else { return };
    let mut c = client();
    let tenant = tenant();
    seed_tenant(&mut c, tenant);

    let runtime = PlatformRuntime::new(&dsn_app().expect("PAT_TEST_PG_APP or PAT_TEST_PG")).expect("runtime");
    let err = runtime.load(tenant, None).unwrap_err();
    assert!(err.to_string().contains("no configuration version"), "{err}");
}

#[test]
fn the_audit_table_refuses_edits() {
    let Some(_) = dsn() else { return };
    let mut c = client();
    let tenant = tenant();
    seed_tenant(&mut c, tenant);
    insert_config(&mut c, tenant, 1, &PlatformConfig::default(), "active");
    let runtime = PlatformRuntime::new(&dsn_app().expect("PAT_TEST_PG_APP or PAT_TEST_PG")).expect("runtime");
    runtime.load(tenant, None).expect("load");

    assert!(
        c.execute("UPDATE platform.audit_event SET action = 'tampered' WHERE tenant_id = $1", &[&tenant.as_uuid()]).is_err(),
        "an audit event is append-only, enforced by the table"
    );
    assert!(c.execute("DELETE FROM platform.audit_event WHERE tenant_id = $1", &[&tenant.as_uuid()]).is_err());
}

#[test]
fn the_audit_chain_verifies_and_a_second_activation_extends_it() {
    let Some(_) = dsn() else { return };
    let mut c = client();
    let tenant = tenant();
    seed_tenant(&mut c, tenant);

    // Two active versions cannot coexist (partial unique index), so the first is superseded
    // before the second is activated — which is exactly what a real change looks like.
    insert_config(&mut c, tenant, 1, &PlatformConfig::default(), "active");
    let runtime = PlatformRuntime::new(&dsn_app().expect("PAT_TEST_PG_APP or PAT_TEST_PG")).expect("runtime");
    runtime.load(tenant, Some("first".into())).expect("load v1");

    c.execute("UPDATE platform.platform_config_versions SET state = 'superseded' WHERE tenant_id = $1 AND version = 1", &[&tenant.as_uuid()]).unwrap();
    let mut v2 = PlatformConfig::default();
    v2.max_journal_lines = 77;
    insert_config(&mut c, tenant, 2, &v2, "active");
    let second = runtime.load(tenant, Some("second".into())).expect("load v2");
    assert_eq!(second.version(), 2);

    assert_eq!(runtime.verify_audit_chain(tenant).expect("chain verifies"), 2);
}

#[test]
fn a_snapshot_cannot_be_constructed_from_an_incoherent_configuration() {
    let mut config = PlatformConfig::default();
    config.fiscal_year_start_month = 0;
    assert!(ConfigSnapshot::new(1, config).is_err());
}
