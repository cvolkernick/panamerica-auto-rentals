-- Portal account phone and SMS consent (owners, managers, admins share the owners login table).
-- Additive only: nullable columns on owners. No table rebuild, no existing row rewrite.
--
--   owners.phone                   E.164, US default +1. NULL = no number saved.
--   owners.sms_opt_in              0/1. NULL or 0 = not opted in. Default off.
--   owners.sms_opt_in_at           when the account last opted in, ISO-8601 UTC.
--   owners.sms_opt_out_at          when the account last opted out, ISO-8601 UTC.
--   owners.sms_consent_version     consent text version recorded at opt-in.
--   owners.sms_consent_source      always 'portal' for a self-service opt-in.
--
-- Changing the phone number (or clearing it) sets sms_opt_in to 0. Consent is never implied
-- by saving a phone number.
--
-- NOT applied by this PR. Apply later by hand with wrangler d1 execute, never from a deploy step.
-- Before apply (production): fresh `d1 export` backup, a D1 Time Travel bookmark, and a read-only check:
--   SELECT COUNT(*) FROM pragma_table_info('owners') WHERE name IN
--     ('phone','sms_opt_in','sms_opt_in_at','sms_opt_out_at','sms_consent_version','sms_consent_source');
-- Stop if that returns anything but 0.
-- Rollback:
--   ALTER TABLE owners DROP COLUMN sms_consent_source;
--   ALTER TABLE owners DROP COLUMN sms_consent_version;
--   ALTER TABLE owners DROP COLUMN sms_opt_out_at;
--   ALTER TABLE owners DROP COLUMN sms_opt_in_at;
--   ALTER TABLE owners DROP COLUMN sms_opt_in;
--   ALTER TABLE owners DROP COLUMN phone;

ALTER TABLE owners ADD COLUMN phone TEXT;
ALTER TABLE owners ADD COLUMN sms_opt_in INTEGER CHECK (sms_opt_in IS NULL OR sms_opt_in IN (0, 1));
ALTER TABLE owners ADD COLUMN sms_opt_in_at TEXT;
ALTER TABLE owners ADD COLUMN sms_opt_out_at TEXT;
ALTER TABLE owners ADD COLUMN sms_consent_version TEXT;
ALTER TABLE owners ADD COLUMN sms_consent_source TEXT;
