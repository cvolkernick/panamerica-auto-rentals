-- FE-25 manager expense requests. Additive only: two nullable-or-defaulted columns and
-- three indexes. No existing row is rewritten, and nothing is dropped.
--
-- expense_requests already allows source = 'manager' (0016). A declined manager request is
-- stored as status 'rejected' (the 0016 check has no 'declined' value; the entry decision
-- column from 0017 is 'declined'). Resubmits are unlimited, so resubmit_of is indexed and
-- not unique.
--
-- An approval inserts one manager_reimbursements row with request_id set. The unique partial
-- index makes a second approval unable to insert a second payout row. billing_suggested is
-- 1 only when the manager offered an owner/internal suggestion. The admin's choice, written
-- into billing at approval, is the one that posts.
--
-- Apply once, by hand, after a backup and a D1 Time Travel bookmark. Do not apply this from
-- a deploy step or against production as part of the implementation pull request. Until it
-- is applied, the new manager and admin expense-request routes answer 409 migration_pending
-- and every existing page keeps working.

PRAGMA foreign_keys = ON;

ALTER TABLE manager_reimbursements
  ADD COLUMN request_id INTEGER REFERENCES expense_requests (id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX idx_manager_reimbursements_request
  ON manager_reimbursements (request_id)
  WHERE request_id IS NOT NULL;

CREATE INDEX idx_expense_requests_resubmit
  ON expense_requests (resubmit_of)
  WHERE resubmit_of IS NOT NULL;

CREATE INDEX idx_expense_requests_manager
  ON expense_requests (submitted_by_account_id, id)
  WHERE source = 'manager';

ALTER TABLE expense_request_entries
  ADD COLUMN billing_suggested INTEGER NOT NULL DEFAULT 0 CHECK (billing_suggested IN (0, 1));
