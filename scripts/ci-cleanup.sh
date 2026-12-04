#!/usr/bin/env bash
# ============================================================================
# ci-cleanup.sh — remove throwaway PostgreSQL clusters left behind by the harnesses.
#
# The harnesses (`ci-isolation.sh`, `ci-retrieval.sh`, `ci-context.sh`, `ci-org-isolation.sh`,
# `ci-rag-schema.sh`, `ci-postgres.sh`, `pg-runtime-check.sh`, `ci-context.sh`) each create a cluster
# with `initdb -D $(mktemp -d)/pgdata` and destroy it in an EXIT trap. The trap does not run when the
# whole process is SIGKILLed (a tool timeout, a closed terminal), so clusters survive a killed run —
# 32 of them and 1.5 GB, measured before this script existed.
#
# Safety: it refuses to touch any data directory that is not inside the OS temporary directory, so a
# developer's own cluster (`~/Library/Application Support/Postgres`, a project's `.pgdata`) cannot be
# caught by a pattern match.
#
#   ./scripts/ci-cleanup.sh            # show what would be removed
#   ./scripts/ci-cleanup.sh --apply    # stop and delete
# ============================================================================
set -euo pipefail

PGBIN="${PGBIN:-$(ls -d /Applications/Postgres.app/Contents/Versions/*/bin 2>/dev/null | tail -1)}"
TMPROOT="$(python3 -c 'import tempfile; print(tempfile.gettempdir())')"
APPLY=0
[ "${1:-}" = "--apply" ] && APPLY=1

say() { printf '%s\n' "$*"; }
is_tmp_cluster() {
  case "$1" in
    "$TMPROOT"/tmp.*/pgdata|"$TMPROOT"/tmp.*/data) return 0 ;;
    *) return 1 ;;
  esac
}

say "temporary root: $TMPROOT"

# --- running clusters started from a temporary directory --------------------
running=0
while read -r pid datadir; do
  [ -n "${datadir:-}" ] || continue
  is_tmp_cluster "$datadir" || { say "  skip (not temporary): $datadir"; continue; }
  running=$((running + 1))
  say "  running pid $pid → $datadir"
  if [ "$APPLY" = "1" ]; then
    "$PGBIN/pg_ctl" -D "$datadir" -m immediate stop >/dev/null 2>&1 || kill -9 "$pid" 2>/dev/null || true
    rm -rf "$(dirname "$datadir")"
  fi
done < <(ps -axo pid=,command= | grep -E '/postgres -D [^ ]+ -p [0-9]+' | sed -n 's/^ *\([0-9][0-9]*\) .*\/postgres -D \([^ ]*\).*/\1 \2/p')

# --- directories left behind with no process ---------------------------------
orphans=$(find "$TMPROOT" -maxdepth 2 -type d \( -name pgdata -o -name data \) -path "$TMPROOT/tmp.*" 2>/dev/null || true)
orphan_count=$(printf '%s\n' "$orphans" | grep -c . || true)
say ""
say "running temporary clusters: $running"
say "orphaned cluster directories: $orphan_count"
if [ "$APPLY" = "1" ]; then
  printf '%s\n' "$orphans" | while read -r dir; do
    [ -n "$dir" ] || continue
    is_tmp_cluster "$dir" || continue
    rm -rf "$(dirname "$dir")"
  done
  say "removed."
  say ""
  say "remaining postgres processes:"
  ps -axo pid=,command= | grep -E "postgres -D" | grep -v grep | sed 's/^/  /' || say "  none"
else
  say ""
  say "nothing removed — re-run with --apply"
fi
