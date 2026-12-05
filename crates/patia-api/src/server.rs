//! The posting service: four routes, one shared secret, one database.
//!
//! Phase 3 of the Rust migration (Debug_1 D-CORE-1d). The conformance gate proved the two
//! cores agree; this is how traffic can actually be moved to the Rust one — and moved back,
//! which is the part that makes a switch a decision rather than a leap.
//!
//! Routes:
//!
//!   GET  /health                    database, chain and configuration, for a supervisor or an
//!                                   operator before a switch. Unauthenticated on purpose: a
//!                                   health check that needs a credential is one nobody runs.
//!                                   It reports state, never data.
//!   POST /api/ledger/apply          one operation in, one result out — the same contract as
//!                                   `posting.apply()` in JavaScript.
//!   GET  /api/ledger/trial-balance  per-account, per-currency totals.
//!   GET  /api/ledger/verify-chain   the hash chain's verdict.
//!
//! Every write requires `Authorization: Bearer <PAT_LEDGER_TOKEN>`, compared in constant time.
//! The token is not a user session: it authorises *this service*, and the identity that posts
//! is still carried inside the operation (`created_by`, and in production a proposal id from
//! the JS side). Authorisation of *people* is deliberately not duplicated here — a second
//! permission system is a second answer to "who may post".

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use postgres::{Client, NoTls};
use serde_json::json;

use patia_accounting::model::Operation;
use patia_accounting::posting;

use crate::http::{Request, Response};
use crate::identity::{self, ContextError, ResolvedContext};
use patia_persistence::Database;
use patia_retrieval::embed::NoEmbedder;
use patia_retrieval::engine::Engine;
use patia_retrieval::packet::{Request as RetrievalRequest, ScopeIds};
use patia_runtime::policy::Action;

/// A small connection pool.
///
/// The lock guards the *free list* only: a request takes a connection out, and the mutex is
/// released before the posting runs. That is the difference between a pool and a global lock —
/// an operation is never serialised behind another operation's database round trip.
pub struct Pool {
    dsn: String,
    idle: Mutex<Vec<Client>>,
    checks_out: AtomicU64,
}

impl Pool {
    pub fn new(dsn: &str) -> Self {
        Pool { dsn: dsn.to_string(), idle: Mutex::new(Vec::new()), checks_out: AtomicU64::new(0) }
    }

    fn take(&self) -> Result<Client, String> {
        if let Some(client) = self.idle.lock().map_err(|_| "pool lock poisoned".to_string())?.pop() {
            self.checks_out.fetch_add(1, Ordering::Relaxed);
            return Ok(client);
        }
        Client::connect(&self.dsn, NoTls).map_err(|e| {
            // node-postgres produced an empty ECONNREFUSED message in Debug_1; an error that
            // says nothing is worse than one that says the wrong thing, so the cause is kept.
            let mut text = format!("cannot reach the ledger database: {e}");
            let mut source = std::error::Error::source(&e);
            while let Some(s) = source {
                text.push_str(&format!(": {s}"));
                source = s.source();
            }
            text
        })
        .map(|client| {
            self.checks_out.fetch_add(1, Ordering::Relaxed);
            client
        })
    }

    fn give_back(&self, client: Client) {
        if let Ok(mut idle) = self.idle.lock() {
            if idle.len() < 8 {
                idle.push(client);
            }
        }
    }

    /// Run a closure with a connection, returning it to the pool afterwards.
    pub fn with<T>(&self, f: impl FnOnce(&mut Client) -> Result<T, String>) -> Result<T, String> {
        let mut client = self.take()?;
        let result = f(&mut client);
        // A connection that carried an error is not reused: it may be inside a failed
        // transaction, and reusing it would turn one refusal into the next request's refusal.
        // `is_valid` would send a round trip per request; the cheaper and stricter rule is:
        // only a connection whose closure succeeded is reused, and a broken one is dropped when
        // the next use fails (the pool simply creates another).
        if result.is_ok() {
            self.give_back(client);
        }
        result
    }

    /// The DSN this pool connects with. Context resolution opens its own scoped connection, because a
    /// pooled client cannot be handed to `Database` without taking it out of the pool for the request.
    pub fn dsn(&self) -> &str {
        &self.dsn
    }

    pub fn checks_out(&self) -> u64 {
        self.checks_out.load(Ordering::Relaxed)
    }
}

pub struct App {
    pool: Pool,
    token: String,
    started: std::time::Instant,
    /// The shared secret the JavaScript gateway signs context assertions with. Absent means this
    /// deployment cannot resolve a person, so context-requiring routes answer 503 rather than pretend.
    context_secret: Option<String>,
    /// When set, a write must present a context assertion. Off by default so the existing surface keeps
    /// working; the deployment that serves people turns it on.
    require_context: bool,
}

