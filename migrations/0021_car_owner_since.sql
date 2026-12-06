-- Owner-scoped ledger reset (Chris 2026-12-06: a car's ledger resets when it changes owner;
-- Grok 12/6: owner views only). Numbered 0021 because 0020 is reserved for FE-25 (manager
-- expense submit). The held car_blocks / service-days migration moves to 0022 or later.
--
-- Additive only: one nullable column. NULL (every existing row) means "no owner change
-- recorded", so owner views keep using the car's ledger start exactly as before. The admin
-- car PATCH sets it to the change date (Eastern) when cars.owner_id changes. Only owner-facing
-- reads use it (start = later of ledger_start_date and owner_since); admin, manager, team and
-- balance paths keep reading ledger_start_date only, so no manager share, balance, or admin
-- history changes. Code reads the column defensively, so it works before and after this
-- migration (before it, an owner change is refused with 409 migration_pending).
--
-- Before apply (production): fresh `d1 export` backup, a D1 Time Travel bookmark, and a
-- read-only check that the column does not already exist:
--   SELECT COUNT(*) FROM pragma_table_info('cars') WHERE name = 'owner_since';
-- Stop if that returns 1. Apply with wrangler d1 execute, never from a deploy step.
-- Rollback: ALTER TABLE cars DROP COLUMN owner_since;

ALTER TABLE cars ADD COLUMN owner_since TEXT CHECK (
  owner_since IS NULL
  OR owner_since GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
);
