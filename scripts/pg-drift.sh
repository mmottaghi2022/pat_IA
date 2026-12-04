#!/usr/bin/env bash
# ============================================================================
# pg-drift.sh — read-only: what does a live database have, compared with this repository?
#
# Answers the question "is that database mine / current / behind?" without changing anything:
# it lists schemas and tables that exist, compares them with the tables declared in `schema.sql`
# and the proposed platform/RAG migrations, and reports what is missing and what is extra.
#
#   ./scripts/pg-drift.sh postgres://mehdimottaghi@127.0.0.1:5432/core
#
# Read-only: SELECT against catalogs only. No DDL, no writes, no locks beyond catalog reads.
# ============================================================================
set -euo pipefail
DSN="${1:?usage: pg-drift.sh <postgres dsn>}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /Applications/Postgres.app/Contents/Versions/*/bin 2>/dev/null | tail -1)}"
PSQL=("$PGBIN/psql" "$DSN" -tA -X -q)

echo "=== $DSN ==="
"${PSQL[@]}" -c "SELECT 'server: ' || current_database() || ' as ' || current_user || ' · ' || version()" | head -1
echo
echo "-- schemas present --"
"${PSQL[@]}" -c "SELECT nspname FROM pg_namespace
                   WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema' ORDER BY 1"
echo
echo "-- tables present (schema.table | rows are not counted: this script never scans tables) --"
"${PSQL[@]}" -c "SELECT schemaname || '.' || tablename FROM pg_tables
                   WHERE schemaname NOT IN ('pg_catalog','information_schema') ORDER BY 1" > /tmp/__present.txt
cat /tmp/__present.txt
echo
echo "-- declared in this repository --"
grep -hoE "CREATE TABLE (IF NOT EXISTS )?[a-z_]+\.[a-z_]+" "$ROOT/schema.sql" \
  "$ROOT"/migrations/pg/*.sql "$ROOT"/migrations/pg/proposed/*.sql 2>/dev/null \
  | sed -E 's/CREATE TABLE (IF NOT EXISTS )?//' | sort -u > /tmp/__declared.txt
echo "   $(wc -l < /tmp/__declared.txt | tr -d ' ') tables declared across schema.sql + migrations"
echo
echo "-- declared here but MISSING in the database --"
comm -13 /tmp/__present.txt /tmp/__declared.txt | sed 's/^/   /' || true
echo
echo "-- present in the database but NOT declared here --"
comm -23 /tmp/__present.txt /tmp/__declared.txt | sed 's/^/   /' || true
echo
echo "-- roles that the proposal assumes --"
"${PSQL[@]}" -c "SELECT '   ' || rolname || ' (super=' || rolsuper || ', bypassrls=' || rolbypassrls || ')'
                   FROM pg_roles WHERE rolname IN ('pat','pat_app','pat_rag_app')" || echo "   none of pat, pat_app, pat_rag_app"
rm -f /tmp/__present.txt /tmp/__declared.txt
