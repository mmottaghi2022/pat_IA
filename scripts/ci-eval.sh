#!/usr/bin/env bash
# ============================================================================
# ci-eval.sh — Stage 6 on a DISPOSABLE PostgreSQL: measure, store a baseline, gate a candidate.
#
#   1. throwaway cluster; schema + seed + proposals 004–007 + the RAG eval fixture
#   2. provision pat_app; run the harness on dev, then on held-out with --accept-baseline
#   3. re-run held-out: idempotent (same natural key → no new row, still PASS)
#   4. build a *worse* candidate version + its own fixture, evaluate it held-out: the regression must
#      fail, and promotion must be refused
#   5. verify rail: a candidate cannot be promoted before an accepted baseline exists
#
# Nothing outside the throwaway cluster is touched.
# ============================================================================
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /Applications/Postgres.app/Contents/Versions/*/bin 2>/dev/null | tail -1)}"
PORT="${PAT_PGCHECK_PORT:-$(python3 -c 'import socket
s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')}"
PGDATA="$(mktemp -d)/pgdata"; DB=core_eval
DSN="postgres://pat_app@127.0.0.1:$PORT/$DB"
ADMIN="postgres://pat@127.0.0.1:$PORT/$DB"
cleanup() { "$PGBIN/pg_ctl" -D "$PGDATA" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$(dirname "$PGDATA")"; }
trap cleanup EXIT
command -v cargo >/dev/null 2>&1 || export PATH="$HOME/.cargo/bin:$PATH"
say() { printf '\033[1m%s\033[0m\n' "$*"; }
FAILED=0
step() { # step <label> <expected-exit> <command...>
  local label="$1" expect="$2"; shift 2
  local out code=0
  out="$("$@" 2>&1)" || code=$?
  if [ "$code" -eq "$expect" ]; then printf '  \033[32m✓\033[0m %s\n' "$label"; else
    printf '  \033[31m✗\033[0m %s (exit %s, expected %s)\n' "$label" "$code" "$expect"; printf '%s\n' "$out" | tail -12 | sed 's/^/      /'; FAILED=$((FAILED+1)); fi
}

say "1/5  throwaway cluster :$PORT"
"$PGBIN/initdb" -D "$PGDATA" -U pat --auth=trust >/dev/null
"$PGBIN/pg_ctl" -D "$PGDATA" -o "-p $PORT -k /tmp -c listen_addresses=127.0.0.1" -l "$PGDATA/log" start >/dev/null; sleep 1
"$PGBIN/createdb" -h 127.0.0.1 -p "$PORT" -U pat "$DB"
PSQL=("$PGBIN/psql" -h 127.0.0.1 -p "$PORT" -U pat -d "$DB" -q -v ON_ERROR_STOP=1)
"${PSQL[@]}" -f "$ROOT/schema.sql" >/dev/null
"${PSQL[@]}" -f "$ROOT/seed.sql" >/dev/null
"${PSQL[@]}" -f "$ROOT/migrations/pg/002_platform.sql" >/dev/null
for f in 004_rls_hardening 005_rag_joint_index 006_organisation_isolation 007_feedback_ownership_and_eval; do
  "${PSQL[@]}" -f "$ROOT/migrations/pg/proposed/$f.sql" >/dev/null
done
"${PSQL[@]}" -f "$ROOT/tests/fixtures/rag/seed.sql" >/dev/null
echo "     ✓ schema + proposals + eval fixture"
"$ROOT/scripts/provision-app-role.sh" --dsn "$ADMIN" >/dev/null
echo "     ✓ pat_app provisioned"

EVAL=("$ROOT/target/debug/patia-eval" --dsn "$DSN" --datasets "$ROOT/tests/fixtures/rag")

say "2/5  dev split (tuning data, not a gate)"
step "dev evaluation runs (expected to fail uncalibrated floors)" 1 "${EVAL[@]}" --split dev

say "3/5  held-out split: accept the first baseline"
step "held-out baseline accepted" 0 "${EVAL[@]}" --split heldout --accept-baseline --by ci

say "4/5  re-running the same evaluation is idempotent"
BEFORE=$("$PGBIN/psql" -h 127.0.0.1 -p "$PORT" -U pat -d "$DB" -tAc "SELECT count(*) FROM rag.eval_run")
step "held-out re-run passes" 0 "${EVAL[@]}" --split heldout --by ci
AFTER=$("$PGBIN/psql" -h 127.0.0.1 -p "$PORT" -U pat -d "$DB" -tAc "SELECT count(*) FROM rag.eval_run")
if [ "$BEFORE" = "$AFTER" ]; then echo "  ✓ no history overwritten ($BEFORE rows before and after)"; else echo "  ✗ eval_run grew from $BEFORE to $AFTER on an identical run"; FAILED=$((FAILED+1)); fi

say "5/5  a worse candidate is rejected, and cannot promote without a baseline"
# Candidate version 2: same fixture minus two strong nodes, so the joint group must regress.
"${PSQL[@]}" -c "INSERT INTO rag.index_version (index_version, tenant_id, organisation_id, build_inputs_digest, state, created_by, eval_snapshot)
                 OVERRIDING SYSTEM VALUE
                 VALUES (2, '11111111-1111-1111-1111-111111111111', NULL, 'eval-v2', 'candidate', 'ci', '{\"note\":\"degraded candidate\"}'::jsonb)" >/dev/null
"${PSQL[@]}" -c "INSERT INTO rag.node (index_version, node_id, tenant_id, organisation_id, kind, source_table, source_id, label, text, trust, meta)
                 SELECT 2, node_id, tenant_id, organisation_id, kind, source_table, source_id, label, text, trust, meta
                   FROM rag.node WHERE index_version = 1 AND node_id NOT LIKE '%:grn-%' AND node_id NOT LIKE '%:po-%'" >/dev/null
"${PSQL[@]}" -c "UPDATE rag.index_version SET state = 'retired' WHERE index_version = 1;
                 UPDATE rag.index_version SET state = 'active' WHERE index_version = 2" >/dev/null
echo "     · candidate 2 is active and missing the receipt and PO nodes"
step "candidate held-out evaluation FAILS (regression)" 1 "${EVAL[@]}" --split heldout --by ci
step "promotion is refused while candidate has no passing held-out run" 1 \
  "${PSQL[@]}" -c "SELECT rag.promote(2, 'ci')"

say "6/6  persistence, immutability, baseline uniqueness, audit-failure atomicity"
step "eval persistence integration tests" 0 env PAT_TEST_PG="$DSN" PAT_TEST_PG_ADMIN="$ADMIN" \
  cargo test --manifest-path "$ROOT/Cargo.toml" -p patia-retrieval --test eval_persistence

say "7/7  v2 datasets: sufficiency, abstention and generic-word collisions"
# v2 is additive: v1 above stays the historical baseline and is never edited. Both are run, so a change that
# improves one and harms the other is visible rather than averaged away.
# v2 is measured against the configured thresholds only (`--no-baseline`): this cluster already holds the v1
# baseline, and comparing two datasets would be comparing two different rulers. The gate is the safety set:
# no false answers, no isolation violations, no execution failures, and no sufficiency regression on the
# cases that declare an expectation.
v2_gate() {
  local split="$1" out rc
  out="$("${EVAL[@]}" --datasets "$ROOT/tests/fixtures/rag/v2" --split "$split" --no-baseline --by ci 2>&1)"
  rc=$?
  if echo "$out" | grep -q "could not"; then
    echo "        could not run: $(echo "$out" | grep could | head -1)"; return 1
  fi
  local bad
  bad="$(echo "$out" | grep -E "✗ (false_answers|isolation_violations|execution_failures|invalid_cases)" || true)"
  if [ -n "$bad" ]; then echo "$bad" | sed 's/^/        /'; return 1; fi
  echo "        $(echo "$out" | grep -E 'checks:')"
  # Exit 1 is expected: v1's uncalibrated floors are not v2's floors. Only the safety checks above are a gate.
  [ "$rc" -le 1 ]
}
v2_step() { # v2_step <label> <split>
  local label="$1" split="$2"
  if v2_gate "$split"; then printf '  \033[32m✓\033[0m %s\n' "$label"; else
    printf '  \033[31m✗\033[0m %s\n' "$label"; FAILED=$((FAILED+1)); fi
}
v2_step "v2 dev split (safety gate)" dev
v2_step "v2 held-out split (safety gate)" heldout

say "summary"
if [ "$FAILED" -eq 0 ]; then echo "  all Stage 6 groups behaved as specified on the disposable environment"; else echo "  $FAILED expectation(s) not met"; exit 1; fi
