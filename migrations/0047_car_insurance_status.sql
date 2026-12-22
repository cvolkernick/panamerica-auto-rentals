-- Car-level insurance status (FE-181): coverage status and coverage type, both nullable.
--
-- cars.insurance_status   NULL (not set yet), 'active', 'pending', or 'inactive' (shown as "Uninsured").
-- cars.insurance_type     NULL (not set yet), 'liability_only' ("Liability Only"), or
--                         'full_coverage' ("Liability & Collision").
--
-- Additive only: two nullable TEXT columns, no row changes, no backfill. Every existing car stays
-- NULL / NULL. Apply once with wrangler d1 execute --remote --file, after a D1 backup and Time Travel bookmark.
-- Readers and writers fall back cleanly before 0047 (insurance reads as null; setting a non-null value
-- answers 409 migration_pending).
--
-- Rollback: deploy the previous build first, then
--   ALTER TABLE cars DROP COLUMN insurance_status;
--   ALTER TABLE cars DROP COLUMN insurance_type;
-- or restore the pre-migration D1 Time Travel bookmark.
ALTER TABLE cars ADD COLUMN insurance_status TEXT CHECK (insurance_status IS NULL OR insurance_status IN ('active', 'pending', 'inactive'));
ALTER TABLE cars ADD COLUMN insurance_type TEXT CHECK (insurance_type IS NULL OR insurance_type IN ('liability_only', 'full_coverage'));
