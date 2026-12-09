-- Wheelbase payments (FE-76 PR 1): keep each Wheelbase transaction that moves payout money as its own row,
-- linked to its trip by platform + booking id (trips (platform, external_trip_id) is already unique).
-- Additive only. This file creates two tables and two indexes. It does not alter, drop, or rewrite any
-- existing table, and it inserts no rows.
--
-- wheelbase_import_payments: the payments a preview import parsed, staged with the import. Nothing reads them
--   for money until the import is committed.
-- wheelbase_payments: the payments of committed imports. One row per transaction, deduped by fingerprint:
--   a fingerprint is built from the transaction's own values (booking, type, date, amount, fees, credit,
--   debit) plus a copy number for genuinely identical rows in one file. The deposit date is not part of it,
--   so a pending payment (Deposit Date 0001-01-01, stored as NULL) is updated in place when it is deposited.
--   Re-importing the same row does nothing else. A later file that leaves a row out never deletes or zeroes
--   it: the export's coverage (every transaction or only a date range) is not known.
--
-- Apply later with wrangler d1 execute. Do not apply this from a deploy step.
-- Do not run this against production as part of the implementation PR.

PRAGMA foreign_keys = ON;

CREATE TABLE wheelbase_import_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  import_id INTEGER NOT NULL,
  booking_id TEXT NOT NULL CHECK (length(booking_id) BETWEEN 1 AND 64),
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) BETWEEN 1 AND 400),
  type_raw TEXT NOT NULL CHECK (length(type_raw) BETWEEN 1 AND 80),
  txn_date TEXT CHECK (txn_date IS NULL OR txn_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  -- NULL = pending (not deposited yet).
  deposit_date TEXT CHECK (deposit_date IS NULL OR deposit_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  -- Credit - Debit. Negative for a clawback.
  payout_cents INTEGER NOT NULL,
  platform_fees_cents INTEGER NOT NULL DEFAULT 0,
  -- Trip length in days as the reservations file showed it when this payment was imported (fee tier then).
  trip_days INTEGER CHECK (trip_days IS NULL OR trip_days >= 1),
  UNIQUE (import_id, fingerprint),
  FOREIGN KEY (import_id) REFERENCES trip_imports (id) ON DELETE CASCADE
);

CREATE INDEX idx_wheelbase_import_payments_booking ON wheelbase_import_payments (import_id, booking_id);

CREATE TABLE wheelbase_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL DEFAULT 'wheelbase' CHECK (platform = 'wheelbase'),
  booking_id TEXT NOT NULL CHECK (length(booking_id) BETWEEN 1 AND 64),
  fingerprint TEXT NOT NULL UNIQUE CHECK (length(fingerprint) BETWEEN 1 AND 400),
  type_raw TEXT NOT NULL CHECK (length(type_raw) BETWEEN 1 AND 80),
  txn_date TEXT CHECK (txn_date IS NULL OR txn_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  deposit_date TEXT CHECK (deposit_date IS NULL OR deposit_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  payout_cents INTEGER NOT NULL,
  platform_fees_cents INTEGER NOT NULL DEFAULT 0,
  trip_days INTEGER CHECK (trip_days IS NULL OR trip_days >= 1),
  first_import_id INTEGER,
  last_import_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (first_import_id) REFERENCES trip_imports (id) ON DELETE SET NULL,
  FOREIGN KEY (last_import_id) REFERENCES trip_imports (id) ON DELETE SET NULL
);

CREATE INDEX idx_wheelbase_payments_booking ON wheelbase_payments (platform, booking_id);
