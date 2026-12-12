-- Admin business financials: the business's own operating expenses and its own revenue.
--
--   business_expenses   money the business spends and keeps on its own books: not reimbursed, not passed on to
--                       an owner, not paid by a manager (for example a shop vacuum for cleaning cars).
--   business_revenues   money the business earns and keeps that the portal does not already figure: not paid out
--                       to an owner, client or manager (for example a partner setup fee). Management fees on
--                       portal trips are NOT stored here; the admin page rolls them up from the statements.
--
-- Admin-only. Read and written through /api/portal/admin/business-financials* behind the admin session gate.
-- Owner, manager, statement, reconcile, team connector and payout code never selects from these tables.
--
-- amount_cents is a positive whole number of cents. entry_date is YYYY-MM-DD (Eastern calendar day).
-- created_by / updated_by are the admin account (owners.id) that wrote the row.
--
-- Additive: two new tables, no existing table or row changes. Apply once with wrangler d1 execute --remote --file,
-- after a D1 Time Travel bookmark, before the deploy that reads it. Until it is applied the routes answer
-- 409 migration_pending.
--
-- Rollback (nothing else references these tables):
--   DROP TABLE business_revenues; DROP TABLE business_expenses;
-- or restore the pre-migration D1 Time Travel bookmark.

CREATE TABLE IF NOT EXISTS business_expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  category TEXT NOT NULL CHECK (length(trim(category)) BETWEEN 1 AND 60),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 100000000),
  entry_date TEXT NOT NULL CHECK (entry_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  created_by INTEGER REFERENCES owners(id) ON DELETE SET NULL,
  updated_by INTEGER REFERENCES owners(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_business_expenses_date ON business_expenses (entry_date, id);

CREATE TABLE IF NOT EXISTS business_revenues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  category TEXT NOT NULL CHECK (length(trim(category)) BETWEEN 1 AND 60),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 100000000),
  entry_date TEXT NOT NULL CHECK (entry_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  created_by INTEGER REFERENCES owners(id) ON DELETE SET NULL,
  updated_by INTEGER REFERENCES owners(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_business_revenues_date ON business_revenues (entry_date, id);
