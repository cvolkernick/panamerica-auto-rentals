-- Generalized expense requests (docs/team-connector.md, "Expense token and approval").
-- This PR only uses source = 'agent' (the create-only expense token). source = 'manager' is
-- reserved for a later manager-submit flow (FE-25): no manager routes, payables table, or
-- object-storage binding are added here.
-- An agent request stays pending until an admin approves it with a portal session. The token
-- can then commit exactly those stored entries once. No guest data, no token values here.
-- Apply once with wrangler d1 execute --file BEFORE the deploy that reads it. Do not apply this
-- from a deploy step or against production as part of the implementation PR.

PRAGMA foreign_keys = ON;

CREATE TABLE expense_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- Bumped on every status change. Commit and approve use it as an optimistic check.
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  source TEXT NOT NULL CHECK (source IN ('agent', 'manager')),
  -- Agent: the credential label (e.g. helm-team-token). Manager: null.
  submitted_by_label TEXT CHECK (submitted_by_label IS NULL OR length(submitted_by_label) BETWEEN 1 AND 80),
  -- Agent: the self-asserted X-Agent-Name (a label, never an authorization input). Manager: null.
  agent_name TEXT CHECK (agent_name IS NULL OR length(agent_name) BETWEEN 1 AND 80),
  -- Manager: the submitting account. Agent: null.
  submitted_by_account_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'approved', 'rejected', 'committed', 'expired', 'withdrawn')
  ),
  entry_count INTEGER NOT NULL CHECK (entry_count BETWEEN 1 AND 20),
  total_cents INTEGER NOT NULL CHECK (total_cents > 0),
  -- SHA-256 (hex) of the canonical entry list. Approval and commit must both present it.
  summary_hash TEXT NOT NULL CHECK (length(summary_hash) = 64),
  -- Agent requests stop working at this instant (ISO). Null is allowed for a later manager flow.
  expires_at TEXT,
  decided_by INTEGER,
  decided_at TEXT,
  decline_reason TEXT CHECK (decline_reason IS NULL OR length(decline_reason) <= 500),
  resubmit_of INTEGER,
  committed_at TEXT,
  -- Set by the one commit that wins; guards the expense inserts in the same D1 batch.
  commit_nonce TEXT,
  FOREIGN KEY (submitted_by_account_id) REFERENCES owners (id) ON DELETE RESTRICT,
  FOREIGN KEY (decided_by) REFERENCES owners (id) ON DELETE RESTRICT,
  FOREIGN KEY (resubmit_of) REFERENCES expense_requests (id) ON DELETE RESTRICT,
  CHECK (
    (
      source = 'agent'
      AND submitted_by_label IS NOT NULL
      AND agent_name IS NOT NULL
      AND expires_at IS NOT NULL
      AND submitted_by_account_id IS NULL
    )
    OR
    (
      source = 'manager'
      AND submitted_by_account_id IS NOT NULL
      AND submitted_by_label IS NULL
      AND agent_name IS NULL
    )
  )
);

CREATE INDEX idx_expense_requests_source_status ON expense_requests (source, status, id);

CREATE TABLE expense_request_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 1),
  car_id INTEGER NOT NULL,
  entry_date TEXT NOT NULL CHECK (
    entry_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  category TEXT NOT NULL CHECK (
    category IN ('maintenance', 'cleaning', 'tolls', 'insurance', 'fuel', 'registration', 'parking', 'supplies', 'other')
  ),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 5000000),
  note TEXT CHECK (note IS NULL OR length(note) <= 200),
  -- Reserved for a later receipt upload. This PR never writes it and has no object-storage binding.
  file_key TEXT CHECK (file_key IS NULL OR length(file_key) <= 200),
  billing TEXT NOT NULL DEFAULT 'owner' CHECK (billing IN ('owner', 'internal')),
  -- Filled by the commit. No foreign key: an admin may later delete the expense.
  expense_id INTEGER,
  UNIQUE (request_id, position),
  FOREIGN KEY (request_id) REFERENCES expense_requests (id) ON DELETE CASCADE,
  FOREIGN KEY (car_id) REFERENCES cars (id) ON DELETE RESTRICT
);

CREATE INDEX idx_expense_request_entries_request ON expense_request_entries (request_id, position);
