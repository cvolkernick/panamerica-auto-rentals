-- FE-134 receipt files on business operating expenses. Additive only: one nullable column and one partial index on
-- business_expenses (0033). Nothing is backfilled and no existing row changes.
--
-- Car (vehicle) ledger expenses already carry a receipt through expenses.file_id (0018). This gives business expenses
-- the same link to the same expense_files table, so they use the same private RECEIPTS bucket, the same type sniff and
-- 10 MB cap, the same cleanup, the same 90-day Drive archive, and the same auth-gated GET /api/portal/files/:id route,
-- which serves a business expense file to admins only.
--
-- file_id has no REFERENCES clause on purpose: SQLite refuses DROP COLUMN on a column used in a foreign key, and this
-- keeps the rollback to the two statements below. The code keeps the link honest: files are written only through
-- storeReceipt and removed only through releaseReceipt, and every "does anything still point at this file" check
-- (file route, cleanup, nightly orphan sweep and archive) reads the same receiptParentTables list.
--
-- Numbered 0040 so it does not collide with 0039_fleet_availability_bookings.sql (PR #142). It does not depend on it;
-- migration numbers only need to be unique (tests/portal/sale-listing.test.ts), not consecutive.
--
-- Apply once, by hand, after a full D1 export and a D1 Time Travel bookmark (wrangler d1 execute --remote --file).
-- Do not apply it from a deploy step. Order: (1) deploy the receipts-archive Worker from this commit or later (its
-- orphan sweep must know business_expenses holds files; the code is safe before 0040), (2) apply this file,
-- (3) deploy Pages. Before it is applied every page and route keeps working; only a request that carries a business
-- expense receipt answers 503 receipts_unavailable migration_pending and saves nothing.
--
-- Rollback:
--   DROP INDEX IF EXISTS idx_business_expenses_file;
--   ALTER TABLE business_expenses DROP COLUMN file_id;
-- Files that were attached only to business expenses then have no parent: nobody can open them and the nightly orphan
-- sweep deletes them after 24 hours. To keep them, restore the pre-migration Time Travel bookmark instead.

ALTER TABLE business_expenses ADD COLUMN file_id INTEGER;

CREATE INDEX idx_business_expenses_file ON business_expenses (file_id) WHERE file_id IS NOT NULL;
