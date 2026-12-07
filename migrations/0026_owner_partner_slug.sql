-- Marketplace, slice 2: which Partners-page entry an owner is (Grok order 2026-12-07 2:26 AM ET). Spec:
-- /workspace/specs/panamerica-make-me-sell/SPEC.md section 5.1. Numbered 0026: 0020 is reserved for FE-25, 0022 and
-- 0023 are car history, 0024 is held for the car_blocks migration, 0025 is the Make Me Sell tables (applied to
-- production 2026-12-07). Re-checked against main and the open PRs when this was written: nothing uses 0026.
--
-- Additive only: one nullable column on owners and a partial unique index. Every existing row stays NULL, so
-- nothing changes for anyone until an admin sets a slug. NOT applied by this PR. It is applied by hand in a
-- Grok-ordered window.
--
--   owners.partner_slug   the `slug` of an entry in `fleetPartners` (lib/site.ts), for example 'vivek'. NULL = this
--                         owner has no Partners-page entry. Set only by an admin (POST
--                         /api/portal/admin/owners/:id/partner), never by the owner. The code validates the value
--                         against `fleetPartners`, so a typo can never publish; the column itself is free text because
--                         the list of partners lives in code, not in the database.
--
-- Why it exists: a public Marketplace card says "Listed by <partner short name>", linked to that partner's entry on
-- /partners/. An owner without an entry cannot publish (the owner API answers 400, the checkbox is disabled) and the
-- public endpoint never returns that owner's ads even if a row says published. Unique so one Partners entry maps to
-- one owner account.
--
-- Code reads the column defensively: before this file is applied the owner panel shows "Publishing needs a Partners
-- page entry" and nobody can tick the box, the public endpoint returns an empty list, and unticking and every other
-- Make Me Sell write keep working. Nothing else reads the column.
--
-- Before apply (production): fresh `d1 export` backup, a D1 Time Travel bookmark, and a read-only check:
--   SELECT COUNT(*) FROM pragma_table_info('owners') WHERE name = 'partner_slug';
-- Stop if that returns anything but 0. Apply with `wrangler d1 execute --file`, never from a deploy step.
-- Rollback (nothing else depends on it):
--   DROP INDEX IF EXISTS idx_owners_partner_slug;
--   ALTER TABLE owners DROP COLUMN partner_slug;
-- (Time Travel restore to the pre-apply bookmark also works.)

ALTER TABLE owners ADD COLUMN partner_slug TEXT;

CREATE UNIQUE INDEX idx_owners_partner_slug ON owners (partner_slug) WHERE partner_slug IS NOT NULL;
