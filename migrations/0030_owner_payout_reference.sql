-- Owner payout reference (the X Money transaction id) and a write-log action for it.
-- Used by POST /api/portal/team/owners/:id/payouts (the payout-token route).
--
--   payouts.reference   TEXT, nullable. Legacy and admin-entered payouts keep NULL. 1 to 256 characters.
--   idx_payouts_reference   UNIQUE where reference IS NOT NULL: one payout per transaction id, enforced by D1
--                           itself, so a retried call can never book the same transfer twice.
--   team_write_log.action   gains 'owner_payout.create'. SQLite cannot widen a CHECK in place, so the table is
--                           rebuilt with the same columns, the same rows (ids kept), and the same two indexes.
--                           Nothing references team_write_log, so the drop is safe.
--
-- Additive for data: no payout row, no log row and no existing column changes. Apply once with
-- wrangler d1 execute --file, after a D1 Time Travel bookmark, before the deploy that reads it.
-- Until it is applied, the new team routes answer 409 migration_pending on the POST.
--
-- Rollback (only if nothing has used the new action or column):
--   DROP INDEX idx_payouts_reference; ALTER TABLE payouts DROP COLUMN reference;
--   and rebuild team_write_log from 0007's definition.

PRAGMA foreign_keys = ON;

ALTER TABLE payouts ADD COLUMN reference TEXT
  CHECK (reference IS NULL OR length(reference) BETWEEN 1 AND 256);

CREATE UNIQUE INDEX idx_payouts_reference ON payouts (reference) WHERE reference IS NOT NULL;

CREATE TABLE team_write_log_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  agent_name TEXT NOT NULL CHECK (length(agent_name) BETWEEN 1 AND 80),
  action TEXT NOT NULL CHECK (
    action IN (
      'car.update',
      'expense.create',
      'expense.update',
      'expense.delete',
      'income.create',
      'income.update',
      'income.delete',
      'owner_payout.create'
    )
  ),
  car_id INTEGER NOT NULL,
  entity_id INTEGER NOT NULL,
  before_json TEXT,
  after_json TEXT,
  FOREIGN KEY (car_id) REFERENCES cars (id) ON DELETE RESTRICT
);

INSERT INTO team_write_log_new (id, created_at, agent_name, action, car_id, entity_id, before_json, after_json)
SELECT id, created_at, agent_name, action, car_id, entity_id, before_json, after_json FROM team_write_log;

DROP TABLE team_write_log;
ALTER TABLE team_write_log_new RENAME TO team_write_log;

CREATE INDEX idx_team_write_log_car ON team_write_log (car_id, id);
CREATE INDEX idx_team_write_log_entity ON team_write_log (action, entity_id);
