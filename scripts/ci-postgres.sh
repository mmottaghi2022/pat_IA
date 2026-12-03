#!/usr/bin/env bash
# ============================================================================
# ci-postgres.sh — prove the install on an EMPTY database.
#
# Debug_1 K5 and H15: `setup.sh` reported success on a database where the schema had
# failed, and no test ever started the server or touched PostgreSQL. This script is
# the missing gate: it creates a throwaway cluster, applies schema.sql + seed.sql, and
# fails on the first SQL error.
#
# It uses its own cluster in a temp directory on a free port, so it never touches a
# developer's database (the machine this was written on has an unrelated cluster on
# :5433 belonging to another project).
#
#   ./scripts/ci-postgres.sh              # install only
#   ./scripts/ci-postgres.sh --contract   # install, then run the posting contract
#
# Environment:
#   PGBIN              directory holding initdb/psql/pg_ctl (default: Postgres.app)
#   PAT_CI_PGPORT      port for the throwaway cluster (default 55432)
# ============================================================================

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /Applications/Postgres.app/Contents/Versions/*/bin 2>/dev/null | tail -1)}"
PORT="${PAT_CI_PGPORT:-55432}"
PGDATA="$(mktemp -d)/pgdata"
PGLOG="$(mktemp)"
CONTRACT=0
[ "${1:-}" = "--contract" ] && CONTRACT=1

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
end_cluster() {
  if [ -n "${STARTED:-}" ]; then
    "$PGBIN/pg_ctl" -D "$PGDATA" -m immediate stop >/dev/null 2>&1 || true
  fi
}
trap end_cluster EXIT

if [ -z "${PGBIN:-}" ] || [ ! -x "$PGBIN/initdb" ]; then
  echo "✗ PostgreSQL binaries not found. Set PGBIN=/path/to/postgres/bin" >&2
  exit 2
fi
echo "postgres: $("$PGBIN/postgres" --version)"

say "1/5  starting a throwaway cluster on :$PORT"
"$PGBIN/initdb" -D "$PGDATA" -U pat --auth=trust >/dev/null
"$PGBIN/pg_ctl" -D "$PGDATA" -o "-p $PORT -k /tmp -c listen_addresses=127.0.0.1" -l "$PGLOG" start >/dev/null
STARTED=1
PSQL=("$PGBIN/psql" -h 127.0.0.1 -p "$PORT" -U pat -v ON_ERROR_STOP=1 -q)
"${PSQL[@]}" -d postgres -c "CREATE DATABASE core" >/dev/null

say "2/5  schema.sql on an empty database"
if ! "${PSQL[@]}" -d core -f "$ROOT/schema.sql"; then
  echo "✗ schema.sql failed on an empty database (this is Debug_1 K5)" >&2
  exit 1
fi
TABLES=$("${PSQL[@]}" -d core -tAc "SELECT count(*) FROM pg_tables WHERE schemaname IN ('ledger','core')")
[ "$TABLES" -ge 16 ] || { echo "✗ only $TABLES tables created (expected 16)" >&2; exit 1; }
echo "  ✓ $TABLES tables"

say "3/5  seed.sql"
if [ "${PAT_FX_SPLIT_ACCOUNTS:-0}" = "1" ]; then
  # WP5 chart proposal: applied only when the operator has approved it.
  "${PSQL[@]}" -d core -f "$ROOT/seed_fx_split.sql" || { echo "✗ seed_fx_split.sql failed" >&2; exit 1; }
  say "     ✓ FX split accounts seeded (PAT_FX_SPLIT_ACCOUNTS=1)"
fi
if ! "${PSQL[@]}" -d core -f "$ROOT/seed.sql"; then
  echo "✗ seed.sql failed (this is Debug_1 K5)" >&2
  exit 1
fi
ACCOUNTS=$("${PSQL[@]}" -d core -tAc "SELECT count(*) FROM ledger.accounts")
CONTRA=$("${PSQL[@]}" -d core -tAc "SELECT count(*) FROM ledger.accounts WHERE is_contra")
ITEMS=$("${PSQL[@]}" -d core -tAc "SELECT count(*) FROM core.items")
[ "$ACCOUNTS" -ge 48 ] || { echo "✗ $ACCOUNTS accounts (expected 48)" >&2; exit 1; }
[ "$CONTRA" -eq 3 ] || { echo "✗ $CONTRA contra accounts (expected 1130, 1590, 1690)" >&2; exit 1; }
echo "  ✓ $ACCOUNTS accounts ($CONTRA contra), $ITEMS item(s)"

say "4/5  the invariants the DDL claims"
# pgcrypto present, otherwise no event can be hashed
"${PSQL[@]}" -d core -tAc "SELECT 1 FROM pg_extension WHERE extname = 'pgcrypto'" | grep -q 1 \
  || { echo "✗ pgcrypto missing — compute_event_hash() cannot work" >&2; exit 1; }
# a balanced event posts
# The event and both legs in ONE statement: the balance check, the "a posted event must
# have entries" check and the chain append are all DEFERRED constraint triggers, so they
# fire at the end of the transaction that closes the event. Separate psql calls are
# separate transactions, and an event alone is (correctly) refused.
EV=$("${PSQL[@]}" -d core -tAc "WITH ev AS (
    INSERT INTO ledger.events (event_type, description, created_by, status)
    VALUES ('test','ci','ci','posted') RETURNING event_id
  ), lines AS (
    INSERT INTO ledger.entries (event_id, account_id, debit_amount, credit_amount)
    SELECT ev.event_id, account_id,
           CASE WHEN code = '1200' THEN 10 ELSE 0 END,
           CASE WHEN code = '2100' THEN 10 ELSE 0 END
      FROM ev, ledger.accounts WHERE code IN ('1200','2100')
  ) SELECT event_id FROM ev")
echo "  ✓ a balanced event posts and is hashed"
# an unbalanced one is refused by the deferred constraint trigger
if "${PSQL[@]}" -d core -c "BEGIN;
  WITH ev AS (INSERT INTO ledger.events (event_type, description, created_by, status)
              VALUES ('test','unbalanced','ci','posted') RETURNING event_id)
  INSERT INTO ledger.entries (event_id, account_id, debit_amount, credit_amount)
    SELECT ev.event_id, account_id, 10, 0 FROM ev, ledger.accounts WHERE code='1200';
  COMMIT;" >/dev/null 2>&1; then
  echo "✗ an unbalanced event was accepted" >&2
  exit 1
fi
echo "  ✓ an unbalanced event is refused"
# posted entries are immutable
if "${PSQL[@]}" -d core -c "UPDATE ledger.entries SET debit_amount = 99 WHERE event_id = '$EV'" >/dev/null 2>&1; then
  echo "✗ posted entries were mutable" >&2
  exit 1
fi
echo "  ✓ posted entries are immutable"
# the chain covers content and verifies (Debug_1 H8)
CHAIN_OK=$("${PSQL[@]}" -d core -tAc "SELECT bool_and(ok) FROM ledger.verify_chain()")
[ "$CHAIN_OK" = "t" ] || { echo "✗ ledger.verify_chain() reports a broken chain" >&2; exit 1; }
# a posted event with no entries cannot be committed at all
if "${PSQL[@]}" -d core -c "INSERT INTO ledger.events (event_type, description, created_by, status) VALUES ('orphan','orphan','ci','posted')" >/dev/null 2>&1; then
  echo "✗ a posted event with no entries was accepted" >&2
  exit 1
fi
echo "  ✓ a posted event with no entries is refused"
# a cross-currency event is refused (Debug_1 H7)
if "${PSQL[@]}" -d core -c "WITH ev AS (
    INSERT INTO ledger.events (event_type, description, created_by, status)
    VALUES ('fx','cross','ci','posted') RETURNING event_id
  ), lines AS (
    INSERT INTO ledger.entries (event_id, account_id, debit_amount, credit_amount, currency)
    SELECT ev.event_id, account_id, 100, 0, 'USD' FROM ev, ledger.accounts WHERE code='1200'
    UNION ALL
    SELECT ev.event_id, account_id, 0, 100, 'EUR' FROM ev, ledger.accounts WHERE code='2100'
  ) SELECT 1" >/dev/null 2>&1; then
  echo "✗ a cross-currency event was accepted" >&2
  exit 1
fi
echo "  ✓ a cross-currency event is refused"

# a contra account with the type's own normal balance is refused
if "${PSQL[@]}" -d core -c "INSERT INTO ledger.accounts (code,name,level,account_type,normal_balance,is_contra) VALUES ('9999','bad',4,'asset','debit',true)" >/dev/null 2>&1; then
  echo "✗ a mis-flagged contra account was accepted" >&2
  exit 1
fi
echo "  ✓ contra flag must be the opposite side"

say "5/5  done"
if [ "$CONTRACT" -eq 1 ]; then
  say "database invariants (must pass — wave 3a)"
  PAT_TEST_PG="postgres://pat@127.0.0.1:$PORT/core" node --test "$ROOT/tests/pg-posting-contract.test.js" || {
    echo "✗ a database invariant regressed — that is a wave-3a defect, not install flakiness" >&2
    exit 1
  }

  say "posting core (the extracted handlers, wave 3b)"
  PAT_TEST_PG="postgres://pat@127.0.0.1:$PORT/core" node --test "$ROOT/tests/pg-posting-core.test.js" || true
  # The switch's own tests: routing, no fallback, no retry (Debug_1 D-CORE-1d).
  PAT_TEST_PG="postgres://pat@127.0.0.1:$PORT/core" node --test "$ROOT/tests/ledger-core.test.js" || true
  # The FX boundary model: T1-T8 plus the rate-store rules (documents/PROMPT_FX_IMPLEMENTATION.md).
  PAT_TEST_PG="postgres://pat@127.0.0.1:$PORT/core" node --test "$ROOT/tests/fx-boundary.test.js" || true
  echo
  echo "  ↑ a failure here is a posting-core defect. 'todo' entries are known gaps (H11, H12, H13, H7)."
fi

echo
echo "✅ empty-database install verified on PostgreSQL $( "$PGBIN/psql" --version | awk '{print $3}' )"
