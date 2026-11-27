#!/usr/bin/env bash
# ============================================================================
# One-time provisioner for the local Docling Serve converter.
#
#   ./scripts/docling-setup.sh                 # into var/docling-venv
#   DOCLING_SERVE_VERSION=1.40.0 ./scripts/docling-setup.sh
#
# Two supported ways to run Docling, in order of preference:
#
#   1. Docker  — ghcr.io/docling-project/docling-serve-cpu:<tag>  (see compose)
#                Reproducible, non-root, resource-capped, the air-gap story is
#                `docker save` / `docker load`. Preferred in production.
#
#   2. venv    — this script. For machines with no container runtime (no Docker
#                Desktop / Colima / Podman). Same local-only posture: it binds
#                loopback and never calls out after installation.
#
# Note on versions: the CONTAINER images lag the Python package badly. On
# 2026-11-27 the newest CPU image tag was v1.1.0 while PyPI published 1.40.0, and
# the cu126 image went to v1.8.0. Pin whichever you actually run, and let
# `npm run documents:check` report the real version back.
# ============================================================================
set -euo pipefail

cd "$(dirname "$0")/.."

VERSION="${DOCLING_SERVE_VERSION:-1.40.0}"
VENV="${DOCLING_VENV:-var/docling-venv}"
PY="${PYTHON:-python3}"

echo "Docling Serve ${VERSION} → ${VENV}"

"$PY" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' || {
  echo "✗ need Python >= 3.10 (docling-serve requires it)" >&2
  exit 1
}

if [ ! -x "${VENV}/bin/python" ]; then
  echo "creating venv…"
  "$PY" -m venv "$VENV"
fi

echo "installing (this pulls torch and the docling models — several GB, once)…"
"${VENV}/bin/pip" install --upgrade pip >/dev/null
"${VENV}/bin/pip" install "docling-serve==${VERSION}"

echo
echo "✓ installed. Start it with:  ./scripts/docling-serve.sh start"
echo "  Then verify with:          npm run documents:check"
