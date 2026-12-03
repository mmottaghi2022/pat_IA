//! `patia-api` — run the posting service.
//!
//!   PAT_LEDGER_TOKEN=… PAT_PG_DSN=postgres://… patia-api
//!
//! Refuses to start without a token: an unauthenticated service that posts journal entries is
//! the failure mode this whole crate exists to avoid.

use std::sync::Arc;

use patia_api::{bind, handle_connection, App, Pool};

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.trim().is_empty())
}

fn main() {
    let dsn = match env("PAT_PG_DSN").or_else(|| env("DATABASE_URL")) {
        Some(d) => d,
        None => {
            eprintln!("PAT_PG_DSN (or DATABASE_URL) is required: the service has no default database");
            std::process::exit(2);
        }
    };
    let token = match env("PAT_LEDGER_TOKEN") {
        Some(t) if t.len() >= 16 => t,
        Some(_) => {
            eprintln!("PAT_LEDGER_TOKEN is too short: use at least 16 characters (scripts/ledger-service.sh gen-token)");
            std::process::exit(2);
        }
        None => {
            eprintln!("PAT_LEDGER_TOKEN is required: this service will not accept unauthenticated writes");
            std::process::exit(2);
        }
    };
    let listen = env("PAT_LEDGER_LISTEN").unwrap_or_else(|| "127.0.0.1:4100".to_string());
    let allow_remote = env("PAT_ALLOW_REMOTE").as_deref() == Some("1");

    let listener = match bind(&listen, allow_remote) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(2);
        }
    };
    // Person-level context: the secret must match the one the JavaScript session layer signs with.
    // Without it the service still serves its service-token surface, but any route that needs a
    // person's scope answers 503 rather than pretending to know who is calling.
    let context_secret = env("PAT_CONTEXT_SECRET");
    if context_secret.is_none() {
        eprintln!("PAT_CONTEXT_SECRET is not set: /api/context and context-gated routes will refuse (503)");
    }
    let require_context = env("PAT_REQUIRE_CONTEXT").as_deref() == Some("1");
    let app = Arc::new(App::new(Pool::new(&dsn), token).with_context(context_secret, require_context));
    println!("patia-api listening on http://{}", listener.local_addr().map(|a| a.to_string()).unwrap_or(listen));

    for stream in listener.incoming() {
        let stream = match stream {
            Ok(s) => s,
            Err(e) => {
                eprintln!("accept failed: {e}");
                continue;
            }
        };
        let app = Arc::clone(&app);
        // One thread per connection. A posting waits on a database; pretending otherwise with
        // an async runtime would be a second concurrency model for four routes.
        std::thread::spawn(move || {
            if let Err(e) = handle_connection(stream, &|request| app.handle(request)) {
                eprintln!("connection error: {e}");
            }
        });
    }
}
