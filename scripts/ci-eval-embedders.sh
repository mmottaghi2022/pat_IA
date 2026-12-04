#!/usr/bin/env bash
# ============================================================================
# scripts/ci-eval-embedders.sh — configurations A (lexical), B (semantic-only) and C (hybrid),
# measured on the existing datasets with the existing thresholds.
#
# Nothing is recalibrated and no accepted baseline is read or written (`--no-baseline`): the point is to
# compare three candidate sources under identical conditions, not to move a gate to fit a result.
# ============================================================================
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /Applications/Postgres.app/Contents/Versions/*/bin 2>/dev/null | tail -1)}"
: "${PGBIN:?Postgres binaries not found}"
PORT="$(python3 -c 'import socket
s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
DATA="$(mktemp -d)/pgdata"; OUT="${OUT:-/tmp/abm}"; mkdir -p "$OUT"
DSN="postgres://pat_app@127.0.0.1:$PORT/core_eval"
cleanup() { "$PGBIN/pg_ctl" -D "$DATA" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$(dirname "$DATA")"; }
trap cleanup EXIT
say() { printf '\033[1m%s\033[0m\n' "$*"; }

say "1/3  cluster :$PORT + schema + proposals 004-007 + corpus"
"$PGBIN/initdb" -D "$DATA" -U pat --auth=trust >/dev/null
"$PGBIN/pg_ctl" -D "$DATA" -o "-p $PORT -k /tmp -c listen_addresses=127.0.0.1" -l "$DATA/log" start >/dev/null
sleep 1
"$PGBIN/createdb" -h 127.0.0.1 -p "$PORT" -U pat core_eval
P=("$PGBIN/psql" -h 127.0.0.1 -p "$PORT" -U pat -d core_eval -q -v ON_ERROR_STOP=1)
"${P[@]}" -f "$ROOT/schema.sql" >/dev/null 2>&1
"${P[@]}" -f "$ROOT/seed.sql" >/dev/null 2>&1
"${P[@]}" -f "$ROOT/migrations/pg/002_platform.sql" >/dev/null
for f in 004_rls_hardening 005_rag_joint_index 006_organisation_isolation 007_feedback_ownership_and_eval; do
  "${P[@]}" -f "$ROOT/migrations/pg/proposed/$f.sql" >/dev/null 2>&1
done
"${P[@]}" -f "$ROOT/tests/fixtures/rag/seed.sql" >/dev/null
"$ROOT/scripts/provision-app-role.sh" --dsn "postgres://pat@127.0.0.1:$PORT/core_eval" >/dev/null
echo "     ✓ corpus seeded, pat_app provisioned"

PATH="$HOME/.cargo/bin:$PATH" cargo build -q --manifest-path "$ROOT/Cargo.toml" -p patia-retrieval --bin patia-eval
EVAL=("$ROOT/target/debug/patia-eval" --dsn "$DSN" --no-baseline --show-cases --by ci-embedders)

say "2/3  A / B / C over dev and held-out (v1 dataset)"
for split in dev heldout; do
  for cfg in "A:--embedder none" "B:--embedder ollama --semantic-only" "C:--embedder ollama"; do
    name="${cfg%%:*}"; flags="${cfg#*:}"
    start=$(python3 -c 'import time;print(int(time.time()*1000))')
    # shellcheck disable=SC2086
    "${EVAL[@]}" --datasets "$ROOT/tests/fixtures/rag" --split "$split" $flags > "$OUT/v1_${split}_${name}.log" 2>&1 || true
    took=$(( $(python3 -c 'import time;print(int(time.time()*1000))') - start ))
    echo "     v1/$split/$name  ${took} ms  -> $OUT/v1_${split}_${name}.log"
  done
done

say "3/3  A / B / C over the v2 multilingual dataset (Persian, Spanish, English)"
for split in dev heldout; do
  for cfg in "A:--embedder none" "B:--embedder ollama --semantic-only" "C:--embedder ollama"; do
    name="${cfg%%:*}"; flags="${cfg#*:}"
    # shellcheck disable=SC2086
    "${EVAL[@]}" --datasets "$ROOT/tests/fixtures/rag/v2" --split "$split" $flags > "$OUT/v2_${split}_${name}.log" 2>&1 || true
    echo "     v2/$split/$name -> $OUT/v2_${split}_${name}.log"
  done
done

say "done — logs in $OUT"
