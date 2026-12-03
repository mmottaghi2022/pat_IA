#!/usr/bin/env bash
# ============================================================================
# ci-rag-schema.sh — prove the PROPOSED RAG schema on a throwaway PostgreSQL.
#
# Nothing here touches a live system, and nothing applies the proposal to the real database:
# the cluster is created in a temp directory, the proposal is applied there, the invariant tests
# run against it, and the cluster is destroyed.
#
#   ./scripts/ci-rag-schema.sh
#
# What it establishes (documents/MILESTONE_M12_AUDIT.md §2):
#   · the schema applies to an empty database and is idempotent;
#   · reproducibility, candidate isolation, single-active, atomic promotion/rollback;
#   · tenant isolation under FORCE RLS with a NOSUPERUSER application role — and the measured
#     fact that a superuser bypasses it.
# ============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /Applications/Postgres.app/Contents/Versions/*/bin 2>/dev/null | tail -1)}"
PORT="${PAT_PGCHECK_PORT:-$(python3 -c 'import socket
s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')}"
PGDATA="$(mktemp -d)/pgdata"
DB="core"

command -v node >/dev/null 2>&1 || { echo "node not found" >&2; exit 2; }
[ -n "${PGBIN:-}" ] && [ -x "$PGBIN/initdb" ] || { echo "PostgreSQL binaries not found; set PGBIN" >&2; exit 2; }

cleanup() { "$PGBIN/pg_ctl" -D "$PGDATA" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$(dirname "$PGDATA")"; }
trap cleanup EXIT

say() { printf '\033[1m%s\033[0m\n' "$*"; }

say "1/5  cluster on :$PORT"
"$PGBIN/initdb" -D "$PGDATA" -U pat --auth=trust >/dev/null
"$PGBIN/pg_ctl" -D "$PGDATA" -o "-p $PORT -k /tmp -c listen_addresses=127.0.0.1" -l "$PGDATA/log" start >/dev/null \
  || { echo "cluster failed to start; log:" >&2; tail -20 "$PGDATA/log" >&2; exit 2; }
sleep 1
"$PGBIN/createdb" -h 127.0.0.1 -p "$PORT" -U pat "$DB"

PSQL=("$PGBIN/psql" -h 127.0.0.1 -p "$PORT" -U pat -d "$DB" -q -v ON_ERROR_STOP=1)

say "2/5  platform schema (the audit trail the RAG functions write to)"
"${PSQL[@]}" -f "$ROOT/migrations/pg/002_platform.sql" >/dev/null

say "3/5  the PROPOSED RAG schema (not applied anywhere else)"
"${PSQL[@]}" -f "$ROOT/migrations/pg/proposed/005_rag_joint_index.sql"
# A NOSUPERUSER role: without one, RLS is decoration (measured — see the audit).
"${PSQL[@]}" -c "CREATE ROLE pat_rag_app NOSUPERUSER LOGIN" 
"${PSQL[@]}" -c "GRANT USAGE ON SCHEMA rag, platform TO pat_rag_app;
                 GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA rag TO pat_rag_app;
                 GRANT SELECT, INSERT ON platform.audit_event TO pat_rag_app;
                 GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA rag TO pat_rag_app;"

say "4/5  invariants (reproducibility, isolation, promotion, feedback, embeddings)"
PAT_TEST_PG="postgres://pat@127.0.0.1:$PORT/$DB" node --test "$ROOT/tests/rag-schema.test.js"

say "5/5  done — the proposal holds its invariants on a throwaway database"
