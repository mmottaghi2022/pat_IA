// ============================================================================
// tests/context.rs — authenticated principal → ExecutionContext → AccessScope, over a real socket,
// against a real PostgreSQL, using the RESTRICTED application role.
//
// The requirement this file answers is not "the endpoint works". It is that a request cannot get a
// scope it was not granted:
//
//   · no assertion                     → 401 (and 401 when a context is required);
//   · assertion with a bad signature   → 401, never "trusted because it parsed";
//   · expired assertion                → 401;
//   · unknown person for the tenant    → 401;
//   · organisation the person is not a member of → 403;
//   · a member with no permissions     → 403 on a write;
//   · tenant/organisation in the URL or a header is IGNORED — the scope is the signed one;
//   · a forged tenant inside a validly *shaped* token fails signature verification, and a genuinely
//     signed but wrong tenant resolves to UnknownPrincipal because the membership is read from the DB.
//
// Gated on PAT_TEST_PG and run by scripts/ci-context.sh.
// ============================================================================

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::sync::Arc;

use hmac::{Hmac, Mac};
use postgres::{Client, NoTls};
use sha2::Sha256;

use patia_api::{bind, handle_connection, App, Pool};

const SECRET: &str = "context-test-secret-0123456789abcdef";
const TENANT: &str = "11111111-1111-1111-1111-111111111111";
const OTHER_TENANT: &str = "44444444-4444-4444-4444-444444444444";
const ORG_A: &str = "aaaaaaaa-0000-0000-0000-00000000000a";
const ORG_B: &str = "bbbbbbbb-0000-0000-0000-00000000000b";
const PERSON_A: &str = "99999999-0000-0000-0000-0000000000a1";
const PERSON_NO_PERMS: &str = "99999999-0000-0000-0000-0000000000c1";

fn dsn() -> Option<String> {
    std::env::var("PAT_TEST_PG").ok()
}

/// Fixtures write tenants, organisations and memberships — administrative acts. They connect as the
/// owner role, because with `FORCE` row-level security the *application* role cannot create a tenant
/// without declaring one (which is the system working, not a test inconvenience). The service under
/// test still connects as `pat_app`, so the assertions keep their meaning.
fn admin_dsn() -> Option<String> {
    let dsn = dsn()?;
    if let Ok(explicit) = std::env::var("PAT_TEST_PG_ADMIN") {
        return Some(explicit);
    }
    // postgres://pat_app@host:port/db -> postgres://pat@host:port/db
    Some(dsn.replacen("://pat_app@", "://pat@", 1))
}

struct Service {
    port: u16,
    _handle: std::thread::JoinHandle<()>,
}

fn start(dsn: &str, require_context: bool) -> Service {
    let listener = bind("127.0.0.1:0", false).expect("bind");
    let port = listener.local_addr().unwrap().port();
    let app = Arc::new(
        App::new(Pool::new(dsn), "service-token-0123456789".to_string())
            .with_context(Some(SECRET.to_string()), require_context),
    );
    let handle = std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { break };
            // Each connection serves one request (the server closes after replying), as in production.
            handle_connection(stream, &|request| app.handle(request)).ok();
        }
    });
    Service { port, _handle: handle }
}

fn request(port: u16, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> (u16, serde_json::Value) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
    let mut head = format!(
        "{method} {path} HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-length: {}\r\nauthorization: Bearer service-token-0123456789\r\n",
        body.len()
    );
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("content-type: application/json\r\n\r\n");
    stream.write_all(head.as_bytes()).unwrap();
    stream.write_all(body.as_bytes()).unwrap();
    stream.flush().unwrap();

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    reader.read_line(&mut status_line).unwrap();
    let status: u16 = status_line.split(' ').nth(1).unwrap_or("0").parse().unwrap_or(0);
    let mut length = 0usize;
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        if line.trim().is_empty() {
            break;
        }
        if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
            length = value.trim().parse().unwrap_or(0);
        }
    }
    let mut body = vec![0u8; length];
    reader.read_exact(&mut body).unwrap();
    (status, serde_json::from_slice(&body).unwrap_or(serde_json::Value::Null))
}

fn b64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(ALPHABET[(n >> 18) as usize & 63] as char);
        out.push(ALPHABET[(n >> 12) as usize & 63] as char);
        if chunk.len() > 1 {
            out.push(ALPHABET[(n >> 6) as usize & 63] as char);
        }
        if chunk.len() > 2 {
            out.push(ALPHABET[n as usize & 63] as char);
        }
    }
    out
}

