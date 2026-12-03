#!/usr/bin/env bash
# ============================================================================
# Start the whole Pat system:  Postgres check → backend → 8 personas → 4 vendors
#
#   ./scripts/start.sh                  everything
#   ./scripts/start.sh --personas-only  copilots tab only
#   ./scripts/start.sh --vendors-only   vendors tab only
#   ./scripts/start.sh --skip-db-check  bring panes up even if core DB is down
#   ./scripts/start.sh --force          take over panes holding another agent
#
# Idempotent: stale Pat CLI processes are cleared first and a healthy backend is
# reused, so re-running never double-spawns. Exits non-zero if anything failed.
#
# Why the Postgres check: the backend starts fine with the DB down and then
# 500s every data route (that is exactly how the last outage looked "silent").
# ============================================================================
set -uo pipefail
source "$(dirname "$0")/pat-manifest.sh"
cd "$PAT_DIR" || { echo "cannot cd to $PAT_DIR"; exit 1; }

SKIP_DB=0
FORCE=0
SCOPE=all
for arg in "$@"; do
  case "$arg" in
    --skip-db-check) SKIP_DB=1 ;;
    --force)         FORCE=1 ;;
    --personas-only) SCOPE=personas ;;
    --vendors-only)  SCOPE=vendors ;;
    -h|--help)       sed -n '3,16p' "$0"; exit 0 ;;
    *)               echo "Unknown option: $arg  (try --help)"; exit 2 ;;
  esac
done

# --- 0. preflight -----------------------------------------------------------
step "0/4  Preflight"
command -v node >/dev/null 2>&1 || { say_err "node not found on PATH"; exit 1; }
[ -d node_modules ] || { say_err "node_modules missing — run: npm install"; exit 1; }
say_ok "node $(node -v)"

HAVE_HERDR=1
if command -v herdr >/dev/null 2>&1; then
  say_ok "herdr present"
  if [ "${HERDR_ENV:-}" = "1" ]; then
    say_ok "HERDR_ENV=1 — pane control allowed"
  else
    say_warn "HERDR_ENV is not 1 — panes will not start (run from a herdr session)"
  fi
else
  HAVE_HERDR=0
  say_warn "herdr not found — backend only"
fi

# --- 1. Postgres ------------------------------------------------------------
# Debug_1 M13: this printed DATABASE_URL verbatim, including any password, into the
# terminal and into any captured log. Show the host/database only.
step "1/4  Postgres ($(pat_db_label))"
if [ "$SKIP_DB" = 1 ]; then
  say_warn "skipped by --skip-db-check — data routes will 500 until Postgres is up"
elif pat_db_check; then
  say_ok "core DB reachable and answering"
else
  say_err "core DB unreachable"
  printf '      You run Postgres by hand in this setup — start it, then re-run.\n'
  printf '      Careful: the cluster on :5433 belongs to E_os_v13, not Pat.\n'
  exit 1
fi

# --- 1b. development credentials ------------------------------------------
# Sessions are required (Debug_1 K1/K3), so every pane needs a PIN to sign in. The
# script provisions a DEV credential for each roster person that has none — explicitly,
# not implicitly: the origin is recorded as `dev-seed`, and PAT_PIN is exported only
# into the panes this script starts. On a real deployment, run scripts/set-credential.js
# per person instead and never set PAT_DEV_PIN.
PAT_DEV_PIN="${PAT_DEV_PIN:-patdev}"
step "1b/4 Provisioning development credentials (pin length ${#PAT_DEV_PIN})"
missing_creds=0
while IFS= read -r pname; do
  [ -n "$pname" ] || continue
  has="$(node -e '
    const path = require("path");
    const Database = require(path.join(process.cwd(), "node_modules", "better-sqlite3"));
    const db = new Database(process.env.PAT_DB || path.join(process.cwd(), "pat.db"));
    const row = db.prepare("SELECT credential_hash FROM persons WHERE lower(name) = lower(?)").get(process.argv[1]);
    process.stdout.write(row && row.credential_hash ? "yes" : "no");
  ' "$pname" 2>/dev/null)" || has="no"
  if [ "$has" != "yes" ]; then
    PAT_PIN="$PAT_DEV_PIN" node scripts/set-credential.js --name "$pname" --dev >/dev/null 2>&1 &&
      missing_creds=$((missing_creds + 1)) ||
      say_err "could not provision a credential for $pname"
  fi
done < <(pat_roster all | sed -E 's/.*--name "([^"]+)".*/\1/')
if [ "$missing_creds" -gt 0 ]; then
  say_ok "provisioned $missing_creds development credential(s) — set real PINs with scripts/set-credential.js"
else
  say_ok "every roster person already has a credential"
fi
export PAT_PIN="$PAT_DEV_PIN"

