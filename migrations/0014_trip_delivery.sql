-- Turo "Delivery" fee per trip, in cents. Additive only.
-- NULL = not saved yet (old imports, Wheelbase, manual income). Treated as 0 in money math.
-- payout_cents is unchanged: it stays Turo's Total earnings, which already includes Delivery.
-- Owner income = payout_cents - COALESCE(tax_cents, 0) - COALESCE(delivery_cents, 0).
ALTER TABLE trips ADD COLUMN delivery_cents INTEGER;
ALTER TABLE trip_import_rows ADD COLUMN delivery_cents INTEGER;
