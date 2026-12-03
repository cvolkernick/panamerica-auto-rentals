-- Optional purchase price for owner ROI (Chris, 2026-12-02).
-- Integer cents, matching every other portal amount. NULL means the owner has
-- not entered a price, and no ROI is shown. Zero and negative are rejected.
-- Existing rows stay NULL. No backfill.
-- Additive only. Code reads this column defensively, so the owner portal still
-- loads before this file is applied.
-- Do not apply it from a deploy step, and do not run it against production as
-- part of the implementation pull request.
--
-- Before apply (production): fresh `d1 export` backup, a D1 Time Travel bookmark,
-- and a read-only check that cars.purchase_price_cents does not already exist:
--   SELECT COUNT(*) FROM pragma_table_info('cars') WHERE name = 'purchase_price_cents';
-- Stop if that returns 1. Apply with wrangler d1 execute, never from a deploy step.
-- Rollback: ALTER TABLE cars DROP COLUMN purchase_price_cents;

ALTER TABLE cars ADD COLUMN purchase_price_cents INTEGER CHECK (
  purchase_price_cents IS NULL OR purchase_price_cents > 0
);
