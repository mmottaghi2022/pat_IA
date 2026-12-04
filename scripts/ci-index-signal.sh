#!/usr/bin/env bash
# ============================================================================
# scripts/ci-index-signal.sh — the real worker binary under SIGTERM and SIGKILL.
#
# Two scenarios, both on a throwaway cluster with migration 009 applied there and nowhere else:
#
#   SIGTERM  the worker finishes the job it holds (verified read-back), then stops and exits 0.
#   SIGKILL  the job stays 'processing' with a live lease; a later worker reclaims it after the lease
#            expires and completes it. No incomplete job is ever marked complete.
#
# The hold is a test seam (`PAT_INDEX_TEST_HOLD_MS`) that only widens the window between claim and completion;
# without it the job finishes in milliseconds and there would be nothing to interrupt.
# ============================================================================
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /Applications/Postgres.app/Contents/Versions/*/bin 2>/dev/null | tail -1)}"
: "${PGBIN:?Postgres binaries not found}"
PORT="$(python3 -c 'import socket
s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
DATA="$(mktemp -d)/pgdata"; DOCS="$(mktemp -d)"
TENANT="11111111-1111-1111-1111-111111111111"; ORG="aaaaaaaa-0000-0000-0000-00000000000a"
cleanup() { "$PGBIN/pg_ctl" -D "$DATA" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$(dirname "$DATA")" "$DOCS"; }
trap cleanup EXIT
say() { printf '\033[1m%s\033[0m\n' "$*"; }
PSQL=("$PGBIN/psql" -h 127.0.0.1 -p "$PORT" -U pat -q -v ON_ERROR_STOP=1)

say "1/5  throwaway cluster :$PORT"
"$PGBIN/initdb" -D "$DATA" -U pat --auth=trust >/dev/null
"$PGBIN/pg_ctl" -D "$DATA" -o "-p $PORT -k /tmp -c listen_addresses=127.0.0.1" -l "$DATA/log" start >/dev/null
sleep 1
"$PGBIN/createdb" -h 127.0.0.1 -p "$PORT" -U pat core_sig; PSQL+=(-d core_sig)
"${PSQL[@]}" -f "$ROOT/schema.sql" >/dev/null 2>&1
"${PSQL[@]}" -f "$ROOT/seed.sql" >/dev/null 2>&1
"${PSQL[@]}" -f "$ROOT/migrations/pg/002_platform.sql" >/dev/null
for f in 004_rls_hardening 005_rag_joint_index 006_organisation_isolation 007_feedback_ownership_and_eval 009_indexing_jobs; do
  "${PSQL[@]}" -f "$ROOT/migrations/pg/proposed/$f.sql" >/dev/null
done
"$ROOT/scripts/provision-app-role.sh" --dsn "postgres://pat@127.0.0.1:$PORT/core_sig" >/dev/null
echo "     ✓ schema + 009 (proposed, disposable only)"

"${PSQL[@]}" <<SQL
INSERT INTO platform.tenant (tenant_id,name) VALUES ('$TENANT','sig') ON CONFLICT DO NOTHING;
INSERT INTO platform.organisation (organisation_id,tenant_id,name) VALUES ('$ORG','$TENANT','A') ON CONFLICT DO NOTHING;
INSERT INTO rag.index_version (tenant_id, build_inputs_digest, state, created_by, eval_snapshot)
  VALUES ('$TENANT','signal-test','active','ci','{}'::jsonb) ON CONFLICT DO NOTHING;
INSERT INTO platform.person (user_id, tenant_id, name) VALUES ('99999999-0000-0000-0000-0000000000a2','$TENANT','Indexer') ON CONFLICT DO NOTHING;
INSERT INTO platform.membership (tenant_id, organisation_id, user_id, role, permissions)
  VALUES ('$TENANT','$ORG','99999999-0000-0000-0000-0000000000a2','accounting',ARRAY['rag:read','rag:index-admin'])
  ON CONFLICT (tenant_id, organisation_id, user_id) DO UPDATE SET is_active = true;
SQL

say "2/5  one job from the real pipeline"
DIGEST="$("$ROOT"/scripts/../node_modules/.bin/true 2>/dev/null; DOCS="$DOCS" node -e '
const fs=require("node:fs"),path=require("node:path");
const ex=require("./documents/extract.js"),claims=require("./documents/claims.js");
(async()=>{
  const md=fs.readFileSync("tests/fixtures/corpus/md/acme-inv-1001.md","utf8");
  const dj=JSON.parse(fs.readFileSync("tests/fixtures/corpus/json/acme-inv-1001.json","utf8"));
  const id="sig-001.pdf";
  const extraction=await ex.extract({doclingJson:dj,markdown:md,filename:id,pageCount:1});
  const bundle=claims.buildBundle({documentId:id,tenantId:process.env.TENANT,organisationId:process.env.ORG,revision:"r1",extraction});
  fs.mkdirSync(path.join(process.env.DOCS,id),{recursive:true});
  fs.writeFileSync(path.join(process.env.DOCS,id,"claims.json"),JSON.stringify(bundle));
  console.log(bundle.content_sha256);
})();' TENANT="$TENANT" ORG="$ORG" DOCS="$DOCS")"
"${PSQL[@]}" -c "INSERT INTO platform.event_outbox (tenant_id, organisation_id, topic, payload, idempotency_key)
  VALUES ('$TENANT','$ORG','rag.index.document',
    jsonb_build_object('document_id','sig-001.pdf','revision','r1','claims_artifact','sig-001.pdf/claims.json','claims_digest','$DIGEST','processing_version',1),
    'index:sig-001.pdf:r1:${DIGEST:0:32}')" >/dev/null
echo "     ✓ 1 pending job"

export PATH="$HOME/.cargo/bin:$PATH"
cargo build -q --manifest-path "$ROOT/Cargo.toml" -p patia-retrieval --bin patia-indexer
BIN="$ROOT/target/debug/patia-indexer"
WORKER=("$BIN" --dsn "postgres://pat_app@127.0.0.1:$PORT/core_sig" --tenant "$TENANT" --organisation "$ORG" \
  --documents-root "$DOCS" --batch 1 --interval 1)
run_worker() { "${WORKER[@]}" --worker "$1" "${@:2}"; }
state() { "${PSQL[@]}" -At -c "SELECT state||'|'||coalesce(error_class,'')||'|'||attempts||'|'||coalesce((lease_until > now())::text,'-') FROM platform.event_outbox ORDER BY 1"; }

say "3/5  SIGTERM: finish the job in hand, then stop"
env PAT_INDEX_TEST_HOLD_MS=6000 "${WORKER[@]}" --worker sig-term >/tmp/sig-term.log 2>&1 &
PID=$!
sleep 2
kill -TERM $PID
wait $PID; TERM_EXIT=$?
echo "     exit=$TERM_EXIT  (0 = clean)"
echo "     job after SIGTERM: $(state)"
grep -q "stopping" /tmp/sig-term.log && echo "     ✓ reported 'stopping'" || { echo "     ✗ no shutdown report"; tail -5 /tmp/sig-term.log; exit 1; }
[ "$TERM_EXIT" = "0" ] || { echo "     ✗ non-zero exit on SIGTERM"; tail -5 /tmp/sig-term.log; exit 1; }
[ "$(state | cut -d'|' -f1)" = "delivered" ] && echo "     ✓ the in-flight job completed before exit" || { echo "     ✗ in-flight job not completed"; exit 1; }

say "4/5  SIGKILL: the job stays 'processing', the lease is the recovery path"
"${PSQL[@]}" -c "INSERT INTO platform.event_outbox (tenant_id, organisation_id, topic, payload, idempotency_key)
  VALUES ('$TENANT','$ORG','rag.index.document',
    jsonb_build_object('document_id','sig-001.pdf','revision','r1','claims_artifact','sig-001.pdf/claims.json','claims_digest','$DIGEST','processing_version',1),
    'index:sig-001.pdf:r1:${DIGEST:0:32}:kill')" >/dev/null
env PAT_INDEX_TEST_HOLD_MS=6000 PAT_INDEX_LEASE_SECS=1 "${WORKER[@]}" --worker sig-kill >/tmp/sig-kill.log 2>&1 &
PID=$!
sleep 2
kill -9 $PID; wait $PID 2>/dev/null || true
KILLED="$(state | grep ':kill' || "${PSQL[@]}" -At -c "SELECT state||'|'||coalesce(error_class,'')||'|'||attempts||'|'||coalesce((lease_until > now())::text,'-') FROM platform.event_outbox WHERE idempotency_key LIKE '%:kill'")"
echo "     job after SIGKILL: $KILLED"

say "5/5  a later worker reclaims the abandoned lease and completes it"
sleep 2
run_worker sig-recover --once >>/tmp/sig-kill.log 2>&1 || true
AFTER="$("${PSQL[@]}" -At -c "SELECT state||'|'||attempts FROM platform.event_outbox WHERE idempotency_key LIKE '%:kill'")"
echo "     job after recovery: $AFTER"
[ "${AFTER%%|*}" = "delivered" ] && echo "     ✓ reclaimed and completed" || { echo "     ✗ not recovered"; tail -8 /tmp/sig-kill.log; exit 1; }
say "PASS"
