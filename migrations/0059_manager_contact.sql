-- Optional contact on a manager row that has no portal login.
--
-- Additive only: nullable columns on managers. No table rebuild, no existing row rewrite.
--   managers.contact_email   optional contact email. Not a login, not an invite, not linked
--                            to owners. NULL = no email saved.
--   managers.contact_phone   optional contact phone, E.164. NULL = no phone saved.
--
-- The team create route stores these when the caller sends them. Admin create still makes
-- a login account and does not write these columns.
--
-- NOT applied by this PR. Apply later by hand with wrangler d1 execute, never from a deploy
-- step. Until it is applied, POST /managers that includes email or phone answers
-- 409 migration_pending and writes nothing. A name-only create does not need these columns.
--
-- Rollback:
--   ALTER TABLE managers DROP COLUMN contact_phone;
--   ALTER TABLE managers DROP COLUMN contact_email;

ALTER TABLE managers ADD COLUMN contact_email TEXT;
ALTER TABLE managers ADD COLUMN contact_phone TEXT;
