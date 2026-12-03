#!/usr/bin/env bash
# ============================================================================
# pg-runtime-check.sh — the Rust platform runtime against a throwaway PostgreSQL.
#
# Applies schema.sql + seed.sql + migrations/pg/002_platform.sql to a fresh database and runs
# the integration tests of every crate that needs one: the platform runtime (config snapshots
# against the platform schema) and the HTTP service (a posting over a real socket). Nothing here touches a developer's database: the cluster is
# created in a temp directory on its own port.
#
#   ./scripts/pg-runtime-check.sh
# ============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /Applications/Postgres.app/Contents/Versions/*/bin 2>/dev/null | tail -1)}"
PORT="${PAT_PGCHECK_PORT:-$(python3 -c 'import socket
s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')}"
PGDATA="$(mktemp -d)/pgdata"
DB="core"

[ -n "${PGBIN:-}" ] && [ -x "$PGBIN/initdb" ] || { echo "PostgreSQL binaries not found; set PGBIN" >&2; exit 2; }
# The Rust toolchain lives in ~/.cargo/bin on this machine and is not on the default PATH.
command -v cargo >/dev/null 2>&1 || export PATH="$HOME/.cargo/bin:$PATH"
command -v cargo >/dev/null 2>&1 || { echo "cargo not found; install the Rust toolchain or add it to PATH" >&2; exit 2; }

cleanup() { "$PGBIN/pg_ctl" -D "$PGDATA" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$(dirname "$PGDATA")"; }
trap cleanup EXIT

echo "$(date +%H:%M:%S) 1/4  cluster on :$PORT"
"$PGBIN/initdb" -D "$PGDATA" -U pat --auth=trust >/dev/null
"$PGBIN/pg_ctl" -D "$PGDATA" -o "-p $PORT -k /tmp -c listen_addresses=127.0.0.1" -l "$PGDATA/log" start >/dev/null \
  || { echo "cluster failed to start; log follows:" >&2; tail -20 "$PGDATA/log" >&2; exit 2; }
sleep 1
"$PGBIN/createdb" -h 127.0.0.1 -p "$PORT" -U pat "$DB"

PSQL=("$PGBIN/psql" -h 127.0.0.1 -p "$PORT" -U pat -d "$DB" -q -v ON_ERROR_STOP=1)
echo "$(date +%H:%M:%S) 2/4  schema.sql + seed.sql"
"${PSQL[@]}" -f "$ROOT/schema.sql"
"${PSQL[@]}" -f "$ROOT/seed.sql"
echo "$(date +%H:%M:%S) 3/4  migrations/pg/002_platform.sql"
"${PSQL[@]}" -f "$ROOT/migrations/pg/002_platform.sql"

echo "$(date +%H:%M:%S) 4/4  cargo test: platform runtime + HTTP service"
( cd "$ROOT" && PAT_TEST_PG="postgres://pat@127.0.0.1:$PORT/$DB" cargo test -p patia-runtime -p patia-api -- --nocapture )
