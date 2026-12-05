-- Team connector expense batches (docs/team-connector.md, "Expense token and approval").
-- A create-only expense token (PORTAL_TEAM_EXPENSE_TOKEN) can only PROPOSE a batch of expense
-- entries. The batch stays pending until an admin approves it with a portal session. The token
-- can then commit exactly those stored entries once. No guest data, no token values here.
-- Apply once with wrangler d1 execute --file BEFORE the deploy that reads it. Do not apply this
-- from a deploy step or against production as part of the implementation PR.

PRAGMA foreign_keys = ON;

CREATE TABLE team_expense_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- Self-asserted X-Agent-Name of the proposer. A label, never an authorization input.
  agent_name TEXT NOT NULL CHECK (length(agent_name) BETWEEN 1 AND 80),
  -- Which credential proposed it. Fixed label for the expense token.
  source TEXT NOT NULL CHECK (source = 'helm-team-token'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'committed')),
  entry_count INTEGER NOT NULL CHECK (entry_count BETWEEN 1 AND 20),
  total_cents INTEGER NOT NULL CHECK (total_cents > 0),
  -- SHA-256 (hex) of the canonical entry list. Approval and commit must both present it.
  summary_hash TEXT NOT NULL CHECK (length(summary_hash) = 64),
  -- Pending and approved batches stop working at this instant (ISO, same format as created_at).
  expires_at TEXT NOT NULL,
  -- Admin owner (portal session) who approved or rejected.
  decided_by INTEGER,
  decided_at TEXT,
  committed_at TEXT,
  -- Random value set by the one commit that wins; guards the expense inserts in the same D1 batch.
  commit_nonce TEXT,
  FOREIGN KEY (decided_by) REFERENCES owners (id) ON DELETE RESTRICT
);

CREATE INDEX idx_team_expense_batches_status ON team_expense_batches (status, id);

CREATE TABLE team_expense_batch_entries (
  batch_id INTEGER NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 1),
  car_id INTEGER NOT NULL,
  entry_date TEXT NOT NULL CHECK (entry_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  category TEXT NOT NULL CHECK (
    category IN ('maintenance', 'cleaning', 'tolls', 'insurance', 'fuel', 'registration', 'parking', 'supplies', 'other')
  ),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 5000000),
  note TEXT CHECK (note IS NULL OR length(note) <= 200),
  -- Filled by the commit. No foreign key: an admin may later delete the expense.
  expense_id INTEGER,
  PRIMARY KEY (batch_id, position),
  FOREIGN KEY (batch_id) REFERENCES team_expense_batches (id) ON DELETE CASCADE
);
