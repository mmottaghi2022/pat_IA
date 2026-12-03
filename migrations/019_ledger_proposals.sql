-- ============================================================================
-- 019_ledger_proposals.sql — a posting the assistant can propose, never perform.
--
-- Debug_1 H1: `record_invoice` and `record_payment` wrote `status = 'posted'` straight
-- into the ledger with nothing but a role check, while the README said "the assistant
-- cannot post". The role check was real; the approval was not. A model that can post has
-- an approval gate that exists only in prose.
--
-- A posting now has two halves:
--   propose  — the assistant (or a person) records the operation it wants
--   approve  — a named human, in their own session, releases exactly those values
--
-- The approved operation is executed once. Idempotency is not a flag here: the posting
-- carries `source_ref = proposal_id`, and `(source_ref, event_type)` is unique in the
-- ledger (wave 3a), so a second execution is refused by the database.
-- ============================================================================

CREATE TABLE IF NOT EXISTS ledger_proposals (
  proposal_id     TEXT PRIMARY KEY,
  operation       TEXT NOT NULL,              -- the operation object, verbatim
  operation_type  TEXT NOT NULL,              -- duplicated for querying
  summary         TEXT,                       -- one line a human can check
  proposed_by     TEXT NOT NULL,              -- session identity of the proposer
  proposed_role   TEXT,                       -- role at proposal time (audit)
  status          TEXT NOT NULL DEFAULT 'proposed'
                    CHECK (status IN ('proposed','approved','rejected','posted','failed')),
  approved_by     TEXT,                       -- session identity of the approver
  decision_note   TEXT,
  decided_at      TEXT,
  posted_at       TEXT,
  ledger_event_ids TEXT DEFAULT '[]',         -- what the approval actually produced
  error           TEXT,
  created_at      TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ledger_proposals_status ON ledger_proposals(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_proposals_proposer ON ledger_proposals(proposed_by);
