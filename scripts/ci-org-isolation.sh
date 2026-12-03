#!/usr/bin/env bash
# ============================================================================
# ci-org-isolation.sh — the organisation boundary, on a DISPOSABLE PostgreSQL.
#
# Applies: schema.sql + seed.sql + platform (002) + RLS hardening (004) + RAG schema (005) +
# organisation isolation (006). Provisions pat_app, then runs the organisation-boundary suite through
# a pool as the restricted role. Nothing outside the throwaway cluster is touched.
# ============================================================================
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /Applications/Postgres.app/Contents/Versions/*/bin 2>/dev/null | tail -1)}"
PORT="${PAT_PGCHECK_PORT:-$(python3 -c 'import socket
s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')}"
PGDATA="$(mktemp -d)/pgdata"; DB=core
cleanup() { "$PGBIN/pg_ctl" -D "$PGDATA" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$(dirname "$PGDATA")"; }
trap cleanup EXIT
say() { printf '\033[1m%s\033[0m\n' "$*"; }

"$PGBIN/initdb" -D "$PGDATA" -U pat --auth=trust >/dev/null
"$PGBIN/pg_ctl" -D "$PGDATA" -o "-p $PORT -k /tmp -c listen_addresses=127.0.0.1" -l "$PGDATA/log" start >/dev/null; sleep 1
"$PGBIN/createdb" -h 127.0.0.1 -p "$PORT" -U pat "$DB"
PSQL=("$PGBIN/psql" -h 127.0.0.1 -p "$PORT" -U pat -d "$DB" -q -v ON_ERROR_STOP=1)

say "1/3  schema + proposals 002, 004, 005, 006"
"${PSQL[@]}" -f "$ROOT/schema.sql" >/dev/null 2>&1
"${PSQL[@]}" -f "$ROOT/seed.sql" >/dev/null 2>&1
"${PSQL[@]}" -f "$ROOT/migrations/pg/002_platform.sql" >/dev/null 2>&1
"${PSQL[@]}" -f "$ROOT/migrations/pg/proposed/004_rls_hardening.sql" >/dev/null 2>&1
"${PSQL[@]}" -f "$ROOT/migrations/pg/proposed/005_rag_joint_index.sql" >/dev/null 2>&1
"${PSQL[@]}" -f "$ROOT/migrations/pg/proposed/006_organisation_isolation.sql"

say "2/3  restricted role"
"$ROOT/scripts/provision-app-role.sh" --dsn "postgres://pat@127.0.0.1:$PORT/$DB" >/dev/null
echo "     ✓ pat_app provisioned"

say "3/3  organisation isolation (10 tests, as pat_app)"
PAT_TEST_PG="postgres://pat_app@127.0.0.1:$PORT/$DB" node --test "$ROOT/tests/org-isolation.test.js"
