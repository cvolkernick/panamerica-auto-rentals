-- Maintenance backlog (per car), append-only audit, and optional links to existing money records.
-- Slice S1 of the maintenance spec (Rev 2, 2026-12-12). Additive only: three new tables, their
-- indexes, and guard triggers. No existing table, column, or row is changed. No money table is
-- touched. Linking never approves, posts, or pays.
--
-- maintenance_items            one backlog row per piece of work, always on exactly one car.
-- maintenance_item_events      one append-only row per mutation (the audit log; not team_write_log).
-- maintenance_links            optional pointers at an expense, a request line, or a manager
--                              reimbursement. No foreign key to those tables, same precedent as
--                              expense_request_entries.expense_id: an admin may later delete the
--                              money row. The link keeps snapshot_cents and snapshot_date.
--
-- Categories are not a SQL CHECK so the taxonomy can change without a migration. Priority, rental
-- impact, status, source, link type, and document kind are fixed here.
--
-- Numbered 0036: 0035_trip_extras.sql is the previous migration. 0020 and 0024 stay unused.
--
-- Before apply (production): fresh `d1 export` backup, a D1 Time Travel bookmark, and a read-only
-- check that these tables are not already there:
--   SELECT COUNT(*) AS n FROM sqlite_master
--   WHERE name IN ('maintenance_items', 'maintenance_item_events', 'maintenance_links');
-- Stop if that returns anything but 0. Apply with wrangler d1 execute --remote --file, by hand,
-- after Grok's go. Never from a deploy step, CI, or this PR.
--
-- Rollback (Grok's go; loses the audit trail and the links; money tables are not touched):
-- drop the triggers first (they refuse DELETE), then the tables:
--   DROP TRIGGER trg_maintenance_events_update;
--   DROP TRIGGER trg_maintenance_events_delete;
--   DROP TRIGGER trg_maintenance_links_update;
--   DROP TRIGGER trg_maintenance_links_delete;
--   DROP TRIGGER trg_maintenance_links_car;
--   DROP TRIGGER trg_maintenance_items_delete;
--   DROP TRIGGER trg_maintenance_items_car;
--   DROP TABLE maintenance_item_events;
--   DROP TABLE maintenance_links;
--   DROP TABLE maintenance_items;
-- Code rolled back without dropping the tables keeps working: the extra tables are unused.
-- Routes answer migration_pending only when the tables are absent.

PRAGMA foreign_keys = ON;

CREATE TABLE maintenance_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  car_id INTEGER NOT NULL,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  description TEXT CHECK (description IS NULL OR length(description) <= 1000),
  -- Validated in lib/portal/maintenance.ts, not here, so the category list can change without a migration.
  category TEXT NOT NULL CHECK (length(category) BETWEEN 1 AND 40),
  priority TEXT NOT NULL DEFAULT 'p2' CHECK (priority IN ('p0', 'p1', 'p2', 'p3')),
  rental_impact TEXT NOT NULL DEFAULT 'none' CHECK (rental_impact IN ('none', 'rent_with_caution', 'do_not_rent')),
  status TEXT NOT NULL DEFAULT 'reported' CHECK (
    status IN ('reported', 'assigned', 'quoted', 'in_progress', 'completed', 'blocked', 'canceled')
  ),
  assigned_manager_id INTEGER,
  blocked_reason TEXT CHECK (blocked_reason IS NULL OR length(blocked_reason) BETWEEN 1 AND 200),
  due_date TEXT CHECK (due_date IS NULL OR due_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  scheduled_date TEXT CHECK (
    scheduled_date IS NULL OR scheduled_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  vendor TEXT CHECK (vendor IS NULL OR length(vendor) BETWEEN 1 AND 120),
  estimate_cents INTEGER CHECK (estimate_cents IS NULL OR (estimate_cents >= 0 AND estimate_cents <= 5000000)),
  actual_cents INTEGER CHECK (actual_cents IS NULL OR (actual_cents >= 0 AND actual_cents <= 5000000)),
  odometer_mi INTEGER CHECK (odometer_mi IS NULL OR (odometer_mi >= 0 AND odometer_mi <= 2000000)),
  completed_date TEXT CHECK (
    completed_date IS NULL OR completed_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  resolution_note TEXT CHECK (resolution_note IS NULL OR length(resolution_note) BETWEEN 1 AND 500),
  source TEXT NOT NULL CHECK (source IN ('admin', 'manager', 'connector')),
  agent_name TEXT CHECK (agent_name IS NULL OR length(agent_name) BETWEEN 1 AND 80),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_by INTEGER NOT NULL,
  updated_by INTEGER NOT NULL,
  CHECK (status <> 'assigned' OR assigned_manager_id IS NOT NULL),
  CHECK (status <> 'quoted' OR estimate_cents IS NOT NULL),
  CHECK (status <> 'blocked' OR blocked_reason IS NOT NULL),
  CHECK (status <> 'completed' OR completed_date IS NOT NULL),
  CHECK (status <> 'canceled' OR resolution_note IS NOT NULL),
  CHECK (source <> 'connector' OR agent_name IS NOT NULL),
  FOREIGN KEY (car_id) REFERENCES cars (id) ON DELETE RESTRICT,
  FOREIGN KEY (assigned_manager_id) REFERENCES managers (id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by) REFERENCES owners (id) ON DELETE RESTRICT,
  FOREIGN KEY (updated_by) REFERENCES owners (id) ON DELETE RESTRICT
);

-- (car_id, status) also covers car_id lookups. (assigned_manager_id, status) covers the assignee.
CREATE INDEX idx_maintenance_items_car_status ON maintenance_items (car_id, status);
CREATE INDEX idx_maintenance_items_status_priority_due ON maintenance_items (status, priority, due_date);
CREATE INDEX idx_maintenance_items_assignee_status ON maintenance_items (assigned_manager_id, status);

CREATE TABLE maintenance_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL,
  car_id INTEGER NOT NULL,
  link_type TEXT NOT NULL CHECK (link_type IN ('expense', 'expense_request_entry', 'manager_reimbursement')),
  -- No foreign key to the money table. Deleting that row must keep working; readers then show missing.
  target_id INTEGER NOT NULL CHECK (target_id > 0),
  document_kind TEXT NOT NULL DEFAULT 'other' CHECK (document_kind IN ('quote', 'invoice', 'receipt', 'other')),
  snapshot_cents INTEGER NOT NULL CHECK (snapshot_cents >= 0 AND snapshot_cents <= 5000000),
  snapshot_date TEXT NOT NULL CHECK (snapshot_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_by INTEGER NOT NULL,
  unlinked_at TEXT,
  unlinked_by INTEGER,
  CHECK ((unlinked_at IS NULL) = (unlinked_by IS NULL)),
  FOREIGN KEY (item_id) REFERENCES maintenance_items (id) ON DELETE RESTRICT,
  FOREIGN KEY (car_id) REFERENCES cars (id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by) REFERENCES owners (id) ON DELETE RESTRICT,
  FOREIGN KEY (unlinked_by) REFERENCES owners (id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX idx_maintenance_links_active
  ON maintenance_links (item_id, link_type, target_id)
  WHERE unlinked_at IS NULL;
CREATE INDEX idx_maintenance_links_target
  ON maintenance_links (link_type, target_id)
  WHERE unlinked_at IS NULL;
CREATE INDEX idx_maintenance_links_item ON maintenance_links (item_id);

CREATE TABLE maintenance_item_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL,
  car_id INTEGER NOT NULL,
  at TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('admin', 'manager', 'connector')),
  actor_user_id INTEGER NOT NULL,
  actor_manager_id INTEGER,
  agent_name TEXT CHECK (agent_name IS NULL OR length(agent_name) BETWEEN 1 AND 80),
  token_scope TEXT CHECK (token_scope IS NULL OR length(token_scope) BETWEEN 1 AND 40),
  action TEXT NOT NULL CHECK (action IN ('create', 'update', 'status', 'assign', 'note', 'link', 'unlink', 'reopen')),
  from_status TEXT CHECK (
    from_status IS NULL OR from_status IN (
      'reported', 'assigned', 'quoted', 'in_progress', 'completed', 'blocked', 'canceled'
    )
  ),
  to_status TEXT CHECK (
    to_status IS NULL OR to_status IN (
      'reported', 'assigned', 'quoted', 'in_progress', 'completed', 'blocked', 'canceled'
    )
  ),
  changes TEXT CHECK (changes IS NULL OR (json_valid(changes) AND length(changes) <= 16000)),
  note_text TEXT CHECK (note_text IS NULL OR length(note_text) BETWEEN 1 AND 1000),
  link_id INTEGER,
  CHECK (
    (action = 'create' AND from_status IS NULL AND to_status IS NOT NULL)
    OR (action IN ('status', 'reopen') AND from_status IS NOT NULL AND to_status IS NOT NULL AND from_status <> to_status)
    OR (action NOT IN ('create', 'status', 'reopen') AND from_status IS NULL AND to_status IS NULL)
  ),
  CHECK (action <> 'reopen' OR (from_status IN ('completed', 'canceled') AND to_status = 'reported')),
  CHECK (
    (action = 'note' AND note_text IS NOT NULL)
    OR (action <> 'note' AND note_text IS NULL)
  ),
  CHECK (
    (action IN ('link', 'unlink') AND link_id IS NOT NULL)
    OR (action NOT IN ('link', 'unlink') AND link_id IS NULL)
  ),
  CHECK (action NOT IN ('update', 'assign') OR changes IS NOT NULL),
  CHECK (actor_type <> 'connector' OR agent_name IS NOT NULL),
  CHECK (
    (actor_type = 'manager' AND actor_manager_id IS NOT NULL)
    OR (actor_type <> 'manager' AND actor_manager_id IS NULL)
  ),
  FOREIGN KEY (item_id) REFERENCES maintenance_items (id) ON DELETE RESTRICT,
  FOREIGN KEY (car_id) REFERENCES cars (id) ON DELETE RESTRICT,
  FOREIGN KEY (actor_user_id) REFERENCES owners (id) ON DELETE RESTRICT,
  FOREIGN KEY (actor_manager_id) REFERENCES managers (id) ON DELETE RESTRICT,
  FOREIGN KEY (link_id) REFERENCES maintenance_links (id) ON DELETE RESTRICT
);

CREATE INDEX idx_maintenance_events_item ON maintenance_item_events (item_id, id);
CREATE INDEX idx_maintenance_events_car ON maintenance_item_events (car_id, id);

-- Items, events, and links are permanent. Cancel an item; unlink a link. Events are never rewritten.
CREATE TRIGGER trg_maintenance_items_delete BEFORE DELETE ON maintenance_items
BEGIN
  SELECT RAISE(ABORT, 'history_is_permanent');
END;

-- A backlog row stays on the car it was reported for. Reassignment of the car does not move the row.
CREATE TRIGGER trg_maintenance_items_car BEFORE UPDATE OF car_id ON maintenance_items
WHEN NEW.car_id IS NOT OLD.car_id
BEGIN
  SELECT RAISE(ABORT, 'history_is_permanent');
END;

CREATE TRIGGER trg_maintenance_events_update BEFORE UPDATE ON maintenance_item_events
BEGIN
  SELECT RAISE(ABORT, 'history_is_permanent');
END;

CREATE TRIGGER trg_maintenance_events_delete BEFORE DELETE ON maintenance_item_events
BEGIN
  SELECT RAISE(ABORT, 'history_is_permanent');
END;

CREATE TRIGGER trg_maintenance_links_delete BEFORE DELETE ON maintenance_links
BEGIN
  SELECT RAISE(ABORT, 'history_is_permanent');
END;

-- The only legal update sets unlinked_at and unlinked_by once. Every other column stays as inserted.
CREATE TRIGGER trg_maintenance_links_update BEFORE UPDATE ON maintenance_links
WHEN OLD.unlinked_at IS NOT NULL
  OR NEW.unlinked_at IS NULL
  OR NEW.unlinked_by IS NULL
  OR NEW.id IS NOT OLD.id
  OR NEW.item_id IS NOT OLD.item_id
  OR NEW.car_id IS NOT OLD.car_id
  OR NEW.link_type IS NOT OLD.link_type
  OR NEW.target_id IS NOT OLD.target_id
  OR NEW.document_kind IS NOT OLD.document_kind
  OR NEW.snapshot_cents IS NOT OLD.snapshot_cents
  OR NEW.snapshot_date IS NOT OLD.snapshot_date
  OR NEW.created_at IS NOT OLD.created_at
  OR NEW.created_by IS NOT OLD.created_by
BEGIN
  SELECT RAISE(ABORT, 'history_is_permanent');
END;

-- The link's car_id has to be the item's car. Code checks this too; the trigger is the backstop.
CREATE TRIGGER trg_maintenance_links_car BEFORE INSERT ON maintenance_links
WHEN NEW.car_id IS NOT (SELECT car_id FROM maintenance_items WHERE id = NEW.item_id)
BEGIN
  SELECT RAISE(ABORT, 'link_car_mismatch');
END;
