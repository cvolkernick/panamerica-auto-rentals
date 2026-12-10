-- Renter charges ledger: a system-wide record of incidental charges billed to renters (tolls, fuel, fees,
-- damage), and every attempt to charge a card for one. Admin-only in the portal; Helm writes through the team
-- connector (full team token only). See docs/renter-charges.md.
--
--   renter_charges            one row per billed charge (one card charge request at the platform, e.g. the
--                             Wheelbase incidental for a booking). amount_cents is before tax, tax_cents the tax
--                             the platform added; total = amount_cents + tax_cents.
--     status                  open    money still due (nothing collected yet, or a partial payment)
--                             paid    successful attempts cover the total
--                             failed  money still due and the latest attempt was declined or errored
--                             waived  set by hand (admin or Helm); no further attempts are accepted
--                             open/paid/failed are kept in step with the attempts by the API; only waived (and
--                             reopening a waived charge) is set directly.
--     evidence_json           JSON object: SunPass transaction ids, toll plaza/date/time lines, estimate-basis
--                             text, screenshot refs. Never card data.
--   renter_charge_attempts    one row per card attempt: brand and last 4 digits ONLY, amount, result, error.
--                             No other card field exists, on purpose.
--
-- Additive: two new tables, no existing table or row changes. Apply once with wrangler d1 execute --file, after a
-- D1 Time Travel bookmark, before the deploy that reads it. Until it is applied the routes answer
-- 409 migration_pending.
--
-- Rollback (nothing else references these tables):
--   DROP TABLE renter_charge_attempts; DROP TABLE renter_charges;
-- or restore the pre-migration D1 Time Travel bookmark.

PRAGMA foreign_keys = ON;

CREATE TABLE renter_charges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  renter TEXT NOT NULL CHECK (length(trim(renter)) BETWEEN 1 AND 120),
  platform TEXT NOT NULL CHECK (platform IN ('wheelbase', 'turo', 'direct')),
  booking_id TEXT CHECK (booking_id IS NULL OR length(booking_id) BETWEEN 1 AND 64),
  car_id INTEGER NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('toll', 'fuel', 'fee', 'damage', 'other')),
  description TEXT NOT NULL CHECK (length(trim(description)) BETWEEN 1 AND 500),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 5000000),
  tax_cents INTEGER NOT NULL DEFAULT 0 CHECK (tax_cents >= 0 AND tax_cents <= 5000000),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'waived', 'failed')),
  status_note TEXT CHECK (status_note IS NULL OR length(status_note) <= 300),
  evidence_json TEXT CHECK (evidence_json IS NULL OR (json_valid(evidence_json) AND length(evidence_json) <= 8000)),
  created_by TEXT NOT NULL CHECK (length(created_by) BETWEEN 1 AND 80),
  updated_by TEXT CHECK (updated_by IS NULL OR length(updated_by) BETWEEN 1 AND 80),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (platform = 'direct' OR booking_id IS NOT NULL),
  FOREIGN KEY (car_id) REFERENCES cars (id) ON DELETE RESTRICT
);

CREATE INDEX idx_renter_charges_renter ON renter_charges (renter COLLATE NOCASE, id);
CREATE INDEX idx_renter_charges_car ON renter_charges (car_id, id);
CREATE INDEX idx_renter_charges_booking ON renter_charges (booking_id, platform);
CREATE INDEX idx_renter_charges_status ON renter_charges (status, id);

CREATE TABLE renter_charge_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  charge_id INTEGER NOT NULL,
  -- Two short GLOBs: D1 refuses a LIKE/GLOB pattern longer than 50 bytes ("pattern too complex").
  attempted_at TEXT NOT NULL CHECK (
    substr(attempted_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
    AND substr(attempted_at, 11, 6) GLOB 'T[0-2][0-9]:[0-5][0-9]'
  ),
  card_brand TEXT NOT NULL CHECK (card_brand IN ('visa', 'mastercard', 'amex', 'discover', 'other')),
  card_last4 TEXT NOT NULL CHECK (length(card_last4) = 4 AND card_last4 GLOB '[0-9][0-9][0-9][0-9]'),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 5000000),
  result TEXT NOT NULL CHECK (result IN ('success', 'declined', 'error')),
  error TEXT CHECK (error IS NULL OR length(error) <= 300),
  created_by TEXT NOT NULL CHECK (length(created_by) BETWEEN 1 AND 80),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (charge_id) REFERENCES renter_charges (id) ON DELETE RESTRICT
);

CREATE INDEX idx_renter_charge_attempts_charge ON renter_charge_attempts (charge_id, attempted_at, id);
