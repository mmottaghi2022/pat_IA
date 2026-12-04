#!/usr/bin/env bash
# ============================================================================
# db-bootstrap.sh — create the platform's stores from nothing, in the right order.
#
# The platform needs exactly three things (§DATA_STORES.md):
#
#   1. PostgreSQL database `core`  → schemas ledger (money), core (warehouse/operations),
#                                    platform (tenancy, identity, config, audit), rag (derived index)
#   2. SQLite file `pat.db`        → the cognitive/workflow layer (intake, xdoc catalogue, mail,
#                                    procedures, traces) — never authoritative for money or identity
#   3. `var/documents/`            → document artifacts, content-addressed, hashed into SQLite
#
# What it does NOT do: seed demo data (--seed opt-in), touch an existing database's rows, or apply
# the *proposed* migrations 004–007 (they are change-controlled; this script stops at 003 and says so).
#
#   ./scripts/db-bootstrap.sh --dsn postgres://… --sqlite ./pat.db --dry-run
#   ./scripts/db-bootstrap.sh --dsn postgres://… --sqlite ./pat.db
#   ./scripts/db-bootstrap.sh --dsn … --verify-only
# ============================================================================
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /Applications/Postgres.app/Contents/Versions/*/bin 2>/dev/null | tail -1)}"
DSN=""; SQLITE=""; DRY=0; SEED=0; VERIFY_ONLY=0

while [ $# -gt 0 ]; do
  case "$1" in
    --dsn) DSN="$2"; shift 2 ;;
    --sqlite) SQLITE="$2"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --seed) SEED=1; shift ;;
    --verify-only) VERIFY_ONLY=1; shift ;;
    -h|--help) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

[ -n "$DSN" ] || { echo "--dsn is required (e.g. postgres://pat@127.0.0.1:55432/core)" >&2; exit 2; }
SQLITE="${SQLITE:-$ROOT/pat.db}"

say()  { printf '\033[1m%s\033[0m\n' "$*"; }
step() { printf '  %-46s' "$1"; }
ok()   { printf '\033[32m✓\033[0m %s\n' "${1:-}"; }
skip() { printf '\033[2m%s\033[0m\n' "$1"; }
run()  { if [ "$DRY" = "1" ]; then skip "(dry run) $*"; else "$@"; fi; }

read -r PG_HOST PG_PORT PG_USER DB_NAME <<<"$(python3 - "$DSN" <<'PY_DSN'
import sys, urllib.parse as u
p = u.urlparse(sys.argv[1])
print(p.hostname or "127.0.0.1", p.port or 5432, p.username or "pat", (p.path or "/core").lstrip("/"))
PY_DSN
)"
CREATEDB=("$PGBIN/createdb" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER")
MAINT=("$PGBIN/psql" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d postgres -q -X -v ON_ERROR_STOP=1)
PSQL=("$PGBIN/psql" "$DSN" -q -v ON_ERROR_STOP=1 -X)

say "PostgreSQL · database '$DB_NAME'"

if [ "$VERIFY_ONLY" = "0" ]; then
  step "database exists"
  if "${MAINT[@]}" -tAc "SELECT 1 FROM pg_database WHERE datname='$DB_NAME'" 2>/dev/null | grep -q 1; then
    ok "already there"
  else
    if [ "$DRY" = "1" ]; then skip "(dry run) createdb $DB_NAME"; else "${CREATEDB[@]}" "$DB_NAME"; ok "created"; fi
  fi

  step "extensions (pgcrypto: gen_random_uuid)"
  if [ "$DRY" = "1" ]; then skip "(dry run) CREATE EXTENSION pgcrypto"; else "${PSQL[@]}" -c "CREATE EXTENSION IF NOT EXISTS pgcrypto"; ok "pgcrypto"; fi

  step "schema.sql → ledger + core schemas"
  if [ "$DRY" = "1" ]; then skip "(dry run) schema.sql"; else "${PSQL[@]}" -f "$ROOT/schema.sql" >/dev/null; ok "ledger + core"; fi
fi

# Migrations are applied in numeric order, and only the ones that are *approved*: 002 platform and
# 003 FX. 004–007 are proposals (RLS hardening, RAG, organisation isolation, feedback/eval) and are
# applied only by their harnesses until a human authorises them.
MIGRATIONS=(
  "migrations/pg/002_platform.sql"
  "migrations/pg/003_fx_rates.sql"
)
for migration in "${MIGRATIONS[@]}"; do
  step "migration $migration"
  if [ "$DRY" = "1" ]; then skip "(dry run) $migration"; else "${PSQL[@]}" -f "$ROOT/$migration" >/dev/null; ok "applied"; fi
done

if [ "$SEED" = "1" ]; then
  step "seed.sql (demo chart of accounts, parties, items)"
  if [ "$DRY" = "1" ]; then skip "(dry run) seed.sql"; else "${PSQL[@]}" -f "$ROOT/seed.sql" >/dev/null; ok "seeded"; fi
else
  step "seed data"; skip "not applied (pass --seed)"
fi

say ""
say "SQLite · $SQLITE"
if [ "$VERIFY_ONLY" = "0" ]; then
  step "cognitive/workflow store"
  if [ "$DRY" = "1" ]; then skip "(dry run) node migrations"; else
    node -e '
      const Database = require(process.argv[1] + "/node_modules/better-sqlite3");
      const { runMigrations } = require(process.argv[1] + "/migrations");
      const db = new Database(process.argv[2]);
      db.pragma("foreign_keys = ON");
      const result = runMigrations(db);
      const tables = db.prepare("SELECT count(*) c FROM sqlite_master WHERE type=?").get("table").c;
      console.log(`       ${tables} tables · schema v${result.to}`);
    ' "$ROOT" "$SQLITE"
    ok
  fi
fi

say ""
say "Filesystem · document artifacts"
step "var/documents (content-addressed originals + conversions)"
if [ "$DRY" = "1" ]; then skip "(dry run) mkdir var/documents var/intake"; else mkdir -p "$ROOT/var/documents" "$ROOT/var/intake"; ok "var/documents, var/intake"; fi

say ""
say "Verification"
if [ "$DRY" = "1" ]; then skip "(dry run: nothing verified)"; else
  "${PSQL[@]}" -tA -F' | ' <<'SQL' | sed 's/^/  /'
SELECT 'schemas: ' || string_agg(nspname, ', ' ORDER BY nspname)
  FROM pg_namespace WHERE nspname IN ('ledger','core','platform','rag');
SELECT 'tables:  ' || count(*) FROM pg_tables WHERE schemaname IN ('ledger','core','platform','rag');
SELECT 'roles:   ' || coalesce(string_agg(rolname, ', '), 'none')
  FROM pg_roles WHERE rolname IN ('pat','pat_app');
SQL
  node -e '
    const db = new (require(process.argv[1] + "/node_modules/better-sqlite3"))(process.argv[2], { readonly: true });
    console.log("  sqlite:  " + db.prepare("SELECT count(*) c FROM sqlite_master WHERE type=?").get("table").c + " tables · " + db.prepare("PRAGMA user_version").get().user_version + " → schema version");
  ' "$ROOT" "$SQLITE"
fi
say ""
say "Done. 004–007 (RLS hardening, RAG, organisation isolation, feedback/eval) are NOT applied:"
say "       they are change-controlled and run only in their harnesses."
