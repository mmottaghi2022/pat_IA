#!/usr/bin/env bash
# ============================================================================
# ci-retrieval.sh — M12 Stage 5 on a DISPOSABLE PostgreSQL.
#
# Applies: schema + seed + platform (002) + RLS hardening (004) + RAG schema (005) + organisation
# isolation (006) + feedback ownership / FTS / eval (007). Provisions `pat_app`, then runs:
#   · feedback ownership + isolation (10 tests)
#   · the retrieval engine, graph, packets, citations, promotion (17 tests) as pat_app
#   · the existing isolation + context suites, to prove nothing regressed
# Nothing outside the throwaway cluster is touched.
# ============================================================================
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /Applications/Postgres.app/Contents/Versions/*/bin 2>/dev/null | tail -1)}"
PORT="${PAT_PGCHECK_PORT:-$(python3 -c 'import socket
s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')}"
PGDATA="$(mktemp -d)/pgdata"
cleanup() { "$PGBIN/pg_ctl" -D "$PGDATA" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$(dirname "$PGDATA")"; }
trap cleanup EXIT
command -v cargo >/dev/null 2>&1 || export PATH="$HOME/.cargo/bin:$PATH"
say() { printf '\033[1m%s\033[0m\n' "$*"; }
FAILED=0
run() { local label="$1"; shift; if "$@" > /tmp/ci-retrieval-step.log 2>&1; then echo "  ✓ $label"; grep -E "^# (tests|pass|fail)|test result: ok" /tmp/ci-retrieval-step.log | sed 's/^/      /' || true; else echo "  ✗ $label"; grep -E "^not ok|panicked|error\[|^error" /tmp/ci-retrieval-step.log | head -12 | sed 's/^/      /'; FAILED=$((FAILED+1)); fi; }

"$PGBIN/initdb" -D "$PGDATA" -U pat --auth=trust >/dev/null
"$PGBIN/pg_ctl" -D "$PGDATA" -o "-p $PORT -k /tmp -c listen_addresses=127.0.0.1" -l "$PGDATA/log" start >/dev/null; sleep 1

DATABASES=(core core_org core_ctx core_retr)
for db in "${DATABASES[@]}"; do "$PGBIN/createdb" -h 127.0.0.1 -p "$PORT" -U pat "$db"; done

say "1/3  schema + proposals in four databases"
for db in "${DATABASES[@]}"; do
  PSQL=("$PGBIN/psql" -h 127.0.0.1 -p "$PORT" -U pat -d "$db" -q -v ON_ERROR_STOP=1)
  "${PSQL[@]}" -f "$ROOT/schema.sql" >/dev/null 2>&1
  "${PSQL[@]}" -f "$ROOT/seed.sql" >/dev/null 2>&1
  "${PSQL[@]}" -f "$ROOT/migrations/pg/002_platform.sql" >/dev/null 2>&1
  for f in 004_rls_hardening 005_rag_joint_index 006_organisation_isolation 007_feedback_ownership_and_eval 009_indexing_jobs; do
    "${PSQL[@]}" -f "$ROOT/migrations/pg/proposed/$f.sql" >/dev/null
  done
done
echo "     ✓ schema + 004 + 005 + 006 + 007 + 009"

say "2/3  restricted role"
for db in "${DATABASES[@]}"; do "$ROOT/scripts/provision-app-role.sh" --dsn "postgres://pat@127.0.0.1:$PORT/$db" >/dev/null; done
echo "     ✓ pat_app provisioned"

say "3/3  Stage 5 suites, as pat_app"
run "feedback ownership + isolation (10)" env PAT_TEST_PG="postgres://pat_app@127.0.0.1:$PORT/core" node --test "$ROOT/tests/feedback-org.test.js"
run "retrieval engine, graph, packets, citations, promotion (17)" \
  env PAT_TEST_PG="postgres://pat_app@127.0.0.1:$PORT/core_retr" \
  cargo test --manifest-path "$ROOT/Cargo.toml" -p patia-retrieval --test retrieval -- --test-threads=1
run "lexical AND->OR fallback (16)" \
  env PAT_TEST_PG="postgres://pat_app@127.0.0.1:$PORT/core_retr" \
  cargo test --manifest-path "$ROOT/Cargo.toml" -p patia-retrieval --test lexical_fallback -- --test-threads=1
run "evidence sufficiency + abstention (11)" \
  env PAT_TEST_PG="postgres://pat_app@127.0.0.1:$PORT/core_retr" \
  cargo test --manifest-path "$ROOT/Cargo.toml" -p patia-retrieval --test sufficiency -- --test-threads=1
run "claim indexing, end to end (8)" \
  env PAT_TEST_PG="postgres://pat_app@127.0.0.1:$PORT/core_retr" \
  cargo test --manifest-path "$ROOT/Cargo.toml" -p patia-retrieval --test claim_indexing -- --test-threads=1
run "indexing job lifecycle (9)" \
  env PAT_TEST_PG="postgres://pat_app@127.0.0.1:$PORT/core_retr" \
  cargo test --manifest-path "$ROOT/Cargo.toml" -p patia-retrieval --test indexing_jobs -- --test-threads=1
run "local embedder provider: guards, sockets, live bge-m3 opt-in (10)" \
  cargo test -q -p patia-retrieval --test embedder
run "embedding persistence in an index version (7)" \
  env PAT_TEST_PG="postgres://pat_app@127.0.0.1:$PORT/core" PAT_TEST_PG_ADMIN="postgres://pat@127.0.0.1:$PORT/core" \
  cargo test -q -p patia-retrieval --test embedding_index -- --test-threads=1
run "artifact->job reconciliation (8)" \
  env PAT_TEST_PG="postgres://pat_app@127.0.0.1:$PORT/core" PAT_TEST_PG_ADMIN="postgres://pat@127.0.0.1:$PORT/core" \
  node --test "$ROOT/tests/index-reconcile.test.js"
run "tenant isolation (15) — regression" env PAT_TEST_PG="postgres://pat_app@127.0.0.1:$PORT/core" node --test "$ROOT/tests/tenant-isolation.test.js"
run "organisation isolation (9) — regression" env PAT_TEST_PG="postgres://pat_app@127.0.0.1:$PORT/core_org" node --test "$ROOT/tests/org-isolation.test.js"

say "summary"
if [ "$FAILED" -eq 0 ]; then echo "  all Stage 5 groups passed on the disposable environment"; else echo "  $FAILED group(s) failed"; exit 1; fi
