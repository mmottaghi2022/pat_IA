#!/usr/bin/env bash
# ============================================================================
# Turn the whole Pat system off — in order, gracefully, and verified.
#
#   1. backend  SIGTERM first, so server.js drains the pg pool and closes the
#               SQLite handle before exiting (that is the handler in server.js).
#               Escalates to SIGKILL after 6s and confirms the port is released.
#   2. panes    SIGTERM, then SIGKILL, for every Pat CLI belonging to THIS
#               project only (matched by cwd — a second checkout is untouched).
#
# Panes stay open but empty, so start.sh can refill them without recreating.
#
# Postgres is deliberately NOT stopped: you run it by hand, and the cluster on
# :5433 belongs to E_os_v13 (stopping it would break that project).
#
#   ./scripts/stop.sh                 backend + all 12 panes
#   ./scripts/stop.sh --personas-only personas only
#   ./scripts/stop.sh --vendors-only  vendors only
#   ./scripts/stop.sh --backend-only  backend only
#   ./scripts/stop.sh --keep-backend  panes only
#
# Idempotent: stopping an already-stopped system reports clean and exits 0.
# ============================================================================
set -uo pipefail
source "$(dirname "$0")/pat-manifest.sh"
cd "$PAT_DIR" || { echo "cannot cd to $PAT_DIR"; exit 1; }

SCOPE=all
DO_BACKEND=1
for arg in "$@"; do
  case "$arg" in
    --personas-only) SCOPE=personas ;;
    --vendors-only)  SCOPE=vendors ;;
    --backend-only)  SCOPE=all; DO_BACKEND=1; SKIP_PANES=1 ;;
    --keep-backend)  DO_BACKEND=0 ;;
    -h|--help)       sed -n '3,23p' "$0"; exit 0 ;;
    *)               echo "Unknown option: $arg  (try --help)"; exit 2 ;;
  esac
done
SKIP_PANES="${SKIP_PANES:-0}"

# --- 1. backend -------------------------------------------------------------
step "1/3  Backend on :$PAT_PORT"
if [ "$DO_BACKEND" != 1 ]; then
  say_warn "skipped (--keep-backend)"
else
  pids="$(pat_port_pids)"
  if [ -z "$pids" ]; then
    say_ok "not running"
  else
    ours=""
    for pid in $pids; do
      cmdline="$(ps -ww -p "$pid" -o command= 2>/dev/null)"
      if printf '%s' "$cmdline" | grep -q 'server\.js'; then
        ours="$ours $pid"
      else
        say_warn "port $PAT_PORT held by pid $pid ($(printf '%s' "$cmdline" | cut -c1-50)) — not a Pat backend, left alone"
      fi
    done

    if [ -n "$ours" ]; then
      for pid in $ours; do kill -TERM "$pid" 2>/dev/null; done
      waited=0
      while [ -n "$(pat_port_pids)" ] && [ "$waited" -lt 12 ]; do
        sleep 0.5
        waited=$((waited + 1))
      done
      if [ -n "$(pat_port_pids)" ]; then
        for pid in $(pat_port_pids); do kill -9 "$pid" 2>/dev/null; done
        sleep 0.5
        say_warn "forced SIGKILL — backend ignored SIGTERM for 6s"
      fi
      if [ -z "$(pat_port_pids)" ]; then
        say_ok "stopped (pids:$ours) — port released"
      else
        say_err "port $PAT_PORT still held after SIGKILL"
      fi
    fi
  fi
fi

# --- 2. pane CLIs -----------------------------------------------------------
step "2/3  Pane CLIs ($SCOPE)"
if [ "$SKIP_PANES" = 1 ]; then
  say_warn "skipped (--backend-only)"
else
  pids="$(pat_cli_pids "$SCOPE")"
  if [ -z "$pids" ]; then
    say_ok "none running"
  else
    n=$(printf '%s\n' "$pids" | wc -l | tr -d ' ')
    # Report who we are about to stop, so the log says which panes went dark.
    # (ps joins argv with spaces and drops the shell's quotes, hence the loose sed.)
    for pid in $pids; do
      label="$(ps -ww -p "$pid" -o command= 2>/dev/null | sed -n 's/.*--name //p' | sed 's/ --title .*//')"
      say_info "stopping ${label:-pid $pid} (pid $pid)"
    done
    printf '%s\n' "$pids" | xargs kill -TERM 2>/dev/null
    waited=0
    while [ -n "$(pat_cli_pids "$SCOPE")" ] && [ "$waited" -lt 6 ]; do
      sleep 0.5
      waited=$((waited + 1))
    done
    leftover="$(pat_cli_pids "$SCOPE")"
    if [ -n "$leftover" ]; then
      printf '%s\n' "$leftover" | xargs kill -9 2>/dev/null
      sleep 0.5
      say_warn "force-killed $(printf '%s\n' "$leftover" | wc -l | tr -d ' ') process(es)"
    fi
    remaining="$(pat_cli_pids "$SCOPE" | wc -l | tr -d ' ')"
    if [ "$remaining" -eq 0 ]; then
      say_ok "stopped $n process(es)"
    else
      say_err "$remaining process(es) still alive"
    fi
  fi
fi

# --- 3. verify --------------------------------------------------------------
step "3/3  Verify"
if [ "$DO_BACKEND" = 1 ]; then
  if [ -z "$(pat_port_pids)" ]; then
    say_ok "port :$PAT_PORT is free"
  else
    say_err "port :$PAT_PORT is still in use"
  fi
else
  say_info "backend left running (--keep-backend)"
fi

if [ "$SKIP_PANES" != 1 ]; then
  alive=$(pat_cli_pids "$SCOPE" | wc -l | tr -d ' ')
  if [ "$alive" -eq 0 ]; then
    say_ok "no Pat CLI processes left ($SCOPE)"
  else
    say_err "$alive Pat CLI process(es) still running ($SCOPE)"
  fi
fi

echo
if [ "$PAT_FAILURES" -eq 0 ]; then
  echo "✅ Pat is down. Panes are still open (empty) — scripts/start.sh refills them."
  exit 0
fi
echo "⚠️  Shutdown finished with $PAT_FAILURES problem(s) — see ✗ above"
exit 1