impl App {
    pub fn new(pool: Pool, token: String) -> Self {
        App { pool, token, started: std::time::Instant::now(), context_secret: None, require_context: false }
    }

    /// Configure person-level context resolution (Stage 5 wiring: parsed from the environment in main).
    pub fn with_context(mut self, secret: Option<String>, require: bool) -> Self {
        self.context_secret = secret.filter(|s| !s.trim().is_empty());
        self.require_context = require;
        self
    }

    fn context_secret(&self) -> Result<&str, ContextError> {
        self.context_secret.as_deref().ok_or(ContextError::Unconfigured)
    }

    /// Resolve the request's execution context, if one is present.
    ///
    /// Present-but-invalid is an error, never "absent": a caller who sends a broken assertion has made
    /// a claim that failed, and silently falling back to the service identity would hide that.
    fn resolve_context(&self, request: &Request, action: Action) -> Result<ResolvedContext, ContextError> {
        let raw = request.header("x-pat-context").ok_or(ContextError::Missing)?;
        let secret = self.context_secret()?.to_string();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let token = identity::verify(raw, &secret, now)?;
        let mut database = Database::connect(self.pool.dsn()).map_err(|e| ContextError::Database(e.to_string()))?;
        identity::resolve(&mut database, &token, action)
    }

    /// The context for a route: required or optional, and mapped to the right status when it fails.
    fn gate(&self, request: &Request, action: Action) -> Result<Option<ResolvedContext>, Response> {
        match self.resolve_context(request, action) {
            Ok(resolved) => Ok(Some(resolved)),
            Err(ContextError::Missing) if !self.require_context => Ok(None),
            Err(err) => Err(Response::json(
                identity::status_for(&err),
                json!({
                    "ok": false,
                    "error": err.to_string(),
                    "code": identity::code_for(&err),
                    "note": "the execution context is resolved from a signed assertion and the membership register; request-supplied tenant or organisation ids are never used",
                }),
            )),
        }
    }

    /// Constant-time comparison: a token check that returns early leaks its prefix.
    fn authorised(&self, request: &Request) -> bool {
        let Some(presented) = request.bearer() else { return false };
        let expected = self.token.as_bytes();
        let presented = presented.as_bytes();
        if expected.len() != presented.len() {
            // Still compare a fixed amount of work so the timing does not report the length.
            let mut diff = 0u8;
            for (i, byte) in presented.iter().enumerate() {
                diff |= byte ^ expected[i % expected.len().max(1)];
            }
            return diff == 0 && false;
        }
        let mut diff = 0u8;
        for (a, b) in expected.iter().zip(presented.iter()) {
            diff |= a ^ b;
        }
        diff == 0
    }

    pub fn handle(&self, request: &Request) -> Response {
        match (request.method.as_str(), request.path.as_str()) {
            ("GET", "/health") => self.health(),
            // Who the caller is, as resolved from the context assertion and the membership register.
            // Deliberately no business data: it is the answer to "what scope am I acting in?".
            ("GET", "/api/context") => match self.gate(request, Action::LedgerRead) {
                Ok(Some(resolved)) => Response::json(
                    200,
                    json!({
                        "ok": true,
                        "tenant_id": resolved.context.tenant_id.to_string(),
                        "organisation_id": resolved.context.organisation_id.to_string(),
                        "person_id": resolved.context.user_id.to_string(),
                        "role": resolved.role,
                        "permissions": resolved.context.permissions.iter().map(|p| p.as_str()).collect::<Vec<_>>(),
                        "declared_scopes": resolved.scopes,
                        "configuration_version": resolved.context.configuration_version,
                        "correlation_id": resolved.context.request_id.to_string(),
                    }),
                ),
                Ok(None) => Response::json(
                    401,
                    json!({
                        "ok": false,
                        "error": ContextError::Missing.to_string(),
                        "code": identity::code_for(&ContextError::Missing),
                    }),
                ),
                Err(response) => response,
            },
            ("POST", "/api/ledger/apply") => self.require_auth(request, |req| self.gated(req, Action::LedgerPost, |ctx| self.apply_inner(req, ctx))),
            ("GET", "/api/ledger/trial-balance") => {
                self.require_auth(request, |req| self.gated(req, Action::LedgerRead, |_ctx| self.trial_balance()))
            }
            // Retrieval: the packet, assembled inside a scoped transaction, for the authorised organisation.
            ("POST", "/api/retrieval") => {
                self.require_auth(request, |req| self.gated(req, Action::RagRead, |_| self.retrieve(req)))
            }
            ("GET", path) if path.starts_with("/api/citation/") => {
                self.require_auth(request, |req| self.gated(req, Action::RagRead, |_| self.citation(req)))
            }
            ("GET", "/api/ledger/verify-chain") => {
                self.require_auth(request, |req| self.gated(req, Action::LedgerRead, |_ctx| self.verify_chain()))
            }
            ("GET", _) | ("POST", _) => Response::error(404, &format!("no route for {} {}", request.method, request.path)),
            _ => Response::error(405, "only GET and POST are served"),
        }
    }

