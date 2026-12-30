-- Maintenance estimate approval chain (migration 0052).
-- Additive only: new versioned approval rounds table, maintenance_item_id column on
-- expense_request_entries, and an AFTER INSERT trigger that atomically links manager
-- expense requests to their maintenance item in maintenance_links.
-- Legacy 0042 tables (owner_maintenance_approvals, owner_maintenance_approval_events,
-- portal_settings) and existing rows are left untouched as read-only historical records.
--
-- Before apply (production):
--   1. Full d1 export backup + D1 Time Travel bookmark (record both).
--   2. Read-only check:
--      SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'maintenance_approval_rounds';
--      Stop unless 0.
--   3. Apply by hand with: wrangler d1 execute panamerica-portal --remote --file migrations/0052_maintenance_approval_chain.sql
--   4. Verify with sqlite_master and PRAGMA table_info(expense_request_entries).
--   5. Record post-migration bookmark.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS maintenance_approval_rounds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES maintenance_items (id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  estimate_cents INTEGER NOT NULL CHECK (estimate_cents BETWEEN 0 AND 5000000),
  owner_id INTEGER NOT NULL REFERENCES owners (id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (
    status IN ('pending_owner', 'pending_admin', 'approved', 'declined', 'superseded')
  ),
  submitted_by INTEGER NOT NULL REFERENCES owners (id) ON DELETE RESTRICT,
  owner_decided_by INTEGER REFERENCES owners (id) ON DELETE RESTRICT,
  owner_decided_at TEXT,
  admin_decided_by INTEGER REFERENCES owners (id) ON DELETE RESTRICT,
  admin_decided_at TEXT,
  decline_reason TEXT,
  unplanned INTEGER NOT NULL DEFAULT 0 CHECK (unplanned IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (item_id, revision),
  CHECK (
    status <> 'declined'
    OR (decline_reason IS NOT NULL AND length(trim(decline_reason)) BETWEEN 1 AND 500)
  ),
  CHECK (
    unplanned = 1
    OR estimate_cents <= 30000
    OR status NOT IN ('pending_admin', 'approved')
    OR owner_decided_at IS NOT NULL
  )
);

CREATE INDEX IF NOT EXISTS idx_maint_approval_rounds_status
  ON maintenance_approval_rounds (status, item_id);

CREATE INDEX IF NOT EXISTS idx_maint_approval_rounds_item
  ON maintenance_approval_rounds (item_id, revision DESC);

ALTER TABLE expense_request_entries
  ADD COLUMN maintenance_item_id INTEGER REFERENCES maintenance_items (id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS idx_expense_request_entries_maint_item
  ON expense_request_entries (maintenance_item_id)
  WHERE maintenance_item_id IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS trg_expense_entry_maint_link
AFTER INSERT ON expense_request_entries
WHEN NEW.maintenance_item_id IS NOT NULL
BEGIN
  INSERT INTO maintenance_links (
    item_id, car_id, link_type, target_id, document_kind, snapshot_cents, snapshot_date, created_by
  )
  SELECT
    NEW.maintenance_item_id,
    NEW.car_id,
    'expense_request_entry',
    NEW.id,
    'receipt',
    NEW.amount_cents,
    NEW.entry_date,
    r.submitted_by_account_id
  FROM expense_requests r
  WHERE r.id = NEW.request_id AND r.source = 'manager';
END;
