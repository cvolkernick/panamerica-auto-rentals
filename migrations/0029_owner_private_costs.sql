-- FE-81: owner-entered private car costs ("My costs").
--
-- Each row belongs to the owner account that entered it (owner_id) and one car (car_id). Only that owner
-- reads or writes it, through /api/portal/cars/:id/my-costs. Admin, manager, statement, reconcile, split,
-- fee and company report code never selects from this table. The rows stay with the owner who entered
-- them: a car transfer does not move them, so a new owner never sees them.
--
-- amount_cents is a positive integer. frequency is once, monthly or yearly. end_date is the last day
-- the entry still counts (inclusive); NULL means it keeps counting through today. A one-time entry has
-- no end date. replaces_id links a row to the row it replaced when the owner changed a recurring
-- amount (the old row is ended the day before the new one starts, so history stays accurate).
CREATE TABLE IF NOT EXISTS owner_private_costs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  car_id INTEGER NOT NULL REFERENCES cars(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  category TEXT CHECK (category IS NULL OR category IN ('insurance', 'loan', 'other')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 100000000),
  start_date TEXT NOT NULL CHECK (start_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  frequency TEXT NOT NULL CHECK (frequency IN ('once', 'monthly', 'yearly')),
  end_date TEXT CHECK (
    end_date IS NULL OR (end_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND end_date >= start_date)
  ),
  replaces_id INTEGER REFERENCES owner_private_costs(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (frequency <> 'once' OR end_date IS NULL)
);

CREATE INDEX IF NOT EXISTS idx_owner_private_costs_owner_car ON owner_private_costs (owner_id, car_id, start_date);
