//! The local embedding provider: what it refuses, and how it fails.
//!
//! The stub server is a raw `TcpListener` on loopback, so these tests exercise the real socket path
//! (request framing, status handling, chunked decoding, dimension enforcement) without a model and without
//! the network. The live test at the end is opt-in: `PAT_TEST_OLLAMA=1`.

use patia_retrieval::embed::{EmbedError, Embedder, OllamaEmbedder};
use std::io::{Read, Write};
use std::net::TcpListener;

/// Serve exactly one connection with a canned response, then stop.
fn stub(response: String) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let addr = listener.local_addr().expect("addr");
    std::thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut buf = [0u8; 8192];
            let _ = stream.read(&mut buf); // consume the request
            let _ = stream.write_all(response.as_bytes());
            let _ = stream.flush();
        }
    });
    format!("http://{addr}")
}

fn ok_body(dims: usize) -> String {
    let vector = vec!["0.5"; dims].join(",");
    format!(r#"{{"embeddings":[[{vector}]]}}"#)
}

fn http_ok(body: &str) -> String {
    format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

#[test]
fn refuses_a_non_local_endpoint() {
    // The platform rule, enforced where it cannot be forgotten: text must not leave the machine.
    for url in ["http://example.com:11434", "http://10.0.0.5:11434", "https://127.0.0.1:11434"] {
        match OllamaEmbedder::new(url, "bge-m3", 1024) {
            Err(EmbedError::Failed(m)) => assert!(
                m.contains("non-local") || m.contains("loopback"),
                "unexpected message for {url}: {m}"
            ),
            other => panic!("{url} was accepted: {:?}", other.map(|_| "constructed")),
        }
    }
}

#[test]
fn refuses_an_undeclared_dimension() {
    assert!(matches!(OllamaEmbedder::new("http://127.0.0.1:11434", "bge-m3", 0), Err(EmbedError::Failed(_))));
}

#[test]
fn accepts_localhost_and_ipv4_loopback() {
    assert!(OllamaEmbedder::new("http://127.0.0.1:11434", "bge-m3", 1024).is_ok());
    assert!(OllamaEmbedder::new("http://localhost:11434/", "bge-m3", 1024).is_ok());
}

#[test]
fn embeds_through_a_real_socket() {
    let base = stub(http_ok(&ok_body(4)));
    let e = OllamaEmbedder::new(&base, "stub", 4).expect("construct");
    let v = e.embed(&["hello"]).expect("embed");
    assert_eq!(v.len(), 1);
    assert_eq!(v[0].len(), 4);
    assert!((v[0][0] - 0.5).abs() < 1e-6);
    assert_eq!(e.model_id(), "stub");
    assert_eq!(e.dims(), 4);
}

#[test]
fn refuses_a_vector_of_the_wrong_dimension() {
    // This is the guard that makes mixing two embedding spaces impossible rather than merely discouraged.
    let base = stub(http_ok(&ok_body(3)));
    let e = OllamaEmbedder::new(&base, "stub", 4).expect("construct");
    match e.embed(&["hello"]) {
        Err(EmbedError::Failed(m)) => assert!(m.contains("refusing to mix vector spaces"), "message: {m}"),
        other => panic!("wrong dimension accepted: {:?}", other.map(|v| v[0].len())),
    }
}

#[test]
fn reports_a_non_200_response_without_panicking() {
    let base = stub("HTTP/1.1 500 Internal Server Error\r\nContent-Length: 11\r\n\r\nboom, error".into());
    let e = OllamaEmbedder::new(&base, "stub", 4).expect("construct");
    match e.embed(&["x"]) {
        Err(EmbedError::Failed(m)) => assert!(m.contains("500"), "message: {m}"),
        other => panic!("500 was accepted: {other:?}"),
    }
}

#[test]
fn decodes_a_chunked_response() {
    let body = ok_body(2);
    let chunked = format!("{:x}\r\n{body}\r\n0\r\n\r\n", body.len());
    let base = stub(format!(
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{chunked}"
    ));
    let e = OllamaEmbedder::new(&base, "stub", 2).expect("construct");
    assert_eq!(e.embed(&["x"]).expect("embed")[0].len(), 2);
}

#[test]
fn an_unreachable_provider_is_an_incident_not_an_empty_result() {
    // Bind then drop, so the port is almost certainly closed.
    let addr = {
        let l = TcpListener::bind("127.0.0.1:0").expect("bind");
        l.local_addr().expect("addr")
    };
    let e = OllamaEmbedder::new(&format!("http://{addr}"), "stub", 4).expect("construct");
    assert!(matches!(e.embed(&["x"]), Err(EmbedError::Failed(_))), "must not silently return no vectors");
}

#[test]
fn empty_input_needs_no_call() {
    let e = OllamaEmbedder::new("http://127.0.0.1:9", "stub", 4).expect("construct");
    assert!(e.embed(&[]).expect("no call needed").is_empty());
}

/// Opt-in, live: `PAT_TEST_OLLAMA=1 cargo test -p patia-retrieval --test embedder`.
#[test]
fn live_bge_m3_embeds_persian_and_separates_meaning() {
    if std::env::var("PAT_TEST_OLLAMA").as_deref() != Ok("1") {
        return; // skipped by default: no model is assumed to exist on a CI machine
    }
    let e = OllamaEmbedder::new("http://127.0.0.1:11434", "bge-m3:latest", 1024).expect("construct");
    let fa = "فاکتورهای پرداخت‌نشده تأمین‌کنندگان";
    let en = "Unpaid supplier invoices";
    let unrelated = "The weather in the mountains is cold in winter";
    let v = e.embed(&[fa, en, unrelated]).expect("embed");
    assert_eq!(v.iter().map(|x| x.len()).collect::<Vec<_>>(), vec![1024, 1024, 1024]);

    let cosine = |a: &[f32], b: &[f32]| -> f32 {
        let dot: f32 = a.iter().zip(b).map(|(x, y)| x * y).sum();
        let na: f32 = a.iter().map(|x| x * x).sum::<f32>().sqrt();
        let nb: f32 = b.iter().map(|x| x * x).sum::<f32>().sqrt();
        dot / (na * nb)
    };
    let same = cosine(&v[0], &v[1]);
    let diff = cosine(&v[0], &v[2]);
    assert!(same > 0.7, "cross-lingual fa/en similarity was {same}");
    assert!(diff < 0.5, "fa vs unrelated similarity was {diff}");
    assert!(same > diff + 0.3, "no usable separation: {same} vs {diff}");
}
