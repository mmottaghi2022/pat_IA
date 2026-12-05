# PPR runtime ownership forensics

Read-only. No source, schema, migration, DB write, package install, commit or push.
Confidence: **O** observed in source · **T** covered by a test · **RV** verified at runtime · **D** documented only ·
**I** inferred · **C** contradicted by code · **U** unknown.

## 1. What `patia-runtime` is

```rust
pub struct PlatformRuntime {
    database: RwLock<Database>,                     // private connection
    snapshot: RwLock<Option<Arc<ConfigSnapshot>>>,  // immutable config pointer
}
```
`crates/patia-runtime/src/runtime.rs:93-96` · **O**

- `new(dsn)` connects and holds an empty snapshot (`:101-106`) · **O**
- `load(...)` validates a candidate config, writes an audit event, swaps the `Arc` (`:118`) · **O**
- `snapshot()` returns a cloned `Arc`, so an in-flight request keeps its version (`:123`) · **O**
- Grep for `INSERT|UPDATE|DELETE|CREATE TABLE|migrate|pg_dump|pg_restore` in `runtime.rs`: **none** · **O**
- The connection is used for **configuration loading and auditing only**. No business read or write · **O**

## 2. Who instantiates it

| Site | Kind |
|---|---|
| `crates/patia-runtime/tests/platform_runtime.rs:68,94,111,135,147,167` (+ imports at `:14,19`) | **test-only** |

**No production binary, service, worker, CLI or integration constructs `PlatformRuntime`.** · **O**

`patia-api` — the running Rust service — imports only pure modules:

```rust
use patia_runtime::policy::{self, AccessRequest, AccessScope, Action};  // identity.rs:41
use patia_runtime::{ExecutionContext, Permission, PermissionSet};       // identity.rs:42
```
`crates/patia-api/src/server.rs:39` imports `patia_runtime::policy::Action` for its gate. · **O**

`policy.rs` and `permissions.rs` contain **zero** database references · **O**

## 3. Is the config snapshot consumed by production request execution?

**No.** Nothing in `patia-api`, `server.js` or `patia-accounting` calls `runtime.snapshot()` or `runtime.load()` —
grep for `PlatformRuntime|snapshot()` outside the runtime crate and its tests returns only the policy imports above. ·
**O / C** against any claim that configuration is version-pinned per request in production.

## 4. Are policy and permission checks consistently applied?

Two independent gates exist, and they are **not** the same logic:

| Path | Gate | Evidence |
|---|---|---|
| Rust API | `App::require_auth` → `gated(Action::…, …)` → `patia_runtime::policy` pure check | `server.rs:196, 236, 462` · **O** |
| Node/kernel | `kernel/auth.js` + `requireScope`, `KERNEL_SCOPE_GRANTS` | `kernel/execute.js`, `server.js:3023` · **O** |
| Rust accounting CLI | **no policy gate** — connects and posts | `crates/patia-accounting/src/main.rs:30` · **O** |
| Retrieval indexer | **no policy gate** (env config only) | `crates/patia-retrieval/src/bin/patia-indexer.rs` · **O** |
| JS posting library | **no authorisation** — trusts its caller | `ledger/posting.js:30` · **O** |

So the *policy* is shared conceptually but **not enforced uniformly**; the CLI and worker paths bypass it entirely.

## 5. Responsibility assessment

| Responsibility | Classification | Evidence |
|---|---|---|
| Application lifecycle (start/stop) | **Absent in runtime**; Node owns its own shutdown | `server.js:4087-4122` · **O** |
| Configuration management | **Implemented but test-only** in runtime | `runtime.rs:118`; constructions only in tests · **O/T** |
| Database connection ownership | **Absent** — runtime holds one private connection nobody uses; four independent connection points | `runtime.rs:103`; `patia-api server.rs:41-102`; `main.rs:30` (CLI); `server.js:34` · **O** |
| Transaction coordination | **Absent** — each path owns its own transaction | `posting.rs:173,183,190`; `stock.rs:58`; `posting.js:321,767` · **O** |
| Authorization / policy enforcement | **Implemented (library) + enforced in API**; not enforced in CLI/worker/library callers | §4 · **O** |
| Tenant context | **Implemented as a type** (`OperationScope`, `set_scope`); enforced only where used | `posting.rs` `set_scope`; `scoped.rs:130` · **O** |
| Background job coordination | **Absent in runtime**; retrieval has its own lease loop | `crates/patia-retrieval/src/jobs.rs` · **O** |
| Recovery / reconciliation | **Absent** | `documents/PPR_RECOVERY_CAPABILITY_MAP.md` · **D** |
| Health / readiness | **Implemented in `patia-api` only** (`/health`: database, chain, config) | `server.rs:9,196,272-296` · **O** |
| Audit logging | **Implemented** (`patia-audit`), written by the runtime *when it is used* and by promotion | `crates/patia-audit/src/lib.rs`; `patia-runtime/src/runtime.rs:215-233` · **O/T** |
| Shutdown / resource cleanup | **Implemented in Node** (pool.end, SQLite close); **absent in Rust API** (no signal handler in `main.rs`) | `server.js:4087-4122`; `patia-api/src/main.rs` · **O** |

## 6. Conclusion

`patia-runtime` is a **policy + configuration library with a private connection**, instantiated **only by tests**. It is
not a runtime in the operational sense. The architectural transition it was meant to lead is **incomplete, not
fragmented by design**: the capability map itself lists central coordination, connection registry, recovery state,
backup/restore and readiness as not implemented.

**Intentional modularity (policy as a library) — yes. Intentional absence of a central DB/transaction owner — not
evidenced, and contradicted by the fact that four components each open their own connection and two own their own
transactions.**