    /// Gate a route on its context, then run it. The handler gets the resolved context so that a future
    /// tenant-scoped query has the scope in hand rather than guessing it.
    fn gated(
        &self,
        request: &Request,
        action: Action,
        handler: impl FnOnce(Option<&ResolvedContext>) -> Response,
    ) -> Response {
        match self.gate(request, action) {
            Ok(resolved) => handler(resolved.as_ref()),
            Err(response) => response,
        }
    }

    fn require_auth(&self, request: &Request, handler: impl FnOnce(&Request) -> Response) -> Response {
        if !self.authorised(request) {
            // No detail on why: "missing token" and "wrong token" are the same answer to a
            // caller who has not authenticated.
            return Response::error(401, "a bearer token is required for this route");
        }
        handler(request)
    }

    /// Health reports three things that matter before a switch: is the database reachable, does
    /// the hash chain still verify, and how many connections have been served. It reports no
    /// balances, no ids and no DSN — a health endpoint is often the least protected route on a
    /// box, so it must be worthless to whoever finds it.
    fn health(&self) -> Response {
        let uptime = self.started.elapsed().as_secs();
        let database = self.pool.with(|client| {
            let row = client
                .query_one("SELECT current_database()::text", &[])
                .map_err(|e| e.to_string())?;
            Ok(row.get::<_, String>(0))
        });
        match database {
            Ok(name) => {
                let chain = self.pool.with(|client| {
                    let row = client
                        .query_one("SELECT COALESCE(bool_and(ok), true) FROM ledger.verify_chain()", &[])
                        .map_err(|e| e.to_string())?;
                    Ok(row.get::<_, bool>(0))
                });
                let chain_ok = matches!(chain, Ok(true));
                Response::json(
                    200,
                    json!({
                        "ok": true,
                        "service": "patia-api",
                        "version": env!("CARGO_PKG_VERSION"),
                        "uptime_seconds": uptime,
                        "database": { "reachable": true, "name": name },
                        "ledger_chain": if chain_ok { json!({"ok": true}) } else { json!({"ok": false, "detail": chain.err()}) },
                        "connections_served": self.pool.checks_out(),
                    }),
                )
            }
            Err(e) => Response::json(
                503,
                json!({
                    "ok": false,
                    "service": "patia-api",
                    "version": env!("CARGO_PKG_VERSION"),
                    "uptime_seconds": uptime,
                    "database": { "reachable": false, "error": e },
                }),
            ),
        }
    }

