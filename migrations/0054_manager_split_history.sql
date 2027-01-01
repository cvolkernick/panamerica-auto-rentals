-- Manager split history for the team connector.
--
-- Splits are already a dated history, not a single column: manager_share_rates
-- (migration 0008) stores share_bps and effective_from. Accrual already picks the
-- rate in effect on each trip's start date, so this file does not seed a new table
-- and does not rewrite any existing rate. Existing December 2026 (and every other
-- past) share stays exactly as it is.
--
-- Additive columns on manager_share_rates:
--   note   optional free text recorded with a team-token split write
--   actor  optional caller label (X-Agent-Name) for a team-token split write
-- Existing rows keep NULL note and actor. Reads fall back to created_by.
--
-- team_write_log.action gains 'manager_split.create'. A split is not one car, so
-- car_id may be NULL for that action. SQLite cannot widen a CHECK in place, so the
-- table is rebuilt with the same columns, the same rows (ids kept) and the same
-- two indexes, exactly like 0053. Nothing references team_write_log, so the drop
-- is safe.
--
-- Requires 0053. Apply once with wrangler d1 execute --file, after a D1 Time Travel
-- bookmark, before the deploy that writes these rows. Until it is applied,
-- POST /api/portal/team/managers/:id/splits answers 409 migration_pending and
-- writes nothing. GET still works from the 0008 columns.
--
-- Do not apply this from a deploy step.
-- Do not run this against production as part of the implementation PR.
--
-- Rollback (only if no manager_split.create row exists, and note/actor are unused):
--   rebuild team_write_log from 0053's definition with the same INSERT ... SELECT;
--   SQLite cannot drop a column on every runtime, so leave note and actor in place
--   or rebuild manager_share_rates from 0008's definition.

PRAGMA foreign_keys = ON;

ALTER TABLE manager_share_rates ADD COLUMN note TEXT CHECK (
  note IS NULL OR (length(note) BETWEEN 1 AND 500)
);
ALTER TABLE manager_share_rates ADD COLUMN actor TEXT CHECK (
  actor IS NULL OR (length(actor) BETWEEN 1 AND 80)
);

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
      'business_expense.update',
      'manager_split.create'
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
    OR action = 'manager_split.create'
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
