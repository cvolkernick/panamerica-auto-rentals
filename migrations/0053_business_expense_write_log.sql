-- Team connector PATCH /business-expenses/:id writes one team_write_log row.
--
--   team_write_log.action   gains 'business_expense.update'.
--   team_write_log.car_id   stays nullable. A business expense has no car, so its log row
--                           carries car_id NULL and entity_id = the business_expenses id.
--                           The CHECK becomes: car_id is set, or the action is trip_import.*
--                           or business_expense.update. Every existing row keeps its car id.
--   SQLite cannot widen a CHECK in place, so the table is rebuilt with the same columns,
--   the same rows (ids kept) and the same two indexes, exactly like 0032. Nothing references
--   team_write_log, so the drop is safe.
--
-- Requires 0032 (trip_import actions and a nullable car_id). Additive for data: no log row or business
-- expense changes. Apply once with wrangler d1 execute --file, after a D1 Time Travel bookmark, before
-- the deploy that writes these rows. Until it is applied, PATCH /business-expenses/:id answers
-- 409 migration_pending and writes nothing. GET still works.
--
-- Do not apply this from a deploy step.
--
-- Rollback (only if no business_expense.update row exists): rebuild team_write_log from 0032's
-- definition with the same INSERT ... SELECT.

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
      'business_expense.update'
    )
  ),
  car_id INTEGER,
  entity_id INTEGER NOT NULL,
  before_json TEXT,
  after_json TEXT,
  CHECK (car_id IS NOT NULL OR action LIKE 'trip_import.%' OR action = 'business_expense.update'),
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
