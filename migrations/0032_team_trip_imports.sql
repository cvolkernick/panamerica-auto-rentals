-- Team trip imports (headless Trip Import for the team connector): write-log actions for it.
-- Used by POST /api/portal/team/imports* (full team token only, team-trip-imports.ts).
--
--   team_write_log.action   gains 'trip_import.preview', 'trip_import.row_match', 'trip_import.row_skip',
--                           'trip_import.row_discard', 'trip_import.commit' and 'trip_import.discard'.
--   team_write_log.car_id   becomes nullable. A trip import spans many cars (or none yet, before rows are
--                           matched), so its log rows carry car_id NULL and entity_id = the trip_imports id.
--                           A row match logs the matched car id. Every existing row keeps its car id.
--   SQLite cannot widen a CHECK or drop NOT NULL in place, so the table is rebuilt with the same columns,
--   the same rows (ids kept) and the same two indexes, exactly like 0030. Nothing references team_write_log,
--   so the drop is safe.
--
-- Additive for data: no log row, trip or import row changes. Apply once with wrangler d1 execute --file,
-- after a D1 Time Travel bookmark, before (or right after) the deploy that uses it. Until it is applied the
-- team import POST routes answer 409 migration_pending and write nothing; GET /imports/:id still works.
--
-- Rollback (only if no trip_import.* row and no NULL car_id row exists): rebuild team_write_log from 0030's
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
      'trip_import.discard'
    )
  ),
  car_id INTEGER,
  entity_id INTEGER NOT NULL,
  before_json TEXT,
  after_json TEXT,
  CHECK (car_id IS NOT NULL OR action LIKE 'trip_import.%'),
  FOREIGN KEY (car_id) REFERENCES cars (id) ON DELETE RESTRICT
);

INSERT INTO team_write_log_new (id, created_at, agent_name, action, car_id, entity_id, before_json, after_json)
SELECT id, created_at, agent_name, action, car_id, entity_id, before_json, after_json FROM team_write_log;

DROP TABLE team_write_log;
ALTER TABLE team_write_log_new RENAME TO team_write_log;

CREATE INDEX idx_team_write_log_car ON team_write_log (car_id, id);
CREATE INDEX idx_team_write_log_entity ON team_write_log (action, entity_id);