# --- 1c. operator account scopes -----------------------------------------
# An account named `admin` is not a superuser by construction: the kernel has no
# wildcard role, by design (Debug_1 K3/"system is not a wildcard"). Since migration
# 024 the operator's permissions are DECLARED in the database (role_scopes), so the
# People & Permissions screen can show them, change them and audit them — the kernel
# logs them at boot and the screen reports them as "role" grants.
#
# KERNEL_SCOPE_GRANTS is no longer set here: it stays supported as a deployment
# bootstrap for a database that predates 024, and the screen reports those grants
# separately so they are never mistaken for a declaration made in the product.
if node -e '
  const path = require("path");
  const Database = require(path.join(process.cwd(), "node_modules", "better-sqlite3"));
  const db = new Database(process.env.PAT_DB || path.join(process.cwd(), "pat.db"));
  process.exit(db.prepare("SELECT 1 FROM persons WHERE lower(name) = ?").get("admin") ? 0 : 1);
' 2>/dev/null; then
  say_ok "operator account 'admin' present — permissions declared in the product (People & Permissions)"
fi

# --- 2. clear stale CLI processes (makes start idempotent) ------------------
step "2/4  Clearing stale Pat CLI processes ($SCOPE)"
stale="$(pat_cli_pids "$SCOPE")"
if [ -n "$stale" ]; then
  stale_n=$(printf '%s\n' "$stale" | wc -l | tr -d ' ')
  printf '%s\n' "$stale" | xargs kill -TERM 2>/dev/null
  sleep 1
  leftover="$(pat_cli_pids "$SCOPE")"
  if [ -n "$leftover" ]; then
    printf '%s\n' "$leftover" | xargs kill -9 2>/dev/null
    sleep 0.5
  fi
  say_ok "cleared $stale_n stale process(es)"
else
  say_ok "none running"
fi

# --- 3. backend -------------------------------------------------------------
step "3/4  Backend on :$PAT_PORT"
existing="$(pat_port_pids)"
if [ -n "$existing" ]; then
  if pat_http_ok; then
    say_ok "already running (pid $(printf '%s' "$existing" | tr '\n' ' ')) and responding"
  else
    say_err "port $PAT_PORT is held by pid $(printf '%s' "$existing" | tr '\n' ' ') but nothing answers"
    printf '      Run scripts/stop.sh to clear it, then start again.\n'
    exit 1
  fi
else
  : > "$PAT_LOG"
  nohup node server.js > "$PAT_LOG" 2>&1 &
  backend_pid=$!
  if pat_wait_http 20; then
    say_ok "started (pid $backend_pid) — log $PAT_LOG"
  else
    say_err "backend did not answer within 20s"
    say_info "last log lines:"
    tail -n 8 "$PAT_LOG" 2>/dev/null | sed 's/^/        /'
    exit 1
  fi
fi

# --- 4. panes ---------------------------------------------------------------
step "4/4  Panes ($SCOPE)"
if [ "$HAVE_HERDR" = 0 ]; then
  say_warn "skipped — herdr unavailable"
elif [ "${HERDR_ENV:-}" != "1" ]; then
  say_warn "skipped — HERDR_ENV is not 1"
else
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
    if [ -n "$foreign" ] && [ "$FORCE" != 1 ]; then
      # A skip, not a failure: the final Verify counts the mismatch and fails the run.
      say_warn "$label — pane $pane is running '$foreign'; refusing to type over it (use --force)"
      continue
    fi
    [ -n "$foreign" ] && say_warn "$label — taking over pane $pane from '$foreign' (--force)"

    if herdr pane run "$pane" "$cmd" >/dev/null 2>&1; then
      say_ok "$label → $pane"
    else
      say_err "$label — pane run failed on $pane"
    fi
  done < <(pat_roster "$SCOPE")
  sleep 2
fi

# --- verify ------------------------------------------------------------------
step "Verify"
pat_http_ok && say_ok "backend answering at $PAT_URL" || say_err "backend not answering"

if [ "$HAVE_HERDR" = 1 ] && [ "${HERDR_ENV:-}" = "1" ]; then
  running=$(pat_cli_pids "$SCOPE" | wc -l | tr -d ' ')
  expected=$(pat_roster "$SCOPE" | wc -l | tr -d ' ')
  if [ "$running" -ge "$expected" ]; then
    say_ok "CLI processes: $running/$expected"
  else
    say_err "CLI processes: $running/$expected"
  fi
fi

echo
if [ "$PAT_FAILURES" -eq 0 ]; then
  echo "✅ Pat is up — dashboard $PAT_URL"
  exit 0
fi
echo "⚠️  Up with $PAT_FAILURES problem(s) — see ✗ above"
exit 1
