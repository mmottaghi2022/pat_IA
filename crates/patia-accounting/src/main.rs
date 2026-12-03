//! `pat-ledger` — the Rust posting core, driven as a JSON-lines filter.
//!
//!   pat-ledger --dsn postgres://… --ops ops.jsonl [--out results.jsonl]
//!   pat-ledger --dsn postgres://… --trial-balance
//!   pat-ledger --dsn postgres://… --balance 2000 USD
//!   pat-ledger --dsn postgres://… --verify-chain
//!
//! The filter interface exists so the conformance harness can drive BOTH implementations
//! with the same corpus and diff the resulting ledger. It is deliberately not an HTTP
//! service yet: a service needs a deployment story, and a deployment story needs the two
//! cores to agree first (Debug_1 §6.5.3).

use std::fs;
use std::io::{BufRead, BufReader, Write};

use patia_accounting::model::Operation;
use patia_accounting::posting;

fn arg(name: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    let i = args.iter().position(|a| a == name)?;
    args.get(i + 1).cloned()
}

fn flag(name: &str) -> bool {
    std::env::args().any(|a| a == name)
}

fn connect(dsn: &str) -> Result<postgres::Client, String> {
    postgres::Client::connect(dsn, postgres::NoTls).map_err(|e| format!("cannot connect: {e}"))
}

fn main() {
    let dsn = match arg("--dsn").or_else(|| std::env::var("PAT_TEST_PG").ok()) {
        Some(d) => d,
        None => {
            eprintln!("usage: pat-ledger --dsn <postgres url> --ops <file> | --trial-balance | --balance <code> <ccy> | --verify-chain");
            std::process::exit(2);
        }
    };

    let mut client = match connect(&dsn) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    };

    if flag("--trial-balance") {
        match posting::trial_balance(&mut client) {
            Ok(rows) => {
                println!("{}", serde_json::json!({ "trial_balance": rows }));
                return;
            }
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
    }

    if flag("--verify-chain") {
        match verify_chain(&mut client) {
            Ok(v) => {
                println!("{v}");
                return;
            }
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
    }

    if flag("--balance") {
        let args: Vec<String> = std::env::args().collect();
        let i = args.iter().position(|a| a == "--balance").unwrap();
        let code = args.get(i + 1).cloned().unwrap_or_default();
        let ccy = args.get(i + 2).cloned().unwrap_or_else(|| "USD".into());
        match posting::balance(&mut client, &code, &ccy) {
            Ok(v) => println!("{}", serde_json::json!({ "code": code, "currency": ccy, "net": v })),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
        return;
    }

    let ops_path = match arg("--ops") {
        Some(p) => p,
        None => {
            eprintln!("nothing to do: pass --ops <file>, or --trial-balance / --balance / --verify-chain");
            std::process::exit(2);
        }
    };

    let file = match fs::File::open(&ops_path) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("cannot open {ops_path}: {e}");
            std::process::exit(1);
        }
    };
    let mut out: Box<dyn Write> = match arg("--out") {
        Some(p) => Box::new(fs::File::create(p).expect("cannot create output")),
        None => Box::new(std::io::stdout()),
    };

    for line in BufReader::new(file).lines() {
        let line = match line {
            Ok(l) => l,
            Err(e) => {
                eprintln!("read error: {e}");
                std::process::exit(1);
            }
        };
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let record: serde_json::Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                writeln!(out, "{}", serde_json::json!({ "ok": false, "error": format!("bad json: {e}") })).ok();
                continue;
            }
        };
        let op_value = record.get("op").cloned().unwrap_or(record);
        let op: Operation = match serde_json::from_value(op_value) {
            Ok(o) => o,
            Err(e) => {
                writeln!(out, "{}", serde_json::json!({ "ok": false, "error": format!("bad operation: {e}") })).ok();
                continue;
            }
        };
        match posting::apply(&mut client, &op) {
            Ok(result) => {
                writeln!(out, "{}", serde_json::json!({ "ok": true, "operation_type": op.operation_type, "result": result })).ok();
            }
            Err(e) => {
                writeln!(out, "{}", serde_json::json!({ "ok": false, "operation_type": op.operation_type, "error": e })).ok();
            }
        }
        out.flush().ok();
    }
}

/// The chain verifier the ledger has (verify_chain() in the schema) — reported as a single
/// boolean plus the failures, so the harness can compare the two implementations' ledgers.
fn verify_chain(client: &mut postgres::Client) -> Result<serde_json::Value, String> {
    let rows = client
        .query("SELECT seq, event_id::text, ok, reason FROM ledger.verify_chain()", &[])
        .map_err(|e| e.to_string())?;
    let mut checked = 0;
    let mut failures = Vec::new();
    for row in rows {
        checked += 1;
        let ok: bool = row.get(2);
        if !ok {
            let seq: Option<i64> = row.get(0);
            let event_id: String = row.get(1);
            let reason: Option<String> = row.get(3);
            failures.push(serde_json::json!({ "seq": seq, "event_id": event_id, "reason": reason }));
        }
    }
    Ok(serde_json::json!({ "ok": failures.is_empty(), "checked": checked, "failures": failures }))
}
