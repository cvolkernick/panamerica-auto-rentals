-- Per-line decisions on proposed expense batches (docs/team-connector.md, "Per-line approval").
-- Additive only: two new columns on expense_request_entries, then a one-time backfill so a batch
-- that was already decided under the 0016 code keeps its meaning. Nothing is dropped or rewritten
-- otherwise, and expense_requests.summary_hash is untouched (it never covered decisions), so a
-- batch proposed under the old code stays valid and its hash stays the same.
--   pending   no decision yet (the default, and what every line of an undecided batch is)
--   approved  an admin approved this line; the commit writes it
--   declined  an admin declined this line; the commit never writes it
-- The batch itself stays 'pending' until every line is decided, then becomes 'approved' (at least
-- one approved line) or 'rejected' (none).
-- Apply once with wrangler d1 execute --file BEFORE (or immediately before) the deploy that reads it.
-- Do not apply this from a deploy step or against production as part of the implementation PR.

ALTER TABLE expense_request_entries
  ADD COLUMN decision TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending', 'approved', 'declined'));

ALTER TABLE expense_request_entries ADD COLUMN decided_at TEXT;

-- Backfill: lines of a whole batch the 0016 code already approved (or already committed) or rejected.
-- Idempotent: it only touches lines still 'pending' whose batch is no longer pending, so it is safe
-- to run again if the old code decided a batch between this migration and the deploy.
UPDATE expense_request_entries
SET decision = 'approved',
    decided_at = (SELECT r.decided_at FROM expense_requests r WHERE r.id = expense_request_entries.request_id)
WHERE decision = 'pending'
  AND request_id IN (SELECT id FROM expense_requests WHERE source = 'agent' AND status IN ('approved', 'committed'));

UPDATE expense_request_entries
SET decision = 'declined',
    decided_at = (SELECT r.decided_at FROM expense_requests r WHERE r.id = expense_request_entries.request_id)
WHERE decision = 'pending'
  AND request_id IN (SELECT id FROM expense_requests WHERE source = 'agent' AND status = 'rejected');
