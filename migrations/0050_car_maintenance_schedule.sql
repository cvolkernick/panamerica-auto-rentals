-- Per-car service history and recurring maintenance intervals (issue #32).
-- Additive only: two new tables and their indexes. No existing table, column, or row changes.
-- Money tables, statements, payouts, and locked periods are not touched.
--
-- car_service_logs              one completed service row per car (date, type, mileage, cost, vendor, notes, receipt).
-- car_maintenance_intervals     one row per car and kind (oil, tires, brakes, inspection, registration)
--                               with next-due by date and/or miles.
--
-- Downtime stays on the existing car_blocks table (migration 0044). This file does not change car_blocks.
--
-- Numbered 0050: 0049_owner_level_payouts.sql is the previous migration.
--
-- Before apply (production): fresh `d1 export` backup, a D1 Time Travel bookmark, and a read-only
-- check that these tables are not already there:
--   SELECT COUNT(*) AS n FROM sqlite_master
--   WHERE name IN ('car_service_logs', 'car_maintenance_intervals');
-- Stop if that returns anything but 0. Apply with wrangler d1 execute --remote --file, by hand.
-- Never from a deploy step, CI, or this PR.
--
-- Before 0050 is applied, the per-car maintenance page still lists completed maintenance items,
-- maintenance expenses, and car_blocks. Logging a service row or saving an interval answers
-- 503 maintenance_schedule_unavailable migration_pending.
--
-- Rollback:
--   DROP TABLE IF EXISTS car_maintenance_intervals;
--   DROP TABLE IF EXISTS car_service_logs;

CREATE TABLE IF NOT EXISTS car_service_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  car_id INTEGER NOT NULL,
  service_date TEXT NOT NULL CHECK (service_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  service_type TEXT NOT NULL CHECK (service_type IN ('oil', 'tires', 'brakes', 'inspection', 'registration', 'other')),
  mileage INTEGER CHECK (mileage IS NULL OR (mileage >= 0 AND mileage <= 2000000)),
  cost_cents INTEGER CHECK (cost_cents IS NULL OR (cost_cents >= 0 AND cost_cents <= 5000000)),
  vendor TEXT CHECK (vendor IS NULL OR length(vendor) BETWEEN 1 AND 120),
  notes TEXT CHECK (notes IS NULL OR length(notes) BETWEEN 1 AND 500),
  receipt_url TEXT CHECK (receipt_url IS NULL OR length(receipt_url) BETWEEN 1 AND 500),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_by INTEGER NOT NULL,
  FOREIGN KEY (car_id) REFERENCES cars (id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by) REFERENCES owners (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_car_service_logs_car_date ON car_service_logs (car_id, service_date DESC, id DESC);

CREATE TABLE IF NOT EXISTS car_maintenance_intervals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  car_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('oil', 'tires', 'brakes', 'inspection', 'registration')),
  interval_miles INTEGER CHECK (interval_miles IS NULL OR (interval_miles > 0 AND interval_miles <= 200000)),
  interval_days INTEGER CHECK (interval_days IS NULL OR (interval_days > 0 AND interval_days <= 3650)),
  last_service_date TEXT CHECK (
    last_service_date IS NULL OR last_service_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  last_service_miles INTEGER CHECK (last_service_miles IS NULL OR (last_service_miles >= 0 AND last_service_miles <= 2000000)),
  next_due_date TEXT CHECK (
    next_due_date IS NULL OR next_due_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  next_due_miles INTEGER CHECK (next_due_miles IS NULL OR (next_due_miles >= 0 AND next_due_miles <= 2000000)),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_by INTEGER NOT NULL,
  UNIQUE (car_id, kind),
  CHECK (interval_miles IS NOT NULL OR interval_days IS NOT NULL),
  FOREIGN KEY (car_id) REFERENCES cars (id) ON DELETE RESTRICT,
  FOREIGN KEY (updated_by) REFERENCES owners (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_car_maintenance_intervals_car ON car_maintenance_intervals (car_id, kind);
