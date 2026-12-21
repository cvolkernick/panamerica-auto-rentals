-- Car photos (FE-155). Additive only: one new table. Nothing is backfilled and no existing row changes.
--
-- A car photo uploaded from the admin car page or the team connector (PUT .../cars/:id/photo). The bytes live in the
-- same private storage as receipts (the RECEIPTS bucket / Drive adapter) under a backend-neutral key
-- car-photos/<uuid>, but the metadata lives here, NOT in expense_files, so the nightly receipt archive and orphan
-- sweep (which only read expense_files) never see or remove a car photo.
--
-- One row per car: a replace updates the row (version + 1) and then deletes the previous object.
-- No REFERENCES clause: a hard-deleted car leaves an unreferenced row that is never served (every route checks the
-- car exists first).
--
-- Apply once, by hand, after a full D1 export and a D1 Time Travel bookmark (wrangler d1 execute --remote --file).
-- Before it is applied every page and route keeps working exactly as before: portal cars show their static
-- fleet-page photo, and only a photo upload answers 503 car_photos_unavailable migration_pending.
--
-- Rollback:
--   DROP TABLE IF EXISTS car_photos;

CREATE TABLE IF NOT EXISTS car_photos (
  car_id INTEGER PRIMARY KEY,
  -- Random object key inside the receipt storage (car-photos/<uuid>). Changes on every upload.
  object_key TEXT NOT NULL UNIQUE CHECK (length(object_key) BETWEEN 10 AND 120),
  -- Cleaned display name only. Never used in a path.
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  -- The type found by looking at the file's first bytes, not the type the browser claimed.
  content_type TEXT NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 1 AND 5242880),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  -- Starts at 1 and goes up by one on every replace. Used as the cache-busting ?v= on the photo URL.
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  uploaded_by INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
