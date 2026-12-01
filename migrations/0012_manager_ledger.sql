-- Manager ledger: payouts to a manager, and reimbursements owed to that manager.
-- Additive only. This file creates two tables. It does not alter, drop, or
-- rewrite any existing table, and it inserts no rows.
--
-- One running balance per manager, in integer cents:
--   ending = opening + share accrued this month + approved reimbursements
--            - payouts this month
-- Opening is the prior month's ending. The first month opens at $0. Share
-- still comes from the company fee (manager_share_rates), not a stipend.
-- A payout is one amount; the note says whether it covered share,
-- a reimbursement, or both. Nothing here is rewritten when a trip is re-imported.
--
-- manager_reimbursements.status is the seam for FE-25 (manager upload and
-- admin approval). This page inserts only 'approved'. A later queue can insert
-- 'pending' and set 'approved' or 'declined'. Only 'approved' counts toward owed.
-- plate is optional. No receipt file, no bank, Zelle, routing, or guest data.
--
-- Apply later with wrangler d1 execute. Do not apply this from a deploy step.
-- Do not run this against production as part of the implementation PR.

PRAGMA foreign_keys = ON;

CREATE TABLE manager_payouts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  manager_id INTEGER NOT NULL,
  date TEXT NOT NULL CHECK (
    date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  note TEXT CHECK (note IS NULL OR length(note) <= 80),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_by INTEGER NOT NULL,
  FOREIGN KEY (manager_id) REFERENCES managers (id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by) REFERENCES owners (id) ON DELETE RESTRICT
);

CREATE INDEX idx_manager_payouts_manager_date ON manager_payouts (manager_id, date);

CREATE TABLE manager_reimbursements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  manager_id INTEGER NOT NULL,
  plate TEXT CHECK (plate IS NULL OR (length(plate) BETWEEN 1 AND 12)),
  date TEXT NOT NULL CHECK (
    date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  description TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 200),
  -- approved counts toward owed. pending and declined are the FE-25 seam.
  status TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('pending', 'approved', 'declined')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_by INTEGER NOT NULL,
  FOREIGN KEY (manager_id) REFERENCES managers (id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by) REFERENCES owners (id) ON DELETE RESTRICT
);

CREATE INDEX idx_manager_reimbursements_manager_date ON manager_reimbursements (manager_id, date, status);
