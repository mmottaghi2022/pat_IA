#!/usr/bin/env bash
# ============================================================================
# ci-isolation.sh — P0a–P0c verification on a DISPOSABLE PostgreSQL.
#
# Nothing here touches a live system: the cluster is created under a temp directory, the proposed
# role/RLS/RAG DDL is applied there only, the restricted role is provisioned there only, and the
# cluster is destroyed at the end.
#
# It answers the authorisation's verification list:
#   1. a restricted role exists (NOSUPERUSER, NOBYPASSRLS) and is the one services would use;
#   2. the existing accounting/operational workflows still pass under that role;
#   3. transaction-local scope behaves under pooling (missing, invalid, switching, reuse);
#   4. cross-tenant access is refused;
#   5. the platform runtime works when its own tables are FORCE-RLS'd;
#   6. the RAG schema's own invariants still hold with the hardened RLS in place.
#
#   ./scripts/ci-isolation.sh
# ============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /Applications/Postgres.app/Contents/Versions/*/bin 2>/dev/null | tail -1)}"
PORT="${PAT_PGCHECK_PORT:-$(python3 -c 'import socket
s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')}"
PGDATA="$(mktemp -d)/pgdata"
DB="core"          # tenant isolation + RLS + RAG invariants
DB_ORG="core_org"  # organisation isolation
DB_CTX="core_ctx"  # execution context
APP_DSN="postgres://pat_app@127.0.0.1:$PORT/$DB"
ADMIN_DSN="postgres://pat@127.0.0.1:$PORT/$DB"
APP_DSN_ORG="postgres://pat_app@127.0.0.1:$PORT/$DB_ORG"
ADMIN_DSN_ORG="postgres://pat@127.0.0.1:$PORT/$DB_ORG"
APP_DSN_CTX="postgres://pat_app@127.0.0.1:$PORT/$DB_CTX"
ADMIN_DSN_CTX="postgres://pat@127.0.0.1:$PORT/$DB_CTX"

[ -n "${PGBIN:-}" ] && [ -x "$PGBIN/initdb" ] || { echo "PostgreSQL binaries not found; set PGBIN" >&2; exit 2; }
command -v cargo >/dev/null 2>&1 || export PATH="$HOME/.cargo/bin:$PATH"

