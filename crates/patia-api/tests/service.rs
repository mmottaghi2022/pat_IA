//! The service over a real socket against a real PostgreSQL.
//!
//! Gated on `PAT_TEST_PG`, like the other database tests:
//!
//!   ./scripts/pg-runtime-check.sh          # creates the throwaway cluster
//!
//! What is proven here that a unit test cannot: the socket layer, the pool, the token gate and
//! the operation round trip all work together — and the response shape is the one the
//! JavaScript client expects, because `scripts/conformance.js --via-service` sends the same
//! corpus through this route.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::sync::Arc;

use patia_api::{bind, handle_connection, App, Pool};

fn dsn() -> Option<String> {
    std::env::var("PAT_TEST_PG").ok()
}

struct Service {
    port: u16,
    token: String,
    _handle: std::thread::JoinHandle<()>,
}

/// Start the service on an ephemeral port and return its address.
fn start(dsn: &str, token: &str) -> Service {
    let listener = bind("127.0.0.1:0", false).expect("bind loopback");
    let port = listener.local_addr().unwrap().port();
    let app = Arc::new(App::new(Pool::new(dsn), token.to_string()));
    let handle = std::thread::spawn(move || {
        if let Ok((stream, _)) = listener.accept() {
            let app = Arc::clone(&app);
            // The test makes one request per connection; serving the first is enough, and the
            // listener is dropped with the thread.
            handle_connection(stream, &|request| app.handle(request)).ok();
        }
    });
    Service { port, token: token.to_string(), _handle: handle }
}

fn request(port: u16, method: &str, path: &str, token: Option<&str>, body: &str) -> (u16, serde_json::Value) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
    let mut head = format!("{method} {path} HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-length: {}\r\n", body.len());
    if let Some(token) = token {
        head.push_str(&format!("authorization: Bearer {token}\r\n"));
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
    let value = serde_json::from_slice(&body).unwrap_or(serde_json::Value::Null);
    (status, value)
}

#[test]
fn health_answers_without_a_token_and_reports_a_reachable_database() {
    let Some(dsn) = dsn() else { return };
    let service = start(&dsn, "integration-token-0123456789");
    let (status, body) = request(service.port, "GET", "/health", None, "");
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["database"]["reachable"], true);
    assert_eq!(body["ledger_chain"]["ok"], true);
}

#[test]
fn a_write_without_the_token_never_reaches_the_ledger() {
    let Some(dsn) = dsn() else { return };
    let service = start(&dsn, "integration-token-0123456789");
    let (status, body) = request(
        service.port,
        "POST",
        "/api/ledger/apply",
        None,
        r#"{"op":{"operation_type":"journal_entry","entry_type":"t","source_ref":"SVC-401","created_by":"test","lines":[{"account_code":"1200","debit":"1.00","credit":"0.00"},{"account_code":"2100","debit":"0.00","credit":"1.00"}]}}"#,
    );
    assert_eq!(status, 401, "{body}");
    assert_eq!(service.token.is_empty(), false);
}

#[test]
fn an_operation_posts_and_the_result_has_the_same_shape_as_the_js_core() {
    let Some(dsn) = dsn() else { return };
    let token = "integration-token-0123456789";
    let service = start(&dsn, token);
    let (status, body) = request(
        service.port,
        "POST",
        "/api/ledger/apply",
        Some(token),
        r#"{"op":{"operation_type":"journal_entry","entry_type":"service_test","source_ref":"SVC-200","reason":"over the wire","created_by":"test","lines":[{"account_code":"1200","debit":"10.00","credit":"0.00"},{"account_code":"2100","debit":"0.00","credit":"10.00"}]}}"#,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["ok"], true);
    // The JS core returns { eventId } from postEvent-backed handlers; a caller must not be able
    // to tell which core answered.
    assert!(body["result"]["eventId"].is_string(), "{body}");
}
