#!/usr/bin/env bash
# ============================================================================
# ci-context.sh — the execution-context path, end to end, on a DISPOSABLE PostgreSQL.
#
# Applies schema + seed + platform + 004 (RLS hardening) + 005 (RAG) + 006 (organisation isolation),
# provisions pat_app, then runs the Rust context tests connecting as the RESTRICTED role.
# ============================================================================
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /Applications/Postgres.app/Contents/Versions/*/bin 2>/dev/null | tail -1)}"
PORT="${PAT_PGCHECK_PORT:-$(python3 -c 'import socket
s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')}"
PGDATA="$(mktemp -d)/pgdata"; DB=core
cleanup() { "$PGBIN/pg_ctl" -D "$PGDATA" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$(dirname "$PGDATA")"; }
trap cleanup EXIT
command -v cargo >/dev/null 2>&1 || export PATH="$HOME/.cargo/bin:$PATH"

"$PGBIN/initdb" -D "$PGDATA" -U pat --auth=trust >/dev/null
"$PGBIN/pg_ctl" -D "$PGDATA" -o "-p $PORT -k /tmp -c listen_addresses=127.0.0.1" -l "$PGDATA/log" start >/dev/null; sleep 1
"$PGBIN/createdb" -h 127.0.0.1 -p "$PORT" -U pat "$DB"
PSQL=("$PGBIN/psql" -h 127.0.0.1 -p "$PORT" -U pat -d "$DB" -q -v ON_ERROR_STOP=1)
for f in schema.sql seed.sql; do "${PSQL[@]}" -f "$ROOT/$f" >/dev/null 2>&1; done
for f in 002_platform.sql; do "${PSQL[@]}" -f "$ROOT/migrations/pg/$f" >/dev/null 2>&1; done
for f in 004_rls_hardening.sql 005_rag_joint_index.sql 006_organisation_isolation.sql; do
  "${PSQL[@]}" -f "$ROOT/migrations/pg/proposed/$f" >/dev/null 2>&1
done
"$ROOT/scripts/provision-app-role.sh" --dsn "postgres://pat@127.0.0.1:$PORT/$DB" >/dev/null
echo "  ✓ schema + proposals applied, pat_app provisioned"

# The JavaScript gateway mints an assertion; the Rust API must verify it byte for byte.
JS_TOKEN="$(PAT_CONTEXT_SECRET="context-test-secret-0123456789abcdef" node "$ROOT/kernel/context-token.js" \
  "99999999-0000-0000-0000-0000000000a1" "11111111-1111-1111-1111-111111111111" "aaaaaaaa-0000-0000-0000-00000000000a" 60)"
echo "  ✓ the JS gateway minted an assertion (${#JS_TOKEN} bytes)"

PAT_TEST_PG="postgres://pat_app@127.0.0.1:$PORT/$DB" PAT_TEST_JS_TOKEN="$JS_TOKEN" \
  cargo test --manifest-path "$ROOT/Cargo.toml" -p patia-api --test context 2>&1 | grep -vE "^\s+Compiling|^\s+Finished" | tail -20