cleanup() { "$PGBIN/pg_ctl" -D "$PGDATA" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$(dirname "$PGDATA")"; }
trap cleanup EXIT
say() { printf '\033[1m%s\033[0m\n' "$*"; }

FAILED_COUNT=0
FAILED_LIST=""
run() {            # run <label> <command...>
  local label="$1"; shift
  local out
  if out="$("$@" 2>&1)"; then
    printf '  \033[32m✓\033[0m %s\n' "$label"
    printf '%s\n' "$out" | grep -E "^# (tests|pass|fail|skipped|todo)|test result: ok" | sed 's/^/      /' || true
  else
    printf '  \033[31m✗\033[0m %s\n' "$label"
    printf '%s\n' "$out" | grep -E "^# (tests|pass|fail)|^not ok|^ *error|panicked" | head -20 | sed 's/^/      /' || true
    FAILED_COUNT=$((FAILED_COUNT + 1))
    FAILED_LIST="$FAILED_LIST
    · $label"
  fi
}
PSQL=("$PGBIN/psql" -h 127.0.0.1 -p "$PORT" -U pat -d "$DB" -q -v ON_ERROR_STOP=1)

say "1/6  throwaway cluster on :$PORT"
"$PGBIN/initdb" -D "$PGDATA" -U pat --auth=trust >/dev/null
"$PGBIN/pg_ctl" -D "$PGDATA" -o "-p $PORT -k /tmp -c listen_addresses=127.0.0.1" -l "$PGDATA/log" start >/dev/null \
  || { echo "cluster failed to start:" >&2; tail -20 "$PGDATA/log" >&2; exit 2; }
sleep 1
for database in "$DB" "$DB_ORG" "$DB_CTX"; do
  "$PGBIN/createdb" -h 127.0.0.1 -p "$PORT" -U pat "$database"
done

say "2/6  existing schema + seed + proposal stack, in each of the three databases"
for database in "$DB" "$DB_ORG" "$DB_CTX"; do
  PSQL_DB=("$PGBIN/psql" -h 127.0.0.1 -p "$PORT" -U pat -d "$database" -q -v ON_ERROR_STOP=1)
  "${PSQL_DB[@]}" -f "$ROOT/schema.sql" >/dev/null
  "${PSQL_DB[@]}" -f "$ROOT/seed.sql" >/dev/null
  "${PSQL_DB[@]}" -f "$ROOT/migrations/pg/002_platform.sql" >/dev/null
  "${PSQL_DB[@]}" -f "$ROOT/migrations/pg/proposed/004_rls_hardening.sql" >/dev/null
  "${PSQL_DB[@]}" -f "$ROOT/migrations/pg/proposed/005_rag_joint_index.sql" >/dev/null
  "${PSQL_DB[@]}" -f "$ROOT/migrations/pg/proposed/006_organisation_isolation.sql" >/dev/null
  echo "     ✓ $database"
done

say "3/6  provision the restricted role and its grants (cluster role, per-database grants)"
for dsn in "$ADMIN_DSN" "$ADMIN_DSN_ORG" "$ADMIN_DSN_CTX"; do
  "$ROOT/scripts/provision-app-role.sh" --dsn "$dsn" >/dev/null
done
echo "     ✓ pat_app provisioned in three databases"

say "4/6  the existing suites, as the RESTRICTED role (regression proof)"
export PAT_TEST_PG="$APP_DSN"
run "posting contract (9)" node --test "$ROOT/tests/pg-posting-contract.test.js"
run "posting core (17)"    node --test "$ROOT/tests/pg-posting-core.test.js"
run "FX boundary (13)"     node --test "$ROOT/tests/fx-boundary.test.js"
run "ledger routing (12)"  node --test "$ROOT/tests/ledger-core.test.js"

say "5/6  isolation, RAG schema invariants, and the scoped runtime"
run "tenant isolation (15)" node --test "$ROOT/tests/tenant-isolation.test.js"
run "organisation isolation (9)" env PAT_TEST_PG="$APP_DSN_ORG" node --test "$ROOT/tests/org-isolation.test.js"
echo "     (the RAG schema invariants need the owner role: they build versions and check RLS from both sides)"
run "RAG schema invariants (13)" env PAT_TEST_PG="$ADMIN_DSN" PAT_TEST_APP_ROLE="${PAT_APP_ROLE:-pat_app}" node --test "$ROOT/tests/rag-schema.test.js"
echo "     (rust: scoped transactions, policy, runtime — connecting as the app role)"
run "rust: runtime + persistence (runtime as ${PAT_APP_ROLE:-pat_app})" \
  env PAT_TEST_PG="$ADMIN_DSN" PAT_TEST_PG_APP="$APP_DSN" \
  cargo test --manifest-path "$ROOT/Cargo.toml" -p patia-persistence -p patia-runtime

# The context path: a JS-minted assertion verified by Rust, resolved against the membership register.
JS_TOKEN="$(PAT_CONTEXT_SECRET="context-test-secret-0123456789abcdef" node "$ROOT/kernel/context-token.js" \
  "99999999-0000-0000-0000-0000000000a1" "11111111-1111-1111-1111-111111111111" "aaaaaaaa-0000-0000-0000-00000000000a" 60 || echo "")"
run "context: JS-minted assertion + membership resolution (9)" \
  env PAT_TEST_PG="$APP_DSN_CTX" PAT_TEST_JS_TOKEN="$JS_TOKEN" \
  cargo test --manifest-path "$ROOT/Cargo.toml" -p patia-api --test context

say "6/6  done"

say "summary"
if [ "$FAILED_COUNT" -eq 0 ]; then
  echo "  all groups passed on the disposable environment"
else
  echo "  $FAILED_COUNT group(s) failed:$FAILED_LIST"
  exit 1
fi
echo "     rollback (if this had been a live database): ALTER TABLE … NO FORCE ROW LEVEL SECURITY; and DROP ROLE pat_app;"