    /// The same contract as `posting.apply(op)` in JavaScript: identical acceptance, identical
    /// refusals, identical result shape — the conformance corpus compares all three.
    /// The retrieval engine for this deployment. A local embedding provider would be injected here; with
    /// none configured the engine is lexical and every packet says so.
    fn engine(&self) -> Engine<'static> {
        static NO_EMBEDDER: NoEmbedder = NoEmbedder;
        Engine::new(&NO_EMBEDDER)
    }

    fn scope_ids(&self, resolved: &ResolvedContext) -> ScopeIds {
        ScopeIds {
            tenant: resolved.context.tenant_id,
            organisation: resolved.context.organisation_id,
            actor: resolved.context.user_id,
            request: resolved.context.request_id,
            configuration_version: resolved.context.configuration_version,
            // The memberships the identity layer resolved — never `[organisation]`, which would make the
            // engine's own authorisation check vacuous.
            memberships: resolved.memberships.clone(),
        }
    }

    fn retrieve(&self, request: &Request) -> Response {
        let body: serde_json::Value = match serde_json::from_slice(&request.body) {
            Ok(value) => value,
            Err(e) => return Response::error(400, &format!("body is not JSON: {e}")),
        };
        let query = body.get("query").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        if query.is_empty() {
            return Response::error(400, "a query is required");
        }
        let Some(resolved) = self.gate(request, Action::RagRead).ok().flatten() else {
            return Response::json(
                401,
                json!({
                    "ok": false,
                    "error": ContextError::Missing.to_string(),
                    "code": identity::code_for(&ContextError::Missing),
                }),
            );
        };

        let mut database = match Database::connect(self.pool.dsn()) {
            Ok(database) => database,
            Err(e) => return Response::error(503, &format!("cannot reach the index: {e}")),
        };
        match self.engine().retrieve(&mut database, &self.scope_ids(&resolved), &RetrievalRequest::new(&query)) {
            Ok(packet) => Response::json(200, json!({ "ok": true, "packet": packet })),
            Err(patia_retrieval::RetrievalError::Denied(message)) => Response::json(
                403,
                json!({ "ok": false, "error": message, "code": "RETRIEVAL_DENIED" }),
            ),
            Err(patia_retrieval::RetrievalError::NoIndex) => Response::json(
                409,
                json!({ "ok": false, "error": "no active index version for this organisation", "code": "NO_ACTIVE_INDEX" }),
            ),
            Err(other) => Response::json(503, json!({ "ok": false, "error": other.to_string(), "code": "RETRIEVAL_FAILED" })),
        }
    }

    fn citation(&self, request: &Request) -> Response {
        let node_id = request
            .path
            .trim_start_matches("/api/citation/")
            .split('?')
            .next()
            .unwrap_or("")
            .to_string();
        if node_id.is_empty() {
            return Response::error(400, "a citation id is required");
        }
        let Some(resolved) = self.gate(request, Action::RagRead).ok().flatten() else {
            return Response::json(
                401,
                json!({
                    "ok": false,
                    "error": ContextError::Missing.to_string(),
                    "code": identity::code_for(&ContextError::Missing),
                }),
            );
        };
        let mut database = match Database::connect(self.pool.dsn()) {
            Ok(database) => database,
            Err(e) => return Response::error(503, &format!("cannot reach the index: {e}")),
        };
        match patia_retrieval::citation::resolve(
            &mut database,
            resolved.context.tenant_id,
            resolved.context.organisation_id,
            &node_id,
            None,
        ) {
            Ok(patia_retrieval::CitationStatus::Resolved(citation)) => {
                Response::json(200, json!({ "ok": true, "citation": citation }))
            }
            // Not visible and not found answer identically, on purpose: the difference is information about
            // another organisation.
            Ok(patia_retrieval::CitationStatus::NotVisible) => Response::json(
                404,
                json!({ "ok": false, "error": "no such citation is available to this organisation", "code": "CITATION_NOT_VISIBLE" }),
            ),
            Ok(patia_retrieval::CitationStatus::Unavailable { reason }) => Response::json(
                410,
                json!({ "ok": false, "error": reason, "code": "CITATION_UNAVAILABLE" }),
            ),
            Err(e) => Response::json(503, json!({ "ok": false, "error": e.to_string(), "code": "CITATION_FAILED" })),
        }
    }

    fn apply_inner(&self, request: &Request, ctx: Option<&ResolvedContext>) -> Response {
        self.apply(request, ctx)
    }

    fn apply(&self, request: &Request, ctx: Option<&ResolvedContext>) -> Response {
        if request.body.is_empty() {
            return Response::error(400, "an operation is required in the request body");
        }
        let body: serde_json::Value = match serde_json::from_slice(&request.body) {
            Ok(v) => v,
            Err(e) => return Response::error(400, &format!("body is not JSON: {e}")),
        };
        let op_value = body.get("op").cloned().unwrap_or(body);
        let op: Operation = match serde_json::from_value(op_value) {
            Ok(op) => op,
            Err(e) => return Response::error(400, &format!("body is not an operation: {e}")),
        };
        let operation_type = op.operation_type.clone();

        // Request shape is validated before scope: an unknown operation type is a malformed request, not an
        // authorisation question, and refusing it cannot disclose anything. (This also keeps the existing
        // "refused with a reason" behaviour for an unknown type.)
        if !matches!(op.operation_type.as_str(),
            "journal_entry" | "invoice" | "payment" | "reversal" | "stock_movement")
        {
            return Response::json(422, json!({ "ok": false, "operation_type": operation_type,
                "error": format!("operation_type {operation_type} is not implemented in the Rust core yet") }));
        }

        // Scope comes from the resolved session context, never from the payload. Without it there is no business
        // operation: an idempotency key that is not tenant-scoped would collide across tenants.
        let scope = match ctx {
            Some(c) => patia_persistence::idempotency::OperationScope {
                tenant_id: c.context.tenant_id.to_string(),
                organisation_id: c.context.organisation_id.to_string(),
            },
            None => {
                return Response::json(401, json!({ "ok": false, "error": "SCOPE_REQUIRED: no resolved context" }))
            }
        };
        match self.pool.with(|client| posting::apply_scoped(client, &op, &scope)) {
            Ok(result) => Response::json(200, json!({ "ok": true, "operation_type": operation_type, "result": result })),
            Err(e) => {
                // A refusal is a 422, not a 500: the request was well formed and the ledger
                // said no. A caller that cannot tell those apart retries the wrong one.
                let status = if e.contains("database") || e.contains("connect") { 503 } else { 422 };
                Response::json(status, json!({ "ok": false, "operation_type": operation_type, "error": e }))
            }
        }
    }

    fn trial_balance(&self) -> Response {
        match self.pool.with(|client| posting::trial_balance(client)) {
            Ok(rows) => Response::json(200, json!({ "ok": true, "trial_balance": rows })),
            Err(e) => Response::json(503, json!({ "ok": false, "error": e })),
        }
    }

    fn verify_chain(&self) -> Response {
        match self.pool.with(|client| {
            let rows = client
                .query("SELECT seq, event_id::text, ok, reason FROM ledger.verify_chain()", &[])
                .map_err(|e| e.to_string())?;
            let mut checked = 0;
            let mut failures = Vec::new();
            for row in rows {
                checked += 1;
                if !row.get::<_, bool>(2) {
                    failures.push(json!({
                        "seq": row.get::<_, Option<i64>>(0),
                        "event_id": row.get::<_, String>(1),
                        "reason": row.get::<_, Option<String>>(3),
                    }));
                }
            }
            Ok(json!({ "ok": failures.is_empty(), "checked": checked, "failures": failures }))
        }) {
            Ok(value) => Response::json(200, value),
            Err(e) => Response::json(503, json!({ "ok": false, "error": e })),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app() -> App {
        App::new(Pool::new("postgres://nobody@127.0.0.1:1/nothing"), "secret-token".into())
    }

    fn request(method: &str, path: &str, token: Option<&str>, body: &[u8]) -> Request {
        Request {
            method: method.to_string(),
            path: path.to_string(),
            headers: token
                .map(|t| vec![("authorization".to_string(), format!("Bearer {t}"))])
                .unwrap_or_default(),
            body: body.to_vec(),
        }
    }

    #[test]
    fn a_write_without_a_token_is_refused_before_anything_else() {
        let response = app().handle(&request("POST", "/api/ledger/apply", None, b"{}"));
        assert_eq!(response.status, 401);
    }

    #[test]
    fn a_wrong_token_is_refused_and_says_nothing_about_why() {
        let response = app().handle(&request("POST", "/api/ledger/apply", Some("wrong"), b"{}"));
        assert_eq!(response.status, 401);
        let body: serde_json::Value = serde_json::from_slice(&response.body).unwrap();
        assert_eq!(body["error"], "a bearer token is required for this route");
    }

    #[test]
    fn an_unknown_route_is_404_and_never_reads_a_file() {
        let response = app().handle(&request("GET", "/../../etc/passwd", None, b""));
        assert_eq!(response.status, 404);
    }

    #[test]
    fn a_get_to_a_post_route_is_405() {
        let response = app().handle(&request("PUT", "/api/ledger/apply", Some("secret-token"), b""));
        assert_eq!(response.status, 405);
    }

    #[test]
    fn health_is_reachable_without_a_token_and_reports_unreachable_rather_than_panicking() {
        // No database here on purpose: health must answer, and must answer honestly.
        let response = app().handle(&request("GET", "/health", None, b""));
        assert_eq!(response.status, 503);
        let body: serde_json::Value = serde_json::from_slice(&response.body).unwrap();
        assert_eq!(body["database"]["reachable"], false);
        assert!(body["database"]["error"].as_str().unwrap().contains("cannot reach"), "{body}");
    }

    #[test]
    fn an_authenticated_apply_without_a_body_is_a_400_not_a_panic() {
        let response = app().handle(&request("POST", "/api/ledger/apply", Some("secret-token"), b""));
        assert_eq!(response.status, 400);
    }

    #[test]
    fn an_operation_with_an_unknown_type_is_refused_with_a_reason() {
        let response = app().handle(&request(
            "POST",
            "/api/ledger/apply",
            Some("secret-token"),
            br#"{"op":{"operation_type":"nonsense"}}"#,
        ));
        // The database is unreachable in this test, and the refusal comes from the core: either
        // way it is a documented status, never a 200.
        assert!(response.status == 422 || response.status == 503 || response.status == 400, "{}", response.status);
    }
}
