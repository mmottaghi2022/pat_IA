# The platform's data stores — inventory, ownership, and how to create them

**Status:** decision document. Measured against the repository and the two live clusters on this machine.
**Rule this document exists to settle:** *which store owns which fact*, because the same facts currently
exist in two places in four domains, and a migration cannot be reviewed while that is true.

---

## 1. What exists today (measured)

| Store | Where | Size | Contents |
|---|---|---|---|
| **PostgreSQL `core`** | `:5432`, cluster `var-18` (created Oct 2) — live data | — | `ledger` (5 tables: 24 accounts · 13 events · 26 entries) · `core` (13 tables: parties, items, boms, bom_lines, batches, stock_movements, warehouses, documents, followups, org_nodes, movement mappings, inventory_subledger_balance) |
| **SQLite `pat.db`** | repository root | 8 MB | 69 tables (51 logical + FTS5 shadows): documents/xdoc catalogue 24 · workflow/procedures/cost 24 · identity/settings/security 10 · mail 4 · agent memory 2 · other 5 |
| **Filesystem** | `var/documents/` | 3.0 MB | originals + converted artifacts, content-addressed, hashed into SQLite |

Declared in the repository but **not** in the live database: `ledger.chain`, `ledger.fx_rates`,
`platform.*` (11 tables), `rag.*` (8 tables). The live `core` is at roughly **M6 schema level**: no hash
chain, no FX store, no platform layer.

---

## 2. Ownership matrix — the decision

Two stores and a filesystem. Not one database, not one per domain.

| Domain | Owning store | Why | Never stored there |
|---|---|---|---|
| **Money — ledger** | PG `ledger` | per-currency balance, hash chain, closed events, idempotency are database triggers; the ledger must not be re-implementable | copies of balances (derived, never stored) |
| **Warehouse / operations** | PG `core` | stock moves through a consumption trigger; costing reads batches under `FOR UPDATE` | a second warehouse master |
| **Tenancy, identity, permissions, config versions, audit, outbox** | PG `platform` | RLS needs the membership register server-side; audit needs one chain; config versions are governance | session tokens (they are local, short-lived, and per-device) |
| **Retrieval index (M12)** | PG `rag` | derived from both stores; the joint index needs cross-schema joins (`rag.node → core.items`) | any fact that is authoritative elsewhere |
| **Document intake, artifacts, extractions, reviews, Xdoc catalogue** | SQLite `pat.db` | high-frequency workflow writes, single-writer by design, and a 24-table catalogue that is configuration rather than enterprise data | the *business* document (that is PG `core.documents`) |
| **Mail intake** | SQLite `pat.db` | a mailbox is local evidence; the report it carries becomes a booking in PG | the booking itself |
| **Procedures, workflows, approvals, delegations, followups, cost centres** | SQLite `pat.db` | cognitive/workflow layer; also the source of the RAG `procedure` nodes | money, stock |
| **Agent conversations and traces** | SQLite `pat.db` | operational telemetry, never an authority | — |
| **Document bytes** | Filesystem `var/documents` | a database is the wrong place for PDFs; the hash is in SQLite, the evidence citation cites page + hash | — |

**Why not one store?** Moving 51 SQLite tables into PostgreSQL is a rewrite of the cognitive layer, not a
migration, and it buys nothing: those tables are single-writer and workflow-shaped. Keeping them apart is
what lets SQLite keep being a fast, disposable, offline store while PostgreSQL stays the authority.

**Why not one database per domain** (a `documents` db, a `settings` db, a `ledger` db, a `warehouse` db)?
Because the three-way match is a **transaction across domains**: invoice ↔ receipt ↔ PO ↔ stock movement
must commit or fail together, and separate databases cannot do that. One database with four schemas gives
the separation without splitting the transaction.

**Why not SQLite for RAG?** Settled in `documents/M12_AUDIT.md` (D1): shared, versioned, tenant-scoped
state needs roles, RLS and one backup path. No SQLite cache is to be built.

---

## 3. The four duplications that must be decided before any migration

These are real, and each one is currently a two-sources-of-truth bug waiting to happen.

