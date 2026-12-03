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
DB="core"
APP_DSN="postgres://pat_app@127.0.0.1:$PORT/$DB"
ADMIN_DSN="postgres://pat@127.0.0.1:$PORT/$DB"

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
"$PGBIN/createdb" -h 127.0.0.1 -p "$PORT" -U pat "$DB"

say "2/6  existing schema + seed (unchanged)"
"${PSQL[@]}" -f "$ROOT/schema.sql"
"${PSQL[@]}" -f "$ROOT/seed.sql"
"${PSQL[@]}" -f "$ROOT/migrations/pg/002_platform.sql"

say "3/6  PROPOSED hardening (applied here only): RLS + the RAG schema"
"${PSQL[@]}" -f "$ROOT/migrations/pg/proposed/004_rls_hardening.sql"
"${PSQL[@]}" -f "$ROOT/migrations/pg/proposed/005_rag_joint_index.sql"

say "4/6  provision the restricted role and its grants"
PGPASSWORD="" "$ROOT/scripts/provision-app-role.sh" --dsn "$ADMIN_DSN"

say "5/6  the existing suites, as the RESTRICTED role (regression proof)"
export PAT_TEST_PG="$APP_DSN"
run "posting contract (9)" node --test "$ROOT/tests/pg-posting-contract.test.js"
run "posting core (17)"    node --test "$ROOT/tests/pg-posting-core.test.js"
run "FX boundary (13)"     node --test "$ROOT/tests/fx-boundary.test.js"
run "ledger routing (12)"  node --test "$ROOT/tests/ledger-core.test.js"

say "6/6  isolation, RAG schema invariants, and the scoped runtime"
run "tenant isolation (15)" node --test "$ROOT/tests/tenant-isolation.test.js"
echo "     (the RAG schema invariants need the owner role: they build versions and check RLS from both sides)"
run "RAG schema invariants (13)" env PAT_TEST_PG="$ADMIN_DSN" PAT_TEST_APP_ROLE="${PAT_APP_ROLE:-pat_app}" node --test "$ROOT/tests/rag-schema.test.js"
echo "     (rust: scoped transactions, policy, runtime — connecting as the app role)"
run "rust: runtime + persistence (runtime as ${PAT_APP_ROLE:-pat_app})" \
  env PAT_TEST_PG="$ADMIN_DSN" PAT_TEST_PG_APP="$APP_DSN" \
  cargo test -q --manifest-path "$ROOT/Cargo.toml" -p patia-persistence -p patia-runtime

say "summary"
if [ "$FAILED_COUNT" -eq 0 ]; then
  echo "  all groups passed on the disposable environment"
else
  echo "  $FAILED_COUNT group(s) failed:$FAILED_LIST"
  exit 1
fi
echo "     rollback (if this had been a live database): ALTER TABLE … NO FORCE ROW LEVEL SECURITY; and DROP ROLE pat_app;"