/// Mint an assertion the way the JavaScript gateway does.
fn mint(person: &str, tenant: &str, organisation: &str, expires_in: i64) -> String {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;
    let payload = serde_json::json!({
        "sub": person, "ten": tenant, "org": organisation, "exp": now + expires_in, "jti": uuid::Uuid::new_v4().to_string()
    });
    let encoded = b64url(payload.to_string().as_bytes());
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(SECRET.as_bytes()).unwrap();
    mac.update(format!("v1.{encoded}").as_bytes());
    let signature: String = mac.finalize().into_bytes().iter().map(|b| format!("{b:02x}")).collect();
    format!("v1.{encoded}.{signature}")
}

fn seed(_dsn: &str) {
    let mut c = Client::connect(&admin_dsn().expect("PAT_TEST_PG"), NoTls).expect("admin connect");
    c.batch_execute(&format!(
        r#"
        INSERT INTO platform.tenant (tenant_id, name) VALUES ('{TENANT}','ctx'),('{OTHER_TENANT}','ctx-other') ON CONFLICT DO NOTHING;
        INSERT INTO platform.organisation (organisation_id, tenant_id, name)
          VALUES ('{ORG_A}','{TENANT}','Org A'),('{ORG_B}','{TENANT}','Org B') ON CONFLICT DO NOTHING;
        INSERT INTO platform.person (user_id, tenant_id, name) VALUES
          ('{PERSON_A}','{TENANT}','Ana'),('{PERSON_NO_PERMS}','{TENANT}','Nemo') ON CONFLICT DO NOTHING;
        INSERT INTO platform.membership (tenant_id, organisation_id, user_id, role, permissions)
          VALUES ('{TENANT}','{ORG_A}','{PERSON_A}','accounting',ARRAY['accounting','ledger:read','ledger:post','rag:read'])
          ON CONFLICT (tenant_id, organisation_id, user_id) DO UPDATE SET role = EXCLUDED.role, permissions = EXCLUDED.permissions, is_active = true;
        INSERT INTO platform.membership (tenant_id, organisation_id, user_id, role, permissions)
          VALUES ('{TENANT}','{ORG_A}','{PERSON_NO_PERMS}','vendor',ARRAY[]::text[])
          ON CONFLICT (tenant_id, organisation_id, user_id) DO UPDATE SET role = EXCLUDED.role, permissions = EXCLUDED.permissions, is_active = true;
        "#
    ))
    .expect("seed");
}

#[test]
fn a_token_minted_by_the_javascript_gateway_verifies_here() {
    // `scripts/ci-context.sh` mints this with kernel/context-token.js and passes it in. A format
    // divergence between the two languages fails this test rather than opening the API.
    let Some(raw) = std::env::var("PAT_TEST_JS_TOKEN").ok() else { return };
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;
    let token = patia_api::identity::verify(&raw, SECRET, now).expect("a JS-minted assertion must verify");
    assert_eq!(token.person.to_string(), PERSON_A);
    assert_eq!(token.tenant.to_string(), TENANT);
    assert_eq!(token.organisation.to_string(), ORG_A);
}

