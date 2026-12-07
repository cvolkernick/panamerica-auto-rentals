-- Marketplace, slice 2 (revised for Chris 2026-12-07 3:27 AM ET): each owner sets their own public display name on
-- their portal Account page. That exact string is what shows on their Marketplace cards. No admin approval, no admin
-- mapping. Replaces the earlier (never applied) 0026_owner_partner_slug. Spec: SPEC.md section 5.1.
-- Numbered 0026: 0020 is reserved for FE-25, 0022 and 0023 are car history, 0024 is held for the car_blocks migration,
-- 0025 is the Make Me Sell tables (applied to production 2026-12-07). Nothing else uses 0026.
--
-- NOT applied by this PR. It is applied by hand in a Grok-ordered window. Additive only; no existing column is read
-- differently, and every existing owner keeps NULL in public_display_name (the code then shows the safe default,
-- first name plus last initial, never the full legal name).
--
--   owners.public_display_name   the name the owner chose, trimmed, 2-40 characters. NULL = use the default. Validated
--                                by lib/portal/public-name.ts on the server and in the browser (no emails, phone
--                                numbers or web addresses; the Marketplace blocklist applies).
--   owners.public_slug           a random, stable anchor ('o' + 10 hex) used for links such as /partners/#o1a2b3c4d5e.
--                                It never changes when the name changes and carries no owner id. Backfilled below for
--                                existing owners; the code assigns one lazily to owners created later, at the first
--                                name save or publish.
--   owner_public_name_events     append-only log of every change: owner, actor, role, old value, new value, time.
--                                UPDATE and DELETE abort (same pattern as car_sale_listing_events).
--
-- The only write to existing rows is the public_slug backfill (new column, new value). Nothing else is touched.
--
-- Code reads all of this defensively: before this file is applied the owner panel says publishing is not open yet, the
-- Account page hides the name field, the public endpoint returns an empty list, and unticking plus every other Make Me
-- Sell write keep working.
--
-- Before apply (production): fresh `d1 export` backup, a D1 Time Travel bookmark, and a read-only check:
--   SELECT COUNT(*) FROM pragma_table_info('owners') WHERE name IN ('public_display_name','public_slug');
--   SELECT COUNT(*) FROM sqlite_master WHERE name = 'owner_public_name_events';
-- Stop if either returns anything but 0. Apply with `wrangler d1 execute --file`, never from a deploy step.
-- Rollback (nothing else depends on it):
--   DROP TRIGGER IF EXISTS trg_opne_update; DROP TRIGGER IF EXISTS trg_opne_delete;
--   DROP TABLE IF EXISTS owner_public_name_events;
--   DROP INDEX IF EXISTS idx_owners_public_slug;
--   ALTER TABLE owners DROP COLUMN public_slug; ALTER TABLE owners DROP COLUMN public_display_name;
-- (Time Travel restore to the pre-apply bookmark also works.)

ALTER TABLE owners ADD COLUMN public_display_name TEXT;
ALTER TABLE owners ADD COLUMN public_slug TEXT;

UPDATE owners SET public_slug = 'o' || lower(hex(randomblob(5))) WHERE public_slug IS NULL;

CREATE UNIQUE INDEX idx_owners_public_slug ON owners (public_slug) WHERE public_slug IS NOT NULL;

CREATE TABLE owner_public_name_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES owners (id),
  actor_id INTEGER NOT NULL,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('owner', 'admin')),
  old_name TEXT,
  new_name TEXT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_opne_owner ON owner_public_name_events (owner_id, id);

CREATE TRIGGER trg_opne_update BEFORE UPDATE ON owner_public_name_events
BEGIN
  SELECT RAISE(ABORT, 'owner_public_name_events is append-only');
END;

CREATE TRIGGER trg_opne_delete BEFORE DELETE ON owner_public_name_events
BEGIN
  SELECT RAISE(ABORT, 'owner_public_name_events is append-only');
END;
