-- Team connector manager setup writes one team_write_log row per change.
--
-- TABLE REBUILD (required): SQLite cannot widen team_write_log.action's CHECK in place.
--   team_write_log.action   gains 'manager.create', 'manager_assignment.create',
--                           and 'manager_assignment.end'.
--   team_write_log.car_id   stays nullable. A manager create is not one car, so that
--                           log row may carry car_id NULL. Assignment rows keep the car id.
--                           The CHECK becomes: car_id is set, or the action is trip_import.*,
--                           business_expense.update, or manager.create.
--   The table is rebuilt with the same columns, the same rows (ids kept) and the same two
--   indexes, exactly like 0054 and 0055. Nothing references team_write_log, so the drop is safe.
--
-- No existing action is a semantic match for creating a manager or for these assignment
-- writes, so the new values are required. managers, manager_share_rates,
-- car_manager_assignments, and money tables are unchanged.
--
-- Requires 0055. Numbered 0058: main's latest file is 0056, and open PR #203 already uses
-- 0057. Additive for data: no log row, manager, assignment, trip, payment, or payout changes.
-- Apply once with wrangler d1 execute --file, after a D1 Time Travel bookmark, before the
-- deploy that writes these rows. Until it is applied, POST /managers and the assignment
-- writes answer 409 migration_pending and write nothing. GET still works.
--
-- Do not apply this from a deploy step.
--
-- Rollback (only if no manager.create / manager_assignment.* row exists): rebuild
-- team_write_log from 0055's definition with the same INSERT ... SELECT.

PRAGMA foreign_keys = ON;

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
      'owner_payout.create',
      'trip_import.preview',
      'trip_import.row_match',
      'trip_import.row_skip',
      'trip_import.row_discard',
      'trip_import.commit',
      'trip_import.discard',
      'trip_import.review_dismiss',
      'business_expense.update',
      'maintenance.file_upload',
      'manager.create',
      'manager_assignment.create',
      'manager_assignment.end'
    )
  ),
  car_id INTEGER,
  entity_id INTEGER NOT NULL,
  before_json TEXT,
  after_json TEXT,
  CHECK (
    car_id IS NOT NULL
    OR action LIKE 'trip_import.%'
    OR action = 'business_expense.update'
    OR action = 'manager.create'
  ),
  FOREIGN KEY (car_id) REFERENCES cars (id) ON DELETE RESTRICT
);

INSERT INTO team_write_log_new (id, created_at, agent_name, action, car_id, entity_id, before_json, after_json)
SELECT id, created_at, agent_name, action, car_id, entity_id, before_json, after_json FROM team_write_log;

DROP TABLE team_write_log;
-- Rename without rewriting unrelated triggers. A later trigger (0052) names maintenance_links;
-- the default RENAME revalidates every trigger and fails on a database that has not applied 0036.
PRAGMA legacy_alter_table = ON;
ALTER TABLE team_write_log_new RENAME TO team_write_log;
PRAGMA legacy_alter_table = OFF;

CREATE INDEX idx_team_write_log_car ON team_write_log (car_id, id);
CREATE INDEX idx_team_write_log_entity ON team_write_log (action, entity_id);
