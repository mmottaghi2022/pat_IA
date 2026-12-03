//! A minimal HTTP/1.1 surface, written by hand.
//!
//! Why not a framework: this service has four endpoints and one dependency budget. The
//! workspace deliberately carries no async runtime (phase 0: `postgres` is synchronous, and
//! a thread per connection is honest about what a posting does — it waits for a database),
//! and pulling in an async stack to serve four routes would be a second concurrency model
//! next to the one the ledger already has.
//!
//! What is defended, because a hand-written parser has to be:
//!
//!   * request line and header count/size limits — a header flood cannot allocate the box;
//!   * a body limit, enforced from `Content-Length` *before* reading;
//!   * a read timeout, so a half-open socket cannot hold a thread forever;
//!   * no `Transfer-Encoding` (chunked) support: refusing is safer than half-implementing it;
//!   * an explicit method + path match — anything else is 404, and nothing is served from disk.
//!
//! This is not a general web server. It serves JSON to a loopback client with a bearer token.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};

pub const MAX_HEADER_BYTES: usize = 16 * 1024;
pub const MAX_BODY_BYTES: usize = 1024 * 1024;
pub const MAX_HEADERS: usize = 64;
pub const READ_TIMEOUT_SECS: u64 = 10;

#[derive(Debug)]
pub struct Request {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    pub fn bearer(&self) -> Option<&str> {
        // The scheme is case-insensitive per RFC 7235; matching one spelling would reject a
        // client over a capital letter.
        let value = self.header("authorization")?;
        let (scheme, token) = value.split_once(' ')?;
        if scheme.eq_ignore_ascii_case("bearer") && !token.trim().is_empty() {
            Some(token.trim())
        } else {
            None
        }
    }
}

#[derive(Debug)]
pub enum ParseError {
    TooLarge(&'static str),
    Malformed(&'static str),
    Unsupported(&'static str),
    Io(String),
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ParseError::TooLarge(what) => write!(f, "{what} is too large"),
            ParseError::Malformed(what) => write!(f, "malformed {what}"),
            ParseError::Unsupported(what) => write!(f, "unsupported {what}"),
            ParseError::Io(e) => write!(f, "{e}"),
        }
    }
}

/// Read one request from a stream.
///
/// Separated from the server loop so the limits can be tested without a socket: every branch
/// that refuses a request is reachable from a `&[u8]`.
pub fn parse_request<R: Read>(reader: &mut BufReader<R>) -> Result<Request, ParseError> {
    let mut line = String::new();
    let read = reader.read_line(&mut line).map_err(|e| ParseError::Io(e.to_string()))?;
    if read == 0 {
        return Err(ParseError::Malformed("empty request"));
    }
    if line.len() > 4096 {
        return Err(ParseError::TooLarge("request line"));
    }
    let mut parts = line.trim_end().split(' ');
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("").to_string();
    let version = parts.next().unwrap_or("");
    if method.is_empty() || target.is_empty() || !version.starts_with("HTTP/1.") {
        return Err(ParseError::Malformed("request line"));
    }
    if parts.next().is_some() {
        return Err(ParseError::Malformed("request line"));
    }
    // No query strings are read: an operation is a body, not a URL, and a query string would
    // be one more thing a caller could use to smuggle state past the JSON-only rule.
    let path = target.split('?').next().unwrap_or("").to_string();
    if !path.starts_with('/') {
        return Err(ParseError::Malformed("path"));
    }

    let mut headers = Vec::new();
    let mut header_bytes = 0usize;
    loop {
        let mut header = String::new();
        let n = reader.read_line(&mut header).map_err(|e| ParseError::Io(e.to_string()))?;
        if n == 0 {
            return Err(ParseError::Malformed("headers"));
        }
        header_bytes += n;
        if header_bytes > MAX_HEADER_BYTES {
            return Err(ParseError::TooLarge("headers"));
        }
        if header.trim_end().is_empty() {
            break;
        }
        if headers.len() >= MAX_HEADERS {
            return Err(ParseError::TooLarge("header count"));
        }
        let (name, value) = header
            .split_once(':')
            .ok_or(ParseError::Malformed("header line"))?;
        headers.push((name.trim().to_string(), value.trim().to_string()));
    }

    let length = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .map(|(_, v)| v.parse::<usize>().map_err(|_| ParseError::Malformed("content-length")))
        .transpose()?
        .unwrap_or(0);
    if length > MAX_BODY_BYTES {
        return Err(ParseError::TooLarge("body"));
    }
    if headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("transfer-encoding")) {
        return Err(ParseError::Unsupported("transfer-encoding"));
    }
    let mut body = vec![0u8; length];
    if length > 0 {
        reader.read_exact(&mut body).map_err(|e| ParseError::Io(e.to_string()))?;
    }

    Ok(Request { method, path, headers, body })
}

pub struct Response {
    pub status: u16,
    pub body: Vec<u8>,
}

impl Response {
    pub fn json(status: u16, value: serde_json::Value) -> Self {
        Response { status, body: serde_json::to_vec(&value).unwrap_or_else(|_| b"{\"ok\":false}".to_vec()) }
    }

    pub fn error(status: u16, message: &str) -> Self {
        Response::json(status, serde_json::json!({ "ok": false, "error": message }))
    }

