#!/usr/bin/env bash
# =============================================================================
# Pat ERP — one-shot setup
# Installs PostgreSQL (via Postgres.app or Homebrew), creates the `core`
# database, runs schema.sql + seed.sql, installs npm deps, and starts the
# backend on :4000.
#
# Usage:  bash setup.sh
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
DB_NAME="core"

# -------------------------------------------------------------------------
# 1. Find or install PostgreSQL
# -------------------------------------------------------------------------
install_postgres() {
  if command -v psql &>/dev/null; then
    echo "✓ psql found — $(psql --version 2>&1 | head -1)"
    return
  fi

  # Check if Postgres.app is installed (bundles its own psql)
  PGAPP_BIN="/Applications/Postgres.app/Contents/Versions/$(ls /Applications/Postgres.app/Contents/Versions/ 2>/dev/null | head -1)/bin"
  if [ -d "$PGAPP_BIN" ]; then
    export PATH="$PGAPP_BIN:$PATH"
    echo "✓ Postgres.app found — added CLI tools to PATH"

    # Postgres.app bundles the server, but it may not be running. pg_isready
    # returns 0 only when the server is accepting connections.
    if pg_isready -q; then
      echo "✓ PostgreSQL server is running"
    else
      echo "PostgreSQL server is not running — starting Postgres.app..."
      open -a Postgres

      # Wait up to 15 seconds for the server to become ready.
      for i in {1..15}; do
        if pg_isready -q; then
          echo "✓ PostgreSQL server is ready"
          break
        fi
        sleep 1
      done

      # If it still isn't ready, the user likely needs to Initialize it.
      if ! pg_isready -q; then
        echo ""
        echo "╔══════════════════════════════════════════════════════════════╗"
        echo "║  PostgreSQL still isn't running.                             ║"
        echo "║                                                            ║"
        echo "║  Please open Postgres.app, click Initialize, then re-run:  ║"
        echo "║    bash setup.sh                                            ║"
        echo "╚══════════════════════════════════════════════════════════════╝"
        echo ""
        exit 1
      fi
    fi
    return
  fi

  # Try Homebrew
  if command -v brew &>/dev/null; then
    echo "Installing postgresql via Homebrew..."
    brew install postgresql@16
    brew services start postgresql@16
    # Wait for it to be ready
    for i in {1..10}; do
      if pg_isready &>/dev/null; then break; fi
      sleep 1
    done
    echo "✓ PostgreSQL installed via Homebrew"
    return
  fi

  # Nothing worked — print instructions and exit
  echo ""
  echo "╔══════════════════════════════════════════════════════════════╗"
  echo "║  PostgreSQL is not installed.                               ║"
  echo "║                                                            ║"
  echo "║  Option A (recommended): Download Postgres.app from:       ║"
  echo "║    https://postgresapp.com                                  ║"
  echo "║  → Open the .dmg, drag to Applications, launch.            ║"
  echo "║  → Click Initialize.                                       ║"
  echo "║  → Then run this script again.                              ║"
  echo "║                                                            ║"
  echo "║  Option B: Install Homebrew from https://brew.sh, then     ║"
  echo "║  run this script again — it will auto-install postgresql. ║"
  echo "╚══════════════════════════════════════════════════════════════╝"
  echo ""
  exit 1
}

# -------------------------------------------------------------------------
# 2. Create database if it doesn't exist
# -------------------------------------------------------------------------
create_database() {
  if psql -lqt 2>/dev/null | cut -d \| -f 1 | grep -qw "$DB_NAME"; then
    echo "✓ Database '${DB_NAME}' already exists"
  else
    echo "Creating database '${DB_NAME}'..."
    createdb "$DB_NAME"
    echo "✓ Database '${DB_NAME}' created"
  fi
}

# -------------------------------------------------------------------------
# 3. Run schemas and seed data
# -------------------------------------------------------------------------
# Debug_1 K5: this printed "✓ done" no matter what.
#   · psql without -v ON_ERROR_STOP=1 exits 0 on a SQL error, so $? proved nothing;
#   · `... | grep -v "NOTICE\|already exists"` under `set -o pipefail` made grep's
#     exit status the pipeline's: an EMPTY error output (a clean run) gave grep 1 and
#     aborted the script, while a run full of errors produced output and passed.
# Now: errors are fatal, output is not swallowed, and NOTICEs go to stderr separately.
run_sql() {
  local file="$1" label="$2"
  echo "Running $label..."
  # ON_ERROR_STOP makes psql exit non-zero on the first SQL error. Fatal because a
  # half-applied schema is worse than a failed install.
  if ! psql -d "$DB_NAME" -q -v ON_ERROR_STOP=1 -f "$ROOT/$file"; then
    echo "  ✗ $label failed — see the error above." >&2
    echo "    Nothing was started. Fix the SQL and re-run; the database is left as-is." >&2
    exit 1
  fi
  echo "  ✓ $label applied"
}

# Verify the install actually produced a usable database, rather than trusting exit
# codes. These are the things a half-applied schema silently lacks.
verify_install() {
  local accounts items
  accounts="$(psql -d "$DB_NAME" -tAc "SELECT count(*) FROM ledger.accounts" 2>/dev/null || echo 0)"
  items="$(psql -d "$DB_NAME" -tAc "SELECT count(*) FROM core.items" 2>/dev/null || echo 0)"
  if [ "${accounts:-0}" -lt 40 ]; then
    echo "  ✗ install incomplete: $accounts accounts (expected 48)" >&2
    exit 1
  fi
  echo "  ✓ verified: $accounts accounts, $items items"
}

# -------------------------------------------------------------------------
# 4. Install npm dependencies
# -------------------------------------------------------------------------
install_deps() {
  if [ -d "$ROOT/node_modules" ]; then
    echo "✓ npm packages already installed"
    return
  fi
  echo "Installing npm dependencies (express, pg)..."
  cd "$ROOT"
  npm init -y &>/dev/null
  npm install express pg
  echo "✓ npm dependencies installed"
}

# -------------------------------------------------------------------------
# Main
# -------------------------------------------------------------------------
echo ""
echo "═══════════════════ Pat ERP — Setup ═══════════════════"
echo ""

install_postgres
create_database
run_sql schema.sql "schema.sql"
run_sql seed.sql "seed.sql"
verify_install
install_deps

echo ""
echo "════════════════════════════════════════════════════════"
echo "  Setup complete."
echo ""
echo "  Start the server:"
echo "    DATABASE_URL=postgres://localhost/${DB_NAME} node server.js"
echo ""
echo "  Or just:"
echo "    cd ${ROOT} && node server.js"
echo ""
echo "  Test it:"
echo "    curl -s http://localhost:4000/api/ledger/trial-balance | jq ."
echo "════════════════════════════════════════════════════════"
echo ""