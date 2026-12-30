-- Per-car external telemetry/device integrations (FE-216, DIMO pilot).
-- Additive only: one new table and index. No existing table, column, or row changes.
--
-- car_integrations: links a portal car to an external provider device/token (e.g. provider='dimo',
-- external_id='131908'). Both enabled and owner_location default to 0 (off).
--
-- Numbered 0051: 0050_car_maintenance_schedule.sql is the previous migration.
--
-- Before apply (production): fresh d1 export backup, a D1 Time Travel bookmark, and a read-only
-- check that car_integrations is not already there:
--   SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'car_integrations';
-- Stop if that returns anything but 0. Apply with wrangler d1 execute --remote --file, by hand.
--
-- Rollback:
--   DROP TABLE IF EXISTS car_integrations;

CREATE TABLE IF NOT EXISTS car_integrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  car_id INTEGER NOT NULL,
  provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 64),
  external_id TEXT NOT NULL CHECK (length(external_id) BETWEEN 1 AND 128),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  owner_location INTEGER NOT NULL DEFAULT 0 CHECK (owner_location IN (0, 1)),
  settings_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (provider, external_id),
  FOREIGN KEY (car_id) REFERENCES cars (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_car_integrations_car_provider
  ON car_integrations (car_id, provider);
