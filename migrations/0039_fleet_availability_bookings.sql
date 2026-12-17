-- Public fleet availability from platform booking emails (Turo, Wheelbase).
--
-- One row per platform reservation, keyed by (source, external_id), written only by the team ingest route
-- POST /api/portal/team/fleet-availability/emails (lib/portal/fleet-availability-sync.ts). It is completely
-- separate from trips, owner earnings and payouts: nothing in the money code reads it, and it holds no money.
--
-- No renter data: no names, emails, phone numbers, prices or message text. Only the fleet slug (data/fleet.ts),
-- the platform, the platform's reservation id, the inclusive calendar dates, booked/cancelled, and which email
-- (Gmail message id + received time) last changed the row. A row is only replaced by an email received later
-- than the one that wrote it, so out-of-order emails cannot undo a newer change or cancellation.
--
-- Additive only: one new table and one index. Nothing existing is touched. Until this is applied,
-- GET /api/public/fleet-availability skips the table (trips + maintenance only) and the ingest route answers
-- 409 migration_pending.
--
-- Apply once, by hand, after a backup and a D1 Time Travel bookmark (Chris/Grok migration gate). Do not apply it
-- from a deploy step. Rollback: DROP TABLE fleet_availability_bookings;

CREATE TABLE fleet_availability_bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fleet_slug TEXT NOT NULL CHECK (length(fleet_slug) BETWEEN 1 AND 64),
  source TEXT NOT NULL CHECK (source IN ('turo', 'wheelbase')),
  external_id TEXT NOT NULL CHECK (length(external_id) BETWEEN 1 AND 64),
  start_date TEXT CHECK (start_date IS NULL OR start_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  end_date TEXT CHECK (end_date IS NULL OR end_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  status TEXT NOT NULL CHECK (status IN ('booked', 'cancelled')),
  source_message_id TEXT NOT NULL CHECK (length(source_message_id) BETWEEN 1 AND 200),
  source_received_at TEXT NOT NULL,
  ingested_by TEXT CHECK (ingested_by IS NULL OR length(ingested_by) BETWEEN 1 AND 80),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (status = 'cancelled' OR (start_date IS NOT NULL AND end_date IS NOT NULL AND end_date >= start_date)),
  UNIQUE (source, external_id)
);

CREATE INDEX idx_fleet_availability_bookings_slug
  ON fleet_availability_bookings (fleet_slug, status, end_date);
