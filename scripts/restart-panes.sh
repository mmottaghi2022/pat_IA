#!/usr/bin/env bash
# ============================================================================
# Restart every Pat pane CLI — called by the dashboard ↻ Reset button
# (server.js POST /api/reset fires this script and discards its output).
#
# Roster comes from scripts/pat-manifest.sh, so this can never drift from
# start.sh / stop.sh.
#
# IMPORTANT: kills CLI processes but never closes a pane (no `exit` is sent) —
# a closed pane would have to be recreated by hand.
#
#   ./scripts/restart-panes.sh                 all 12 panes
#   ./scripts/restart-panes.sh --personas-only 8 personas
#   ./scripts/restart-panes.sh --vendors-only  4 vendors
# ============================================================================
set -uo pipefail
source "$(dirname "$0")/pat-manifest.sh"
cd "$PAT_DIR" || exit 1

SCOPE=all
for arg in "$@"; do
  case "$arg" in
    --personas-only) SCOPE=personas ;;
    --vendors-only)  SCOPE=vendors ;;
    -h|--help)       sed -n '3,15p' "$0"; exit 0 ;;
    *)               echo "Unknown option: $arg"; exit 2 ;;
  esac
done

# 1. Stop the CLIs in scope (panes stay open)
pids="$(pat_cli_pids "$SCOPE")"
if [ -n "$pids" ]; then
  printf '%s\n' "$pids" | xargs kill -TERM 2>/dev/null
  waited=0
  while [ -n "$(pat_cli_pids "$SCOPE")" ] && [ "$waited" -lt 6 ]; do
    sleep 0.5
    waited=$((waited + 1))
  done
  leftover="$(pat_cli_pids "$SCOPE")"
  [ -n "$leftover" ] && printf '%s\n' "$leftover" | xargs kill -9 2>/dev/null
fi
sleep 0.5

# 2. Refill them, skipping panes that hold somebody else's agent
if ! command -v herdr >/dev/null 2>&1 || [ "${HERDR_ENV:-}" != "1" ]; then
  echo "herdr unavailable (or HERDR_ENV != 1) — cannot restart panes" >&2
  exit 1
fi

while IFS= read -r entry; do
  [ -z "$entry" ] && continue
  pane="$(pat_field "$entry" 1)"
  cmd="$(pat_field "$entry" 2)"
  label="$(pat_field "$entry" 3)"

  if ! herdr pane get "$pane" >/dev/null 2>&1; then
    say_err "$label — pane $pane does not exist"
    continue
  fi
  foreign="$(pat_pane_agent "$pane")"
  if [ -n "$foreign" ]; then
    say_warn "$label — pane $pane holds '$foreign', not touching it"
    continue
  fi
  if herdr pane run "$pane" "$cmd" >/dev/null 2>&1; then
    say_ok "$label → $pane"
  else
    say_err "$label — pane run failed on $pane"
  fi
done < <(pat_roster "$SCOPE")

[ "$PAT_FAILURES" -eq 0 ] && exit 0
exit 1
