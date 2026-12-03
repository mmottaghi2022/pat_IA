-- ============================================================================
-- 020_proposal_self_approval.sql — record when an operator account released its own
-- proposal.
--
-- Debug_1 H1 made posting two halves and refused self-approval: nobody releases their
-- own request. The administrator account is the deliberate exception — it holds every
-- scope by explicit grant (KERNEL_SCOPE_GRANTS) and exists to operate the system.
--
-- An exception that is invisible is not a control, so the fact is recorded: an approval
-- by the proposer is flagged `self_approved = 1` and the approval note says so.
-- ============================================================================

ALTER TABLE ledger_proposals ADD COLUMN self_approved INTEGER NOT NULL DEFAULT 0;
