#!/usr/bin/env bash
# ============================================================================
# Start / stop / inspect the local Docling Serve converter.
#
#   ./scripts/docling-serve.sh start     # 127.0.0.1:5001
#   ./scripts/docling-serve.sh stop
#   ./scripts/docling-serve.sh status
#   ./scripts/docling-serve.sh logs
#
# Prefers Docker when a daemon is reachable (compose file, pinned tag); falls back
# to the venv from scripts/docling-setup.sh. Either way the service is bound to
# LOOPBACK and is never exposed. Nothing here downloads at runtime — the models
# come with the install/pull.
# ============================================================================
set -uo pipefail
source "$(dirname "$0")/pat-manifest.sh"
cd "$PAT_DIR" || exit 1

PORT="${DOCLING_PORT:-5001}"
HOST="127.0.0.1"
LOG="${PAT_DIR}/var/docling-serve.log"
VENV="${DOCLING_VENV:-${PAT_DIR}/var/docling-venv}"
COMPOSE="docker-compose.docling.yml"

url="http://${HOST}:${PORT}"
up() { curl -sf -m 3 -o /dev/null "${url}/health" 2>/dev/null || curl -sf -m 3 -o /dev/null "${url}/openapi.json" 2>/dev/null; }

case "${1:-status}" in
  start)
    if up; then
      say_ok "already running at ${url}"
      exit 0
    fi

    if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
      say_info "starting with Docker ($COMPOSE)"
      docker compose -f "$COMPOSE" up -d
    elif [ -x "${VENV}/bin/docling-serve" ] || [ -x "${VENV}/bin/uvicorn" ]; then
      say_info "starting from ${VENV} (no container runtime)"
      mkdir -p "${PAT_DIR}/var"
      # --host 127.0.0.1 is the whole security posture: never bind a public interface.
      nohup "${VENV}/bin/docling-serve" run --host "$HOST" --port "$PORT" >>"$LOG" 2>&1 &
    else
      say_err "neither Docker nor a provisioned venv was found — run scripts/docling-setup.sh first"
      exit 1
    fi

    for _ in $(seq 1 90); do
      up && { say_ok "up at ${url}"; exit 0; }
      sleep 2
    done
    say_err "did not answer within 180s — see ${LOG}"
    tail -n 15 "$LOG" 2>/dev/null | sed 's/^/      /'
    exit 1
    ;;

  stop)
    if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && docker ps --format '{{.Names}}' 2>/dev/null | grep -q '^pat-docling$'; then
      docker compose -f "$COMPOSE" down && say_ok "container stopped"
    fi
    pids=$(lsof -nP -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null)
    if [ -n "$pids" ]; then
      # shellcheck disable=SC2086
      kill -TERM $pids 2>/dev/null
      sleep 3
      pids=$(lsof -nP -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null)
      # shellcheck disable=SC2086
      [ -n "$pids" ] && kill -9 $pids 2>/dev/null
      say_ok "converter stopped"
    else
      say_ok "not running"
    fi
    ;;

  status)
    if up; then
      say_ok "running at ${url}"
      version=$(curl -s -m 3 "${url}/openapi.json" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("info",{}).get("version","?"))' 2>/dev/null || echo "?")
      say_info "reported version: ${version}"
      say_info "docker: $(command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && echo available || echo 'not available')"
    else
      say_warn "not running (${url})"
      exit 1
    fi
    ;;

  logs)
    tail -n "${2:-40}" "$LOG" 2>/dev/null || say_warn "no log at ${LOG}"
    ;;

  *)
    echo "usage: $0 {start|stop|status|logs}" >&2
    exit 2
    ;;
esac
