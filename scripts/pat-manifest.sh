#!/usr/bin/env bash
# ============================================================================
# Single source of truth for the Pat service roster.
#
# Sourced by start.sh, stop.sh and restart-panes.sh so the three can never
# drift apart (the old scripts each hardcoded their own copy — that is how
# "9 personas" survived in the docs while 8 actually ran).
#
# Entry format:  "<pane>|<command>|<label>"
#
# Adding an agent = one line here, nothing else.
# ============================================================================

PAT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PAT_PORT="${PORT:-4000}"
PAT_LOG="${PAT_LOG:-/tmp/pat_server.log}"
PAT_URL="http://localhost:${PAT_PORT}"

# --- Roster (8 personas + 4 vendors = 12 panes) ------------------------------
PAT_PERSONAS=(
  'wE:pS|node pat-cli.js --name "Alex Morgan" --title "CEO" --dept "Executive"|Alex Morgan / CEO'
  'wE:pV|node pat-cli.js --name "Tom Reyes" --title "Head of Operations" --dept "Operations"|Tom Reyes / Head of Operations'
  'wE:pW|node pat-cli.js --name "Sam Okafor" --title "Warehouse Supervisor" --dept "Operations"|Sam Okafor / Warehouse Supervisor'
  'wE:pX|node pat-cli.js --name "Lee Park" --title "Production Supervisor" --dept "Operations"|Lee Park / Production Supervisor'
  'wE:pT|node pat-cli.js --name "Jane Lee" --title "Head of Finance" --dept "Finance"|Jane Lee / Head of Finance'
  'wE:pY|node pat-cli.js --name "Priya Nair" --title "Accountant" --dept "Finance"|Priya Nair / Accountant'
  'wE:p11|node pat-cli.js --name "Ink" --title "HIL" --dept "IT"|Ink / HIL'
  'wE:p0|node pat-cli.js --name "Pip" --title "Head of Procurement" --dept "Purchase"|Pip / Head of Procurement'
)

PAT_VENDORS=(
  'wE:p13|node pat-vendor-cli.js --name "Acme Metals"|Acme Metals / vendor'
  'wE:p14|node pat-vendor-cli.js --name "Bosch Inc"|Bosch Inc / vendor'
  'wE:p15|node pat-vendor-cli.js --name "Continental Tires GmbH"|Continental Tires GmbH / vendor'
  'wE:p16|node pat-vendor-cli.js --name "Northwind Co"|Northwind Co / vendor'
)

# --- Roster helpers ----------------------------------------------------------
# pat_roster <all|personas|vendors>  -> one entry per line
pat_roster() {
  case "${1:-all}" in
    personas) printf '%s\n' "${PAT_PERSONAS[@]}" ;;
    vendors)  printf '%s\n' "${PAT_VENDORS[@]}" ;;
    all)      printf '%s\n' "${PAT_PERSONAS[@]}" "${PAT_VENDORS[@]}" ;;
    *)        return 1 ;;
  esac
}

# pat_field <entry> <1|2|3> -> pane id | command | label
pat_field() {
  printf '%s' "$1" | cut -d'|' -f"$2"
}

# --- Output helpers ----------------------------------------------------------
PAT_FAILURES=0
if [ -t 1 ]; then
  _C_OK=$'\033[32m'; _C_WARN=$'\033[33m'; _C_ERR=$'\033[31m'; _C_DIM=$'\033[2m'; _C_OFF=$'\033[0m'
else
  _C_OK=''; _C_WARN=''; _C_ERR=''; _C_DIM=''; _C_OFF=''
fi

say_ok()   { printf '  %s✓%s %s\n' "$_C_OK"   "$_C_OFF" "$1"; }
say_warn() { printf '  %s!%s %s\n' "$_C_WARN" "$_C_OFF" "$1"; }
say_info() { printf '  %s·%s %s\n' "$_C_DIM"  "$_C_OFF" "$1"; }
say_err()  { printf '  %s✗%s %s\n' "$_C_ERR"  "$_C_OFF" "$1"; PAT_FAILURES=$((PAT_FAILURES + 1)); }
step()     { printf '\n%s\n' "$1"; }

# --- Process helpers ---------------------------------------------------------
# pat_pid_cwd <pid> -> working directory of a process (empty if gone)
pat_pid_cwd() {
  lsof -a -p "$1" -d cwd -Fn 2>/dev/null | awk '/^n/{sub(/^n/,"");print;exit}'
}

# pat_pids_by_kind <regex> -> pids of matching node processes IN THIS PROJECT
# (scoped by cwd so a second checkout of Pat is never touched)
pat_pids_by_kind() {
  for _pid in $(pgrep -f "$1" 2>/dev/null); do
    [ "$(pat_pid_cwd "$_pid")" = "$PAT_DIR" ] && printf '%s\n' "$_pid"
  done
}

# pat_cli_pids <all|personas|vendors>
pat_cli_pids() {
  case "${1:-all}" in
    personas) pat_pids_by_kind 'pat-cli\.js' ;;
    vendors)  pat_pids_by_kind 'pat-vendor-cli\.js' ;;
    all)      pat_pids_by_kind 'pat-cli\.js'; pat_pids_by_kind 'pat-vendor-cli\.js' ;;
  esac
}

# pat_port_pids -> pids listening on the Pat port
pat_port_pids() {
  lsof -nP -tiTCP:"$PAT_PORT" -sTCP:LISTEN 2>/dev/null
}

# --- Backend probes ----------------------------------------------------------
pat_db_url() { printf '%s' "${DATABASE_URL:-postgres://localhost/core}"; }

# pat_db_label -> host/database only; never the user or password (Debug_1 M13).
pat_db_label() {
  node -e '
    const u = process.env.DATABASE_URL || "postgres://localhost/core";
    try {
      const p = new URL(u);
      process.stdout.write(p.hostname + "/" + (p.pathname || "/").replace(/^\//, "") + (p.port ? ":" + p.port : ""));
    } catch (_) { process.stdout.write("(configured)"); }
  '
}

# pat_db_check -> 0 if the core Postgres is reachable and answering
pat_db_check() {
  node -e '
    const { Client } = require("pg");
    const c = new Client({
      connectionString: process.env.DATABASE_URL || "postgres://localhost/core",
      connectionTimeoutMillis: 3000,
    });
    c.connect()
      .then(() => c.query("select 1"))
      .then(() => c.end())
      .then(() => process.exit(0))
      .catch((e) => { console.error(e.message); process.exit(1); });
  ' >/dev/null 2>&1
}

# pat_http_ok -> 0 if the backend answers HTTP at all
pat_http_ok() {
  curl -fsS -m 2 -o /dev/null "$PAT_URL/" 2>/dev/null
}

# pat_wait_http <seconds> -> wait for the backend to answer
pat_wait_http() {
  _deadline=$(( ${1:-20} * 2 ))
  _n=0
  while [ "$_n" -lt "$_deadline" ]; do
    pat_http_ok && return 0
    sleep 0.5
    _n=$((_n + 1))
  done
  return 1
}

# pat_pane_agent <pane_id> -> agent running in the pane ("" if it is a plain shell)
pat_pane_agent() {
  herdr pane get "$1" 2>/dev/null | python3 -c '
import json, sys
try:
    pane = json.load(sys.stdin)["result"]["pane"]
except Exception:
    sys.exit(1)
agent = pane.get("agent")
print(agent if agent and agent != "null" else "")
' 2>/dev/null
}