    fn reason(&self) -> &'static str {
        match self.status {
            200 => "OK",
            400 => "Bad Request",
            401 => "Unauthorized",
            404 => "Not Found",
            405 => "Method Not Allowed",
            413 => "Payload Too Large",
            422 => "Unprocessable Entity",
            500 => "Internal Server Error",
            503 => "Service Unavailable",
            _ => "Unknown",
        }
    }

    pub fn write_to<W: Write>(&self, writer: &mut W) -> std::io::Result<()> {
        write!(
            writer,
            "HTTP/1.1 {} {}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\ncache-control: no-store\r\n\r\n",
            self.status,
            self.reason(),
            self.body.len()
        )?;
        writer.write_all(&self.body)?;
        writer.flush()
    }
}

/// Serve exactly one request on a connection, then close it.
pub fn handle_connection(
    stream: TcpStream,
    app: &dyn Fn(&Request) -> Response,
) -> std::io::Result<()> {
    stream.set_read_timeout(Some(std::time::Duration::from_secs(READ_TIMEOUT_SECS)))?;
    stream.set_write_timeout(Some(std::time::Duration::from_secs(READ_TIMEOUT_SECS)))?;
    let mut reader = BufReader::new(stream.try_clone()?);
    let response = match parse_request(&mut reader) {
        Ok(request) => app(&request),
        Err(ParseError::TooLarge(what)) => Response::error(413, &format!("{what} is too large")),
        Err(e) => Response::error(400, &e.to_string()),
    };
    let mut writer = stream;
    response.write_to(&mut writer)
}

/// Bind, insisting on loopback unless the operator has said otherwise out loud.
///
/// The same rule as the rest of the platform (`PAT_ALLOW_REMOTE`): a service that posts
/// journal entries must not become reachable because a bind address defaulted to `0.0.0.0`.
pub fn bind(listen: &str, allow_remote: bool) -> std::io::Result<std::net::TcpListener> {
    let addr = listen
        .to_socket_addrs()?
        .next()
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "unparseable listen address"))?;
    if !addr.ip().is_loopback() && !allow_remote {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            format!("refusing to bind {addr}: non-loopback address without PAT_ALLOW_REMOTE=1"),
        ));
    }
    std::net::TcpListener::bind(addr)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn parse(raw: &[u8]) -> Result<Request, ParseError> {
        parse_request(&mut BufReader::new(Cursor::new(raw.to_vec())))
    }

    #[test]
    fn parses_a_post_with_a_body() {
        let raw = b"POST /api/ledger/apply HTTP/1.1\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}";
        let request = parse(raw).unwrap();
        assert_eq!(request.method, "POST");
        assert_eq!(request.path, "/api/ledger/apply");
        assert_eq!(request.body, b"{}");
        assert_eq!(request.header("Content-Type"), Some("application/json"));
    }

    #[test]
    fn reads_the_bearer_token_case_insensitively() {
        let raw = b"GET /health HTTP/1.1\r\nAuthorization: bearER abc123\r\n\r\n";
        assert_eq!(parse(raw).unwrap().bearer(), Some("abc123"));
    }

    #[test]
    fn refuses_a_body_larger_than_the_limit_before_reading_it() {
        let raw = format!(
            "POST /api/ledger/apply HTTP/1.1\r\ncontent-length: {}\r\n\r\n",
            MAX_BODY_BYTES + 1
        );
        assert!(matches!(parse(raw.as_bytes()), Err(ParseError::TooLarge("body"))));
    }

    #[test]
    fn refuses_chunked_encoding_rather_than_half_implementing_it() {
        let raw = b"POST /x HTTP/1.1\r\ntransfer-encoding: chunked\r\n\r\n";
        assert!(matches!(parse(raw), Err(ParseError::Unsupported(_))));
    }

    #[test]
    fn refuses_a_header_flood() {
        let mut raw = String::from("GET /health HTTP/1.1\r\n");
        for i in 0..(MAX_HEADERS + 1) {
            raw.push_str(&format!("x-{i}: v\r\n"));
        }
        raw.push_str("\r\n");
        assert!(matches!(parse(raw.as_bytes()), Err(ParseError::TooLarge(_))));
    }

    #[test]
    fn refuses_a_malformed_request_line() {
        assert!(parse(b"GET\r\n\r\n").is_err());
        assert!(parse(b"NONSENSE\r\n\r\n").is_err());
        assert!(parse(b"GET / 2\r\n\r\n").is_err());
        assert!(parse(b"GET health HTTP/1.1\r\n\r\n").is_err(), "a path starts with /");
    }

    #[test]
    fn a_query_string_is_dropped_not_parsed() {
        assert_eq!(parse(b"GET /health?x=1 HTTP/1.1\r\n\r\n").unwrap().path, "/health");
    }

    #[test]
    fn refuses_a_non_loopback_bind_without_permission() {
        let err = bind("0.0.0.0:0", false).unwrap_err();
        assert!(err.to_string().contains("PAT_ALLOW_REMOTE"), "{err}");
    }

    #[test]
    fn a_response_declares_its_length_and_closes() {
        let mut out = Vec::new();
        Response::json(200, serde_json::json!({"ok": true})).write_to(&mut out).unwrap();
        let text = String::from_utf8(out).unwrap();
        assert!(text.starts_with("HTTP/1.1 200 OK\r\n"), "{text}");
        assert!(text.contains(&format!("content-length: {}", "{\"ok\":true}".len())), "{text}");
        assert!(text.ends_with("{\"ok\":true}"), "{text}");
        assert!(text.contains("connection: close"), "{text}");
    }
}
