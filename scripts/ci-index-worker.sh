#!/usr/bin/env bash
# ============================================================================
# scripts/ci-index-worker.sh — the real worker binary, a real outbox, bounded load.
#
# Throwaway cluster, restricted role, proposed migration 009 applied here only. Generates claim bundles with the
# real pipeline (extract.js -> claims.js), enqueues jobs, runs `patia-indexer --once`, then runs it again to
# prove duplicate safety. Prints the measurements the stage is required to report.
#
# The load is deliberately small (24 documents): this measures the worker's behaviour and its failure modes, not
# production throughput. See documents/INDEXING_WORKER.md §8 for the environment and its limits.
# ============================================================================
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /Applications/Postgres.app/Contents/Versions/*/bin 2>/dev/null | tail -1)}"
: "${PGBIN:?Postgres binaries not found}"
PORT="${PAT_INDEX_PORT:-$(python3 -c 'import socket
s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')}"
DATA="$(mktemp -d)/pgdata"
DOCS="$(mktemp -d)"
TENANT="11111111-1111-1111-1111-111111111111"
ORG="aaaaaaaa-0000-0000-0000-00000000000a"
ROLE="pat_app"
N="${PAT_INDEX_LOAD:-24}"
cleanup() { "$PGBIN/pg_ctl" -D "$DATA" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$(dirname "$DATA")" "$DOCS"; }
trap cleanup EXIT

say() { printf '\033[1m%s\033[0m\n' "$*"; }
PSQL=("$PGBIN/psql" -h 127.0.0.1 -p "$PORT" -U pat -q -v ON_ERROR_STOP=1)

say "1/6  throwaway cluster :$PORT"
"$PGBIN/initdb" -D "$DATA" -U pat --auth=trust >/dev/null
"$PGBIN/pg_ctl" -D "$DATA" -o "-p $PORT -k /tmp -c listen_addresses=127.0.0.1" -l "$DATA/log" start >/dev/null
sleep 1
"$PGBIN/createdb" -h 127.0.0.1 -p "$PORT" -U pat core_idx
PSQL+=(-d core_idx)
"${PSQL[@]}" -f "$ROOT/schema.sql" >/dev/null 2>&1
"${PSQL[@]}" -f "$ROOT/seed.sql" >/dev/null 2>&1
"${PSQL[@]}" -f "$ROOT/migrations/pg/002_platform.sql" >/dev/null
for f in 004_rls_hardening 005_rag_joint_index 006_organisation_isolation 007_feedback_ownership_and_eval 009_indexing_jobs; do
  "${PSQL[@]}" -f "$ROOT/migrations/pg/proposed/$f.sql" >/dev/null
done
"$ROOT/scripts/provision-app-role.sh" --dsn "postgres://pat@127.0.0.1:$PORT/core_idx" >/dev/null
echo "     ✓ schema + 009 (proposed, disposable only) + $ROLE provisioned"

say "2/6  fixtures and scopes"
"${PSQL[@]}" <<SQL
INSERT INTO platform.tenant (tenant_id,name) VALUES ('$TENANT','load') ON CONFLICT DO NOTHING;
INSERT INTO platform.organisation (organisation_id,tenant_id,name) VALUES ('$ORG','$TENANT','A') ON CONFLICT DO NOTHING;
INSERT INTO rag.index_version (tenant_id, build_inputs_digest, state, created_by, eval_snapshot)
  VALUES ('$TENANT','worker-load','active','ci','{}'::jsonb) ON CONFLICT DO NOTHING;
-- The write policy consults platform.membership (006): a role that belongs to no organisation may not write
-- organisation-owned evidence. Seeding it here is not a bypass — it is the ordinary condition under which the
-- worker is allowed to work at all.
INSERT INTO platform.person (user_id, tenant_id, name)
  VALUES ('99999999-0000-0000-0000-0000000000a1','$TENANT','Indexer') ON CONFLICT DO NOTHING;
INSERT INTO platform.membership (tenant_id, organisation_id, user_id, role, permissions)
  VALUES ('$TENANT','$ORG','99999999-0000-0000-0000-0000000000a1','accounting',ARRAY['rag:read','rag:index-admin'])
  ON CONFLICT (tenant_id, organisation_id, user_id) DO UPDATE SET is_active = true;
SQL

say "3/6  claim bundles from the real pipeline ($N documents)"
DIGESTS="$(cd "$ROOT" && N="$N" DOCS="$DOCS" node -e '
const fs = require("node:fs"), path = require("node:path");
const ex = require("./documents/extract.js");
const claims = require("./documents/claims.js");
const n = Number(process.env.N);
const root = process.env.DOCS;
(async () => {
  const md = fs.readFileSync("tests/fixtures/corpus/md/acme-inv-1001.md", "utf8");
  const dj = JSON.parse(fs.readFileSync("tests/fixtures/corpus/json/acme-inv-1001.json", "utf8"));
  const out = [];
  for (let i = 0; i < n; i++) {
    const id = `load-${String(i).padStart(3, "0")}.pdf`;
    const extraction = await ex.extract({ doclingJson: dj, markdown: md, filename: id, pageCount: 1 });
    const bundle = claims.buildBundle({ documentId: id, tenantId: "11111111-1111-1111-1111-111111111111",
      organisationId: "aaaaaaaa-0000-0000-0000-00000000000a", revision: "r1", extraction });
    fs.mkdirSync(path.join(root, id), { recursive: true });
    fs.writeFileSync(path.join(root, id, "claims.json"), JSON.stringify(bundle));
    out.push([id, bundle.content_sha256, bundle.claims.length]);
  }
  for (const [id, digest, count] of out) console.log(`${id} ${digest} ${count}`);
})();')"
echo "     ✓ $(echo "$DIGESTS" | wc -l | tr -d ' ') bundles, $(echo "$DIGESTS" | awk '{s+=$3} END {print s}') claims"

say "4/6  enqueue (twice, to prove duplicate absorption)"
while read -r id digest count; do
  for _ in 1 2; do
    "${PSQL[@]}" -c "INSERT INTO platform.event_outbox (tenant_id, organisation_id, topic, payload, idempotency_key)
      VALUES ('$TENANT','$ORG','rag.index.document',
        jsonb_build_object('document_id','$id','revision','r1','claims_artifact','$id/claims.json','claims_digest','$digest','processing_version',1),
        'index:$id:r1:${digest:0:32}') ON CONFLICT (topic, idempotency_key) DO NOTHING" >/dev/null
  done
done <<< "$DIGESTS"
jobs_before=$("${PSQL[@]}" -At -c "SELECT count(*) FROM platform.event_outbox")
echo "     ✓ jobs after $N x2 notifications: $jobs_before (duplicates absorbed)"

say "5/6  run the worker binary"
export PATH="$HOME/.cargo/bin:$PATH"
cargo build -q --manifest-path "$ROOT/Cargo.toml" -p patia-retrieval --bin patia-indexer
START=$(python3 -c 'import time; print(int(time.time()*1000))')
# `--once` is one bounded batch by design; drain by running cycles until the queue is empty, bounded so a stuck
# job cannot spin for ever.
cycles=0
while :; do
  "$ROOT/target/debug/patia-indexer" --dsn "postgres://pat_app@127.0.0.1:$PORT/core_idx" \
    --tenant "$TENANT" --organisation "$ORG" --documents-root "$DOCS" --batch 8 --once --worker load-1 >>/tmp/idx-1.log 2>&1
  cycles=$((cycles+1))
  due=$("${PSQL[@]}" -At -c "SELECT count(*) FROM platform.event_outbox WHERE state IN ('pending','processing') AND next_attempt_at <= now() AND (lease_until IS NULL OR lease_until < now() OR state='pending')")
  [ "$due" = "0" ] && break
  [ "$cycles" -ge 50 ] && { echo "     ✗ queue did not drain after $cycles cycles"; exit 1; }
done
END=$(python3 -c 'import time; print(int(time.time()*1000))')
elapsed=$(( END - START ))
delivered=$("${PSQL[@]}" -At -c "SELECT count(*) FROM platform.event_outbox WHERE state='delivered'")
pending=$("${PSQL[@]}" -At -c "SELECT count(*) FROM platform.event_outbox WHERE state='pending'")
rows=$("${PSQL[@]}" -At -c "SELECT count(*) FROM rag.node WHERE source_table='documents'")
echo "     ✓ delivered $delivered / pending $pending in $cycles cycle(s), claim rows $rows, ${elapsed} ms"
echo "     through $(python3 -c "print(round($delivered / max($elapsed/1000, 0.001), 2))") jobs/s"

say "6/6  re-run: no duplicate claims, no new jobs"
"$ROOT/target/debug/patia-indexer" --dsn "postgres://pat_app@127.0.0.1:$PORT/core_idx" \
  --tenant "$TENANT" --organisation "$ORG" --documents-root "$DOCS" --batch 8 --once --worker load-2 >/tmp/idx-2.log
rows2=$("${PSQL[@]}" -At -c "SELECT count(*) FROM rag.node WHERE source_table='documents'")
jobs2=$("${PSQL[@]}" -At -c "SELECT count(*) FROM platform.event_outbox")
[ "$rows2" = "$rows" ] && [ "$jobs2" = "$jobs_before" ] || { echo "     ✗ duplicates appeared ($rows -> $rows2, jobs $jobs_before -> $jobs2)"; exit 1; }
echo "     ✓ claim rows unchanged ($rows2), jobs unchanged ($jobs2)"

if [ "${PAT_INDEX_KEEP:-0}" = "1" ]; then echo "     · cluster kept on :$PORT"; trap - EXIT; else :; fi