#[test]
fn a_valid_assertion_resolves_to_the_scope_the_membership_grants() {
    let Some(dsn) = dsn() else { return };
    seed(&dsn);
    let service = start(&dsn, false);
    let token = mint(PERSON_A, TENANT, ORG_A, 60);
    let (status, body) = request(service.port, "GET", "/api/context", &[("x-pat-context", &token)], "");
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["tenant_id"], TENANT);
    assert_eq!(body["organisation_id"], ORG_A);
    assert_eq!(body["person_id"], PERSON_A);
    assert_eq!(body["role"], "accounting");
    let permissions: Vec<&str> = body["permissions"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    assert!(permissions.contains(&"ledger:read"), "{permissions:?}");
    assert!(permissions.contains(&"ledger:post"), "{permissions:?}");
    assert!(!permissions.contains(&"rag:index-admin"), "authority comes from the membership, not the assertion");
    let declared: Vec<&str> = body["declared_scopes"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    assert_eq!(declared.len(), 4, "{declared:?}");
    assert!(declared.contains(&"rag:read"), "{declared:?}");
}

#[test]
fn without_an_assertion_the_scope_route_refuses_and_a_required_context_refuses_writes() {
    let Some(dsn) = dsn() else { return };
    seed(&dsn);
    let open = start(&dsn, false);
    let (status, body) = request(open.port, "GET", "/api/context", &[], "");
    assert_eq!(status, 401, "{body}");
    assert_eq!(body["code"], "CONTEXT_REQUIRED");

    // With PAT_REQUIRE_CONTEXT=1 the write surface itself refuses an uncontextualised caller.
    let strict = start(&dsn, true);
    let (status, body) = request(
        strict.port,
        "POST",
        "/api/ledger/apply",
        &[],
        r#"{"op":{"operation_type":"journal_entry","entry_type":"t","source_ref":"CTX-1","created_by":"x","lines":[{"account_code":"1200","debit":"1.00","credit":"0.00"},{"account_code":"2100","debit":"0.00","credit":"1.00"}]}}"#,
    );
    assert_eq!(status, 401, "{body}");
    assert_eq!(body["code"], "CONTEXT_REQUIRED");
}

#[test]
fn a_tampered_or_expired_or_foreign_assertion_is_refused() {
    let Some(dsn) = dsn() else { return };
    seed(&dsn);
    let service = start(&dsn, false);

    let valid = mint(PERSON_A, TENANT, ORG_A, 60);
    let mut parts: Vec<&str> = valid.split('.').collect();
    let forged_payload = b64url(
        br#"{"sub":"99999999-0000-0000-0000-000000000001","ten":"11111111-1111-1111-1111-111111111111","org":"aaaaaaaa-0000-0000-0000-00000000000a","exp":9999999999,"jti":"x"}"#,
    );
    parts[1] = &forged_payload;
    let forged = parts.join(".");

    for (label, token, expected_code) in [
        ("tampered payload", forged.clone(), "CONTEXT_BAD_SIGNATURE"),
        ("expired", mint(PERSON_A, TENANT, ORG_A, -10), "CONTEXT_EXPIRED"),
        ("signed with another secret", format!("v1.{}.{}", valid.split('.').nth(1).unwrap(), "00"), "CONTEXT_BAD_SIGNATURE"),
    ] {
        let (status, body) = request(service.port, "GET", "/api/context", &[("x-pat-context", &token)], "");
        assert_eq!(status, 401, "{label}: {body}");
        assert_eq!(body["code"], expected_code, "{label}: {body}");
    }
}

#[test]
fn an_organisation_the_person_does_not_belong_to_is_refused() {
    let Some(dsn) = dsn() else { return };
    seed(&dsn);
    let service = start(&dsn, false);
    // Ana is a member of A only. An assertion naming B cannot become a scope, even though B is in the
    // same tenant and the signature is genuine.
    let token = mint(PERSON_A, TENANT, ORG_B, 60);
    let (status, body) = request(service.port, "GET", "/api/context", &[("x-pat-context", &token)], "");
    assert_eq!(status, 403, "{body}");
    assert_eq!(body["code"], "CONTEXT_NOT_A_MEMBER");
}

#[test]
fn a_genuinely_signed_assertion_for_another_tenant_resolves_to_nothing() {
    let Some(dsn) = dsn() else { return };
    seed(&dsn);
    let service = start(&dsn, false);
    // The gateway would never mint this, but if the secret leaks the tenant is still not a claim: the
    // membership read is scoped by it and finds no person.
    let token = mint(PERSON_A, OTHER_TENANT, ORG_A, 60);
    let (status, body) = request(service.port, "GET", "/api/context", &[("x-pat-context", &token)], "");
    assert_eq!(status, 401, "{body}");
    assert_eq!(body["code"], "CONTEXT_UNKNOWN_PRINCIPAL");
}

#[test]
fn a_member_without_the_permission_is_refused_on_a_write() {
    let Some(dsn) = dsn() else { return };
    seed(&dsn);
    let service = start(&dsn, true);
    let token = mint(PERSON_NO_PERMS, TENANT, ORG_A, 60);
    let (status, body) = request(
        service.port,
        "POST",
        "/api/ledger/apply",
        &[("x-pat-context", &token)],
        r#"{"op":{"operation_type":"journal_entry","entry_type":"t","source_ref":"CTX-2","created_by":"x","lines":[{"account_code":"1200","debit":"1.00","credit":"0.00"},{"account_code":"2100","debit":"0.00","credit":"1.00"}]}}"#,
    );
    assert_eq!(status, 403, "{body}");
    assert_eq!(body["code"], "CONTEXT_MISSING_PERMISSION");
}

#[test]
fn a_tenant_or_organisation_supplied_by_the_client_is_ignored() {
    let Some(dsn) = dsn() else { return };
    seed(&dsn);
    let service = start(&dsn, false);
    let token = mint(PERSON_A, TENANT, ORG_A, 60);
    // Every way a caller might try to move itself: query string, a plain header, and a body field.
    let (status, body) = request(
        service.port,
        "GET",
        &format!("/api/context?organisation_id={ORG_B}&tenant_id={OTHER_TENANT}"),
        &[("x-pat-context", &token), ("x-pat-organisation", ORG_B), ("x-tenant-id", OTHER_TENANT)],
        &format!(r#"{{"tenant_id":"{OTHER_TENANT}","organisation_id":"{ORG_B}"}}"#),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["organisation_id"], ORG_A, "the scope is the signed one, not the requested one");
    assert_eq!(body["tenant_id"], TENANT);
}

#[test]
fn retrieval_through_the_api_requires_a_context_and_returns_a_packet() {
    let Some(dsn) = dsn() else { return };
    seed(&dsn);
    let service = start(&dsn, false);

    // Without a context: refused, and the refusal does not hint at what exists.
    let (status, body) = request(service.port, "POST", "/api/retrieval", &[], r#"{"query":"invoice"}"#);
    assert_eq!(status, 401, "{body}");
    assert_eq!(body["code"], "CONTEXT_REQUIRED");

    // With a context: the packet, or a clean "no active index" — both are correct answers from an
    // environment where no index has been built. What must never happen is a 500 or a leaked row.
    let token = mint(PERSON_A, TENANT, ORG_A, 60);
    let (status, body) = request(
        service.port,
        "POST",
        "/api/retrieval",
        &[("x-pat-context", &token)],
        r#"{"query":"acme invoice"}"#,
    );
    assert!(status == 200 || status == 409, "{status}: {body}");
    if status == 200 {
        let packet = &body["packet"];
        assert_eq!(packet["organisation_id"], ORG_A, "the packet is scoped to the caller's organisation");
        assert!(packet["integrity"]["hash"].is_string());
        assert_eq!(packet["integrity"]["signature"], "NOT_VERIFIED");
    } else {
        assert_eq!(body["code"], "NO_ACTIVE_INDEX");
    }
}

#[test]
fn a_citation_for_another_organisation_is_not_visible() {
    let Some(dsn) = dsn() else { return };
    seed(&dsn);
    let service = start(&dsn, false);
    // Ana is a member of A only; ask for a citation while asserting an organisation she is not in.
    let token = mint(PERSON_A, TENANT, ORG_B, 60);
    let (status, body) = request(
        service.port,
        "GET",
        &format!("/api/citation/{TENANT}:doc:1"),
        &[("x-pat-context", &token)],
        "",
    );
    // Refused at the context gate (403). Even if it were not, the citation would answer "not visible" —
    // the two outcomes must not distinguish "exists elsewhere" from "does not exist".
    assert!(status == 403 || status == 404, "{status}: {body}");
}

#[test]
fn revoking_a_membership_takes_effect_on_the_next_request() {
    let Some(dsn) = dsn() else { return };
    seed(&dsn);
    let service = start(&dsn, false);
    let token = mint(PERSON_A, TENANT, ORG_A, 60);
    let (before, _) = request(service.port, "GET", "/api/context", &[("x-pat-context", &token)], "");
    assert_eq!(before, 200);

    let mut admin = Client::connect(&admin_dsn().expect("PAT_TEST_PG"), NoTls).expect("admin");
    admin
        .execute(
            "UPDATE platform.membership SET is_active = false WHERE organisation_id = $1 AND user_id = $2",
            &[&uuid::Uuid::parse_str(ORG_A).unwrap(), &uuid::Uuid::parse_str(PERSON_A).unwrap()],
        )
        .expect("revoke");
    let (after, body) = request(service.port, "GET", "/api/context", &[("x-pat-context", &token)], "");
    assert_eq!(after, 403, "a revoked membership must not survive on a still-valid assertion: {body}");

    admin
        .execute(
            "UPDATE platform.membership SET is_active = true WHERE organisation_id = $1 AND user_id = $2",
            &[&uuid::Uuid::parse_str(ORG_A).unwrap(), &uuid::Uuid::parse_str(PERSON_A).unwrap()],
        )
        .expect("restore");
}
