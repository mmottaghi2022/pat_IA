-- ============================================================================
-- 018_sessions.sql — identity you can actually prove.
--
-- Debug_1 K3: the role was looked up server-side, but from a name the CALLER
-- supplied, and a title string ("Accountant") minted a role on demand. Knowing a
-- seeded person's name was therefore equivalent to being them.
--
-- A session is now the only way to act. It requires a credential (a PIN hashed with
-- scrypt, per-person salt), it expires, it can be revoked, and the identity it
-- carries is the one the kernel resolves — the request body can no longer name
-- anybody.
--
-- Credentials are per person and nullable: a person without one cannot log in, which
-- is the correct default for a seeded demo roster. `scripts/set-credential.js` sets
-- one; `scripts/start.sh` provisions development credentials explicitly (not
-- implicitly) so the local demo keeps working.
-- ============================================================================

ALTER TABLE persons ADD COLUMN credential_hash TEXT;   -- scrypt$<salt-hex>$<hash-hex>
ALTER TABLE persons ADD COLUMN credential_updated_at TEXT;

CREATE TABLE IF NOT EXISTS sessions (
  session_id    TEXT PRIMARY KEY,
  person_name   TEXT NOT NULL,
  role          TEXT,
  issued_at     TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at    TEXT NOT NULL,
  revoked_at    TEXT,
  source_ip     TEXT,
  user_agent    TEXT,
  -- How the credential was obtained. `pin` is the only production path today;
  -- `dev-seed` marks a credential provisioned by the start script, so a session
  -- created from it is distinguishable in the audit trail.
  origin        TEXT NOT NULL DEFAULT 'pin' CHECK (origin IN ('pin','dev-seed'))
);

CREATE INDEX IF NOT EXISTS idx_sessions_person ON sessions(person_name, expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);

-- Failed logins are recorded, not just refused: a brute-force attempt on a local
-- PIN is exactly the kind of event an operator needs to be able to see afterwards.
CREATE TABLE IF NOT EXISTS auth_events (
  event_id    TEXT PRIMARY KEY,
  person_name TEXT,
  event       TEXT NOT NULL,          -- login_ok | login_failed | logout | session_rejected
  reason      TEXT,
  source_ip   TEXT,
  created_at  TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_auth_events_time ON auth_events(created_at DESC);
