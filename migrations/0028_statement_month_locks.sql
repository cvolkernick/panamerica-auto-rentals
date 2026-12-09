-- Statement month locks (FE-76 PR 2): a month that was already paid stays at the amount actually paid.
-- Additive only. This file creates one table. It does not alter, drop, or rewrite any existing table, and it
-- inserts no rows. Locks are written only by the admin action POST /api/portal/admin/statement-locks
-- (dry run unless {"apply": true}), with the amount entered by an admin.
--
-- subject_kind 'manager': subject_id = managers.id, locked_cents = the manager's share for the month.
-- subject_kind 'car':     subject_id = cars.id,     locked_cents = the car's income minus management fee
--                          for the month (the owner side of that car's statement).
-- When the recomputed month differs from locked_cents, the month shows a "held at amount paid" line and the
-- next month gets the difference as an "adjustment for <month>" line. Totals across months do not change.
-- Why not car_closing_snapshots: those freeze a car's trips in a closed ownership window (0022 triggers) and
-- require a zero pool balance. A paid month must still accept re-imported payments; only its total is held.
--
-- Apply later with wrangler d1 execute. Do not apply this from a deploy step.
-- Do not run this against production as part of the implementation PR.

PRAGMA foreign_keys = ON;

CREATE TABLE statement_month_locks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('manager', 'car')),
  subject_id INTEGER NOT NULL CHECK (subject_id > 0),
  month TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  locked_cents INTEGER NOT NULL,
  note TEXT CHECK (note IS NULL OR length(note) <= 200),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_by INTEGER NOT NULL,
  UNIQUE (subject_kind, subject_id, month),
  FOREIGN KEY (created_by) REFERENCES owners (id) ON DELETE RESTRICT
);
