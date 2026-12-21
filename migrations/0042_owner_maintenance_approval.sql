-- Owner Maintenance Approval Workflow (V1).
-- 100% additive: three new tables, two indexes, and two append-only audit triggers.
-- No existing table, column, or row is changed. No money table is touched.
--
-- portal_settings                     generic key/value admin settings (e.g. maintenance owner
--                                     approval threshold in integer cents).
-- owner_maintenance_approvals         1:1 approval state per maintenance_items row when an estimate
--                                     exceeds the configured owner-approval threshold.
-- owner_maintenance_approval_events   append-only audit trail for approval requests, owner
--                                     approve/decline decisions, and admin payment confirmations.
--
-- Apply once, by hand, after a full D1 backup and Time Travel bookmark.
-- Never run from a deploy step, CI, or wrangler d1 migrations apply.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS portal_settings (
  key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 80),
  value_text TEXT NOT NULL CHECK (length(value_text) <= 2000),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_by INTEGER REFERENCES owners (id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS owner_maintenance_approvals (
  item_id INTEGER PRIMARY KEY,
  status TEXT NOT NULL CHECK (
    status IN ('pending_owner', 'owner_declined', 'pending_admin_payment', 'paid_ready')
  ),
  estimate_cents_at_request INTEGER NOT NULL CHECK (
    estimate_cents_at_request >= 0 AND estimate_cents_at_request <= 5000000
  ),
  threshold_cents_at_request INTEGER NOT NULL CHECK (
    threshold_cents_at_request >= 0 AND threshold_cents_at_request <= 5000000
  ),
  requested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  owner_approved_at TEXT,
  owner_approved_by INTEGER REFERENCES owners (id) ON DELETE RESTRICT,
  owner_declined_at TEXT,
  owner_declined_by INTEGER REFERENCES owners (id) ON DELETE RESTRICT,
  owner_decline_reason TEXT CHECK (
    owner_decline_reason IS NULL OR length(owner_decline_reason) BETWEEN 1 AND 500
  ),
  admin_payment_confirmed_at TEXT,
  admin_payment_confirmed_by INTEGER REFERENCES owners (id) ON DELETE RESTRICT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (status <> 'owner_declined' OR owner_decline_reason IS NOT NULL),
  CHECK (status <> 'pending_admin_payment' OR owner_approved_at IS NOT NULL),
  CHECK (status <> 'paid_ready' OR admin_payment_confirmed_at IS NOT NULL),
  FOREIGN KEY (item_id) REFERENCES maintenance_items (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_owner_maint_approvals_status
  ON owner_maintenance_approvals (status, item_id);

CREATE TABLE IF NOT EXISTS owner_maintenance_approval_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL,
  car_id INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (
    action IN ('requested', 'owner_approved', 'owner_declined', 'admin_payment_confirmed')
  ),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('owner', 'admin', 'manager', 'connector')),
  actor_user_id INTEGER NOT NULL,
  estimate_cents INTEGER CHECK (
    estimate_cents IS NULL OR (estimate_cents >= 0 AND estimate_cents <= 5000000)
  ),
  threshold_cents INTEGER CHECK (
    threshold_cents IS NULL OR (threshold_cents >= 0 AND threshold_cents <= 5000000)
  ),
  reason TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 500),
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (item_id) REFERENCES maintenance_items (id) ON DELETE RESTRICT,
  FOREIGN KEY (car_id) REFERENCES cars (id) ON DELETE RESTRICT,
  FOREIGN KEY (actor_user_id) REFERENCES owners (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_owner_maint_approval_events_item
  ON owner_maintenance_approval_events (item_id, id);

CREATE TRIGGER IF NOT EXISTS trg_owner_maint_approval_events_update
BEFORE UPDATE ON owner_maintenance_approval_events
BEGIN
  SELECT RAISE(ABORT, 'history_is_permanent');
END;

CREATE TRIGGER IF NOT EXISTS trg_owner_maint_approval_events_delete
BEFORE DELETE ON owner_maintenance_approval_events
BEGIN
  SELECT RAISE(ABORT, 'history_is_permanent');
END;