| # | Duplication | Where both live | Decision |
|---|---|---|---|
| 1 | **`warehouses`** | SQLite `warehouses` **and** PG `core.warehouses` | **PG owns it.** Stock movements and batch location already depend on `core.warehouses`. The SQLite table becomes a read cache at most, and should be dropped rather than synchronised. |
| 2 | **`documents`** | SQLite `documents` (intake/workflow) **and** PG `core.documents` (business operations as JSONB) | **Both are legitimate, the name is not.** SQLite keeps intake metadata; PG keeps the business document. Proposal: rename the PG table to `core.operations` in a reviewed migration, so a reader cannot confuse the two. |
| 3 | **Identity and permissions** | SQLite `persons`, `role_scopes`, `person_scopes`, `security_roles/scopes`, `security_audit` **and** PG `platform.person`, `platform.membership` | **PG owns identity.** RLS enforces membership server-side; the Rust API already resolves from `platform.membership`. SQLite keeps only `sessions` (short-lived tokens) and caches. Migration: dual-read, then cut over, then drop the SQLite duplicates. |
| 4 | **Settings that govern access** | SQLite `platform_settings`, `platform_settings_history`, `jurisdiction_bases`, `tax_rates` **and** PG `platform.platform_config_versions`, `platform.organisation_settings` | **Split by kind.** Configuration that decides obligations, rounding or currency is governance → PG config versions (versioned, audited, activation-swapped). UI/workflow preferences stay in SQLite. `jurisdiction` and `tax_rates` therefore move to PG. |

Until these four are decided, any "migration to PostgreSQL" is ambiguous: it is not clear whether it is a
move or a copy. **This document decides them; the moves themselves are separate, reviewed migrations.**

---

## 4. How to create the stores from nothing

`scripts/db-bootstrap.sh` (tested on a throwaway cluster):

```
$ ./scripts/db-bootstrap.sh --dsn postgres://pat@127.0.0.1:PORT/core --sqlite ./pat.db
PostgreSQL · database 'core'
  database exists                     ✓ created
  extensions (pgcrypto)               ✓ pgcrypto
  schema.sql → ledger + core          ✓ ledger + core
  migration 002_platform.sql          ✓ applied
  migration 003_fx_rates.sql          ✓ applied
  seed data                           – not applied (pass --seed)
SQLite · ./pat.db
  cognitive/workflow store            ✓ 51 tables · schema v24
Filesystem · document artifacts
  var/documents                       ✓ var/documents, var/intake
Verification
  schemas: core, ledger, platform
  tables:  29
  roles:   pat
  sqlite:  51 tables · 24 → schema version
```

Properties, all deliberate:

* **idempotent** — a second run says "already there" and re-applies only what is missing;
* **dry run by default is not automatic** — `--dry-run` previews every statement;
* **`--verify-only`** reports state without touching anything;
* **seeding is opt-in** (`--seed`): demo chart of accounts, parties and items are not production data;
* **stops at 003** and says so: `004`–`007` (RLS hardening, RAG, organisation isolation, feedback/eval)
  are change-controlled and run only inside their harnesses;
* **never writes to an existing database's rows** — schema and migrations only.

Then, separately:

```bash
./scripts/provision-app-role.sh --dsn …      # pat_app: NOSUPERUSER, NOBYPASSRLS, grants
./scripts/pg-drift.sh --dsn …                # what is missing / extra vs this repository
./scripts/ci-cleanup.sh                      # remove throwaway clusters left by killed runs
```

---

## 5. Bringing the live database up to date (not done; needs approval)

The live `core` on `:5432` is at M6 level. The order would be:

1. **Back up** (`pg_dump -Fc core > core.pre-m12.dump`) and verify the dump restores into a throwaway
   cluster — a backup that has never been restored is a hope;
2. `db-bootstrap.sh --verify-only` against the live DSN for the exact missing list;
3. apply `002_platform.sql` and `003_fx_rates.sql` (additive: new schemas, new columns, no data rewrite);
4. decide the four duplications of §3 **before** applying `004`–`007`, because identity and settings must
   have one owner before RLS can enforce them;
5. apply `004`–`007` under their own approval, with the harness evidence from `M12_*_REPORT.md`.

Step 4 is the reason this document exists: applying RLS to `platform` while identity still lives in SQLite
would enforce an empty register — every scoped read returning nothing, and nobody able to sign in.

---

## 6. Open decisions requiring approval

| # | Decision | Default recommendation |
|---|---|---|
| 1 | Two stores (PG + SQLite) rather than one or per-domain databases | **accept** — §2 |
| 2 | PG owns identity and access-governing settings; SQLite keeps sessions and workflow prefs | **accept** — §3 |
| 3 | Rename PG `core.documents` → `core.operations` to end the name collision | **accept**, in a reviewed migration |
| 4 | Drop the SQLite `warehouses` copy | **accept** — PG is already authoritative for stock |
| 5 | Move `jurisdiction` and `tax_rates` to PG config versions | **accept**; it is what decides obligations |
| 6 | Back up and migrate the live `core@5432`, or rebuild it and migrate the data | needs a choice; the live ledger has **13 events / 26 entries** dated 2026‑09‑09 |
| 7 | Whether SQLite keeps its own `security_audit` chain alongside the PG audit chain | **keep, labelled** — two stores, two append-only logs, one governed chain in PG |

Nothing in §5 has been done. The live database is untouched (only `SELECT`s), and the `:5432` server is
currently running because this document needed to read it.
