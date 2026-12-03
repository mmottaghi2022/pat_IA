#!/usr/bin/env bash
# ============================================================================
# impact-map.sh — the RLS impact map, generated from the catalogue rather than written by hand.
#
# A hand-written map omits the tables nobody thought about, which are exactly the ones that break.
# This reads PostgreSQL's own catalogue: every table, its owner, whether RLS is enabled and forced,
# its policies, the grants the application role holds, and its row count. Runtime: a fresh cluster.
#
#   ./scripts/impact-map.sh                 # markdown to stdout
#   ./scripts/impact-map.sh > /tmp/map.md
# ============================================================================
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /Applications/Postgres.app/Contents/Versions/*/bin 2>/dev/null | tail -1)}"
PORT="${PAT_PGCHECK_PORT:-$(python3 -c 'import socket
s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')}"
PGDATA="$(mktemp -d)/pgdata"; DB=core
cleanup() { "$PGBIN/pg_ctl" -D "$PGDATA" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$(dirname "$PGDATA")"; }
trap cleanup EXIT
"$PGBIN/initdb" -D "$PGDATA" -U pat --auth=trust >/dev/null
"$PGBIN/pg_ctl" -D "$PGDATA" -o "-p $PORT -k /tmp -c listen_addresses=127.0.0.1" -l "$PGDATA/log" start >/dev/null; sleep 1
"$PGBIN/createdb" -h 127.0.0.1 -p "$PORT" -U pat "$DB"
PSQL=("$PGBIN/psql" -h 127.0.0.1 -p "$PORT" -U pat -d "$DB" -q -v ON_ERROR_STOP=1)
"${PSQL[@]}" -f "$ROOT/schema.sql" >/dev/null 2>&1
"${PSQL[@]}" -f "$ROOT/seed.sql" >/dev/null 2>&1
"${PSQL[@]}" -f "$ROOT/migrations/pg/002_platform.sql" >/dev/null 2>&1
"${PSQL[@]}" -f "$ROOT/migrations/pg/proposed/004_rls_hardening.sql" >/dev/null 2>&1
"${PSQL[@]}" -f "$ROOT/migrations/pg/proposed/005_rag_joint_index.sql" >/dev/null 2>&1
"$ROOT/scripts/provision-app-role.sh" --dsn "postgres://pat@127.0.0.1:$PORT/$DB" >/dev/null

"${PSQL[@]}" -tA -F '|' <<'SQL'
WITH t AS (
  SELECT n.nspname AS schema, c.relname AS tbl, c.relkind,
         pg_get_userbyid(c.relowner) AS owner,
         c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
         (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
         (SELECT string_agg(DISTINCT priv, ',') FROM (
            SELECT unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS priv
          ) x WHERE has_table_privilege('pat_app', c.oid, priv)) AS app_privs,
         (SELECT count(*) FROM information_schema.columns col
           WHERE col.table_schema = n.nspname AND col.table_name = c.relname
             AND col.column_name = 'tenant_id') AS has_tenant,
         (SELECT count(*) FROM information_schema.columns col
           WHERE col.table_schema = n.nspname AND col.table_name = c.relname
             AND col.column_name = 'organisation_id') AS has_org
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind = 'r' AND n.nspname IN ('ledger','core','platform','rag')
)
SELECT schema, tbl, owner, rls::text, forced::text, policies::text, coalesce(app_privs,'-'),
       has_tenant::text, has_org::text
FROM t ORDER BY schema, tbl;
SQL
