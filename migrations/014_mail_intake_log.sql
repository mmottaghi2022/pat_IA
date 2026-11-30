-- ============================================================================
-- 014_mail_intake_log.sql — what Pat decided about each message.
--
-- Kept in its own migration because it was added after 013 had already run
-- somewhere: appending to an applied migration silently skips existing databases.
--
-- A refusal is evidence too. "Sam claimed 999 units and was turned away" is a
-- control working, and a control that leaves no trace cannot be audited.
-- ============================================================================
-- A refusal is evidence too. "Sam claimed 999 units and was turned away" is a
-- control working, and a control that leaves no trace cannot be audited.
CREATE TABLE IF NOT EXISTS mail_intake_log (
  log_id        TEXT PRIMARY KEY,
  message_id    TEXT NOT NULL REFERENCES mail_messages(message_id) ON DELETE RESTRICT,
  decision      TEXT NOT NULL,
  detail        TEXT,
  sender_addr   TEXT,
  sender_name   TEXT,
  created_at    TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_mail_intake_log ON mail_intake_log(created_at DESC);
