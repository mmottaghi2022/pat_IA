-- ============================================================================
-- 013_mail.sql — the local mail server (catch-all) and the report authority.
--
-- One mailbox. Every message lands here; nobody gets a per-workstation address.
-- Personal addresses are the identity, and the WORKSTATION comes from inside the
-- message — Pat resolves:
--
--   sender address  → persons.email     → who is speaking
--   "Workstation:"  → work_centers.code → what they are speaking about
--   org chart       → who may report on that station, and who validates it
--
-- Nothing is trusted because it arrived by mail: a report is a CLAIM until an
-- authorised validator accepts it, and only then does it become a booking.
-- ============================================================================

-- --- identity: a person has an address -------------------------------------
-- `persons` is created by server.js initDb, not by a migration, so a bare DB
-- (tests, a fresh pat.db before the server runs) does not have it yet. Create it
-- with the same shape first; IF NOT EXISTS makes this a no-op afterwards.
CREATE TABLE IF NOT EXISTS persons (
  person_id      TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  role           TEXT,
  public_key     TEXT,
  key_algorithm  TEXT DEFAULT 'ed25519',
  key_status     TEXT NOT NULL DEFAULT 'active' CHECK (key_status IN ('active','revoked','expired')),
  created_at     TEXT DEFAULT (datetime('now'))
);

ALTER TABLE persons ADD COLUMN email TEXT;
CREATE INDEX IF NOT EXISTS idx_persons_email ON persons(email);

-- --- who may report on / validate which station ---------------------------
CREATE TABLE IF NOT EXISTS work_center_authority (
  work_center_code TEXT NOT NULL REFERENCES work_centers(code),
  person_name      TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('reporter','validator')),
  created_by       TEXT,
  created_at       TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (work_center_code, person_name, kind)
);

-- --- the mailbox ----------------------------------------------------------
CREATE TABLE IF NOT EXISTS mail_messages (
  message_id     TEXT PRIMARY KEY,
  rfc_message_id TEXT,                        -- Message-ID header when present
  from_addr      TEXT NOT NULL,
  from_name      TEXT,
  to_addr        TEXT,
  subject        TEXT,
  received_at    TEXT DEFAULT (datetime('now')),
  raw            TEXT NOT NULL,               -- full MIME, kept as evidence
  body_text      TEXT,
  attachment_count INTEGER NOT NULL DEFAULT 0,
  size_bytes     INTEGER NOT NULL DEFAULT 0,
  seen           INTEGER NOT NULL DEFAULT 0,  -- IMAP \Seen
  processed      INTEGER NOT NULL DEFAULT 0,  -- intake has looked at it
  classification TEXT                          -- production_report | document | other | unknown_sender
);

CREATE INDEX IF NOT EXISTS idx_mail_received ON mail_messages(received_at DESC);
CREATE INDEX IF NOT EXISTS idx_mail_processed ON mail_messages(processed);

CREATE TABLE IF NOT EXISTS mail_attachments (
  attachment_id TEXT PRIMARY KEY,
  message_id    TEXT NOT NULL REFERENCES mail_messages(message_id) ON DELETE RESTRICT,
  filename      TEXT NOT NULL,
  mime_type     TEXT,
  size_bytes    INTEGER NOT NULL,
  content       BLOB NOT NULL,
  sha256        TEXT NOT NULL,
  document_id   TEXT REFERENCES documents(document_id) ON DELETE RESTRICT,
  created_at    TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_mail_attachments ON mail_attachments(message_id);

-- --- a parsed production report, awaiting a validator ---------------------
CREATE TABLE IF NOT EXISTS mail_reports (
  report_id       TEXT PRIMARY KEY,
  message_id      TEXT NOT NULL REFERENCES mail_messages(message_id) ON DELETE RESTRICT,
  work_center_code TEXT NOT NULL REFERENCES work_centers(code),
  report_date     TEXT NOT NULL,
  work_order_ref  TEXT,
  item_ref        TEXT,
  units_produced  TEXT,
  units_scrapped  TEXT,
  machine_minutes TEXT,
  labor_minutes   TEXT,
  operator        TEXT,
  sender_addr     TEXT,
  sender_name     TEXT,
  sender_role     TEXT,
  status          TEXT NOT NULL DEFAULT 'pending_validation'
                    CHECK (status IN ('pending_validation','validated','rejected')),
  validator       TEXT,
  validation_note TEXT,
  validated_at    TEXT,
  booking_id      TEXT,
  work_order_id   TEXT,
  warnings        TEXT DEFAULT '[]',
  created_at      TEXT DEFAULT (datetime('now')),
  UNIQUE (message_id)
);

CREATE INDEX IF NOT EXISTS idx_mail_reports_status ON mail_reports(status, report_date);
CREATE INDEX IF NOT EXISTS idx_mail_reports_wc ON mail_reports(work_center_code, report_date);
