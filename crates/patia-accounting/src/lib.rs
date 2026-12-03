//! Pat ledger — the posting core, in Rust.
//!
//! Debug_1 D-CORE-1c. The JavaScript core (`ledger/posting.js`) defines the contract:
//! `apply(op)` / `postEvent` / `reverse` / `balance` / `trialBalance`. This crate
//! implements the same contract against the same database, so the two can be run over an
//! identical corpus and compared — which is the only way a port can be trusted.
//!
//! What it is for: exact arithmetic (i64 minor units, never a float), typed invariants,
//! and a single writer. What it is NOT: a new design. Every rule here is a rule the JS
//! core already has, and where the two could disagree, the database invariants from
//! wave 3a are the referee — per-currency balance, a content hash chain, closed events,
//! idempotency on (source_ref, event_type), and stock moving only through a consumption row.

pub mod money;
pub mod model;
pub mod posting;
pub mod stock;
