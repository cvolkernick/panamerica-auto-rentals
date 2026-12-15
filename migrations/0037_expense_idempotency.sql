-- Idempotency for the admin "record expense for this item" write.
-- A repeated key returns the expense from the first attempt, so a retry after a failed
-- link cannot insert a second expense. The key row, the expense, and the maintenance
-- link are inserted in one D1 batch.
--
-- Apply once, by the operator, after Grok's go. Do not apply this from CI, from
-- npm run deploy, or from the pull request. Not applied remotely by this change.

PRAGMA foreign_keys = ON;

CREATE TABLE expense_idempotency (
  idempotency_key TEXT PRIMARY KEY CHECK (length(idempotency_key) BETWEEN 16 AND 80),
  expense_id INTEGER NOT NULL UNIQUE,
  car_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (expense_id) REFERENCES expenses (id) ON DELETE RESTRICT,
  FOREIGN KEY (car_id) REFERENCES cars (id) ON DELETE RESTRICT
);

CREATE INDEX idx_expense_idempotency_car ON expense_idempotency (car_id);
