-- Renter charges backfill TEMPLATE (migration 0031). Commit only this template; the filled-in file holds renter
-- names and booking ids, so it lives OUTSIDE the repo and is applied out-of-band after Grok's gate:
--
--   1. Fill a copy outside the repo (never commit it).
--   2. Run the CHECK block below first (read-only) and confirm each booking resolves to exactly one car.
--   3. Apply with: wrangler d1 execute panamerica-portal --remote --file <filled copy>   (Phase B only, after a
--      D1 Time Travel bookmark, from a checkout dir).
--
-- The car is resolved from the imported trip with that booking id, so no car id or plate is typed by hand.
-- Re-running is safe: each charge insert is skipped when a charge with the same platform, booking, created_by
-- and description already exists, and each attempt insert when that attempt (charge, time, label) exists.
-- status is written as the API would derive it from the attempts (see lib/portal/renter-charges.ts):
-- paid when successes cover amount + tax, failed when the latest attempt failed, else open.

-- CHECK (read-only): each row must show exactly one car.
-- SELECT external_trip_id, car_id, start_date, end_date FROM trips
--  WHERE platform = 'wheelbase' AND external_trip_id IN ('<BOOKING_ID_1>', '<BOOKING_ID_2>');

INSERT INTO renter_charges (renter, platform, booking_id, car_id, type, description, amount_cents, tax_cents, status,
                            evidence_json, created_by)
SELECT '<RENTER NAME>', 'wheelbase', '<BOOKING_ID_1>',
       (SELECT car_id FROM trips WHERE platform = 'wheelbase' AND external_trip_id = '<BOOKING_ID_1>'),
       'toll', '<DESCRIPTION>', <AMOUNT_CENTS>, <TAX_CENTS>, '<paid|open|failed>',
       -- SunPass transaction ids go in the evidence under the top-level key "sunpass_txn_id": digits-only text,
       -- 1 to 24 digits, or a list of those. Any other key with 13-19 digits is refused by the API (not by SQL).
       json('<EVIDENCE JSON OBJECT: tolls [{date,time,plaza,amountCents}], sunpass_txn_id "<DIGITS>" or ["<DIGITS>"], screenshots []>'),
       '<BACKFILL LABEL, e.g. backfill-YYYY-MM-DD>'
WHERE NOT EXISTS (
  SELECT 1 FROM renter_charges WHERE platform = 'wheelbase' AND booking_id = '<BOOKING_ID_1>'
    AND created_by = '<BACKFILL LABEL>' AND description = '<DESCRIPTION>'
);

-- One INSERT per attempt, oldest first. Do not combine them with UNION ALL: D1 refuses long compound SELECTs
-- ("too many terms in compound SELECT"). Each insert is skipped when that attempt (same charge, time, label) exists.
INSERT INTO renter_charge_attempts (charge_id, attempted_at, card_brand, card_last4, amount_cents, result, error, created_by)
SELECT rc.id, '<YYYY-MM-DDTHH:MM:SS.000Z>', '<visa|mastercard|amex|discover|other>', '<LAST4>', <AMOUNT_CENTS>,
       '<success|declined|error>', <NULL or 'decline text'>, '<BACKFILL LABEL>'
FROM renter_charges rc
WHERE rc.platform = 'wheelbase' AND rc.booking_id = '<BOOKING_ID_1>' AND rc.created_by = '<BACKFILL LABEL>'
  AND NOT EXISTS (SELECT 1 FROM renter_charge_attempts a WHERE a.charge_id = rc.id
                    AND a.attempted_at = '<YYYY-MM-DDTHH:MM:SS.000Z>' AND a.created_by = '<BACKFILL LABEL>');

-- VERIFY (read-only): totals per charge.
-- SELECT rc.id, rc.booking_id, rc.amount_cents + rc.tax_cents AS total, rc.status,
--        (SELECT COALESCE(SUM(amount_cents), 0) FROM renter_charge_attempts a WHERE a.charge_id = rc.id AND a.result = 'success') AS paid,
--        (SELECT COUNT(*) FROM renter_charge_attempts a WHERE a.charge_id = rc.id) AS attempts
-- FROM renter_charges rc WHERE rc.created_by = '<BACKFILL LABEL>';
