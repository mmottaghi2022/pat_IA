#!/usr/bin/env bash
# ============================================================================
# provision-app-role.sh — create the restricted application role and its grants.
#
# The audit's finding: the application connects as the role created by `initdb -U pat`, which is a
# SUPERUSER, and RLS never applies to a superuser. So the platform's policies are decoration until
# services connect as a NOSUPERUSER role.
#
#   ./scripts/provision-app-role.sh --dsn postgres://pat@127.0.0.1:5432/core            # disposable
#   ./scripts/provision-app-role.sh --dsn ... --i-know-this-is-not-a-throwaway           # anything else
#
# What it does NOT do: change the administrative role, alter any table, or apply any migration. It
# creates a role and grants the privileges the existing code paths need (measured, see
# documents/M12_RLS_IMPACT_MAP.md §4), and nothing else.
# ============================================================================
set -euo pipefail

DSN=""
ALLOW_NON_THROWAWAY=0
ROLE="${PAT_APP_ROLE:-pat_app}"

while [ $# -gt 0 ]; do
  case "$1" in
    --dsn) DSN="$2"; shift 2 ;;
    --role) ROLE="$2"; shift 2 ;;
    --i-know-this-is-not-a-throwaway) ALLOW_NON_THROWAWAY=1; shift ;;
    -h|--help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

[ -n "$DSN" ] || { echo "--dsn is required (e.g. postgres://pat@127.0.0.1:55432/core)" >&2; exit 2; }

# Guard rail: this script is for disposable environments. A production-looking host needs an explicit
# flag, because "make RLS effective" is a change-control event, not a setup step.
if [ "$ALLOW_NON_THROWAWAY" != "1" ]; then
  case "$DSN" in
    *127.0.0.1*|*localhost*|*"::1"*|*/tmp*) : ;;
    *) echo "refusing to provision a role on $DSN — pass --i-know-this-is-not-a-throwaway if you mean it" >&2; exit 3 ;;
  esac
fi

PGBIN="${PGBIN:-$(ls -d /Applications/Postgres.app/Contents/Versions/*/bin 2>/dev/null | tail -1)}"
if command -v psql >/dev/null 2>&1; then
  PSQL_BIN="psql"
elif [ -n "${PGBIN:-}" ] && [ -x "$PGBIN/psql" ]; then
  PSQL_BIN="$PGBIN/psql"
else
  echo "psql not found (set PGBIN or add it to PATH)" >&2; exit 2
fi

say() { printf '\033[1m%s\033[0m\n' "$*"; }
psql_app() { "$PSQL_BIN" "$DSN" -v ON_ERROR_STOP=1 -q "$@"; }

say "1/4  role $ROLE (NOSUPERUSER, NOBYPASSRLS, NOCREATEDB, NOCREATEROLE)"
psql_app -c "DO \$\$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '$ROLE') THEN
        CREATE ROLE $ROLE LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
    ELSE
        ALTER ROLE $ROLE NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
    END IF;
END \$\$;"

say "2/4  schema usage + table privileges for the code paths that exist"
psql_app <<SQL
GRANT USAGE ON SCHEMA ledger, core, platform TO $ROLE;
-- the posting core, stock movements, followups, documents, settings, audit
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ledger TO $ROLE;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA core   TO $ROLE;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA platform       TO $ROLE;
-- an audit row is appended, never edited (the trigger refuses it anyway)
REVOKE UPDATE, DELETE ON platform.audit_event FROM $ROLE;
GRANT SELECT, INSERT ON platform.audit_event TO $ROLE;
-- trigger functions and the chain run as the invoker: without EXECUTE a posting fails at the first line
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ledger, core, platform TO $ROLE;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ledger, core, platform TO $ROLE;
-- nothing may create schema objects: a derived store that can create tables becomes a source of truth
REVOKE CREATE ON SCHEMA ledger, core, platform, public FROM $ROLE;
SQL

say "3/4  the RAG schema, when it exists (proposed, not activated)"
if "$PSQL_BIN" "$DSN" -tAc "SELECT 1 FROM pg_namespace WHERE nspname='rag'" | grep -q 1; then
  psql_app <<SQL
GRANT USAGE ON SCHEMA rag TO $ROLE;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA rag TO $ROLE;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA rag TO $ROLE;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA rag TO $ROLE;
REVOKE CREATE ON SCHEMA rag FROM $ROLE;
SQL
  echo "     ✓ rag schema found and granted"
else
  echo "     – no rag schema in this database (expected: the proposal is not activated)"
fi

say "4/4  verify the role cannot bypass row security"
READBACK="$("$PSQL_BIN" "$DSN" -tAc "SELECT rolsuper::text || ',' || rolbypassrls::text FROM pg_roles WHERE rolname='$ROLE'")"
case "$READBACK" in
  false,false) echo "     ✓ $ROLE: NOSUPERUSER, NOBYPASSRLS" ;;
  *) echo "     ✗ $ROLE reports super/bypassrls = $READBACK — isolation would be decoration" >&2; exit 4 ;;
esac

echo
echo "Done. Services must connect with this role: DATABASE_URL / PAT_PG_DSN for $ROLE."
echo "Nothing was altered beyond the role and its grants; no migration was applied."
