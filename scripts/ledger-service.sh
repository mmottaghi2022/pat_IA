#!/usr/bin/env bash
# ============================================================================
# ledger-service.sh — run the Rust posting service, and prove it is fit to receive traffic.
#
#   ./scripts/ledger-service.sh gen-token        # print a token for .env
#   ./scripts/ledger-service.sh start            # build + start on 127.0.0.1:4100
#   ./scripts/ledger-service.sh status           # health, chain, uptime
#   ./scripts/ledger-service.sh stop
#   ./scripts/ledger-service.sh gate             # conformance THROUGH the service
#
# The switch itself is a variable in .env:  PAT_LEDGER_CORE=js|shadow|rust
# This script does not change it. Turning the ledger over is an operator decision, and it
# should not be something a helper script does on its own.
# ============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
RUN_DIR="$ROOT/var/ledger-service"
PID_FILE="$RUN_DIR/service.pid"
LOG_FILE="$RUN_DIR/service.log"
PORT="${PAT_LEDGER_PORT:-4100}"
URL="http://127.0.0.1:$PORT"

command -v cargo >/dev/null 2>&1 || export PATH="$HOME/.cargo/bin:$PATH"

# .env is the operator's file; the service reads the same variables the backend does.
if [ -f .env ]; then set -a; . ./.env; set +a; fi

usage() { sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; }

gen_token() {
  # 32 bytes of entropy, hex. Not a password: it authorises the service, not a person.
  node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex") + "\n")'
}

do_start() {
  mkdir -p "$RUN_DIR"
  if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    echo "already running (pid $(cat "$PID_FILE"))"; return 0
  fi
  : "${PAT_LEDGER_TOKEN:?set PAT_LEDGER_TOKEN (./scripts/ledger-service.sh gen-token)}"
  : "${PAT_PG_DSN:=${DATABASE_URL:-}}"
  [ -n "$PAT_PG_DSN" ] || { echo "set PAT_PG_DSN or DATABASE_URL" >&2; exit 2; }

  cargo build -p patia-api --quiet
  PAT_LEDGER_LISTEN="127.0.0.1:${PORT}" \
    nohup "$ROOT/target/debug/patia-api" >> "$LOG_FILE" 2>&1 &
  echo $! > "$PID_FILE"
  for _ in $(seq 1 40); do
    if curl -fsS "$URL/health" >/dev/null 2>&1; then
      echo "started on $URL (pid $(cat "$PID_FILE"))"
      return 0
    fi
    sleep 0.25
  done
  echo "service did not answer /health; log follows:" >&2
  tail -20 "$LOG_FILE" >&2
  exit 1
}

do_stop() {
  if [ -f "$PID_FILE" ]; then
    local pid; pid="$(cat "$PID_FILE")"
    if kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
      for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
      kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null || true
    fi
    rm -f "$PID_FILE"
    echo "stopped"
  else
    echo "not running"
  fi
}

do_status() {
  if ! curl -fsS "$URL/health" >/dev/null 2>&1; then
    echo "✗ not reachable at $URL"
    [ -f "$LOG_FILE" ] && tail -5 "$LOG_FILE"
    return 1
  fi
  curl -fsS "$URL/health" | node -e '
    let raw = "";
    process.stdin.on("data", (d) => (raw += d)).on("end", () => {
      const h = JSON.parse(raw);
      const ok = h.database?.reachable && h.ledger_chain?.ok;
      console.log(`${ok ? "✓" : "✗"} ${h.service} ${h.version} — up ${h.uptime_seconds}s`);
      console.log(`  database:    ${h.database?.reachable ? h.database.name : "unreachable: " + h.database?.error}`);
      console.log(`  hash chain:  ${h.ledger_chain?.ok ? "verifies" : "FAILS — " + JSON.stringify(h.ledger_chain)}`);
      console.log(`  connections: ${h.connections_served}`);
      console.log(`  core in use: PAT_LEDGER_CORE=${process.env.PAT_LEDGER_CORE || "js"}`);
      process.exit(ok ? 0 : 1);
    });
  '
}

do_gate() {
  : "${PAT_LEDGER_TOKEN:?set PAT_LEDGER_TOKEN}"
  cargo build -p patia-api -p patia-accounting --quiet
  PAT_LEDGER_PORT="$PORT" PAT_LEDGER_URL="$URL" node "$ROOT/scripts/conformance.js" --via-service
}

case "${1:-}" in
  gen-token) gen_token ;;
  start) do_start ;;
  stop) do_stop ;;
  restart) do_stop; do_start ;;
  status) do_status ;;
  gate) do_gate ;;
  *) usage; exit 2 ;;
esac
