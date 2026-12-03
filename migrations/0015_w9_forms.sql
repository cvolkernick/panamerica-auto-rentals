-- W-9 tax information, phase 1 (docs/w9.md). Additive only: one new table and no change to any
-- existing row. One W-9 per portal login account (owners.id); a manager links through
-- managers.account_id, so a person who is both owner and manager has one row.
--
-- The SSN or EIN is never stored in plaintext. payload_ciphertext is AES-256-GCM over a JSON
-- document (names, classification, address, tax ID, certification), keyed by the
-- W9_ENCRYPTION_KEY Pages secret, with the account id bound as additional authenticated data.
-- tin_last4 and tin_type are kept in the clear only so admin can see status without decrypting.
--
-- Do NOT apply this migration from a deploy step. Production apply is a separate, gated step:
-- take a fresh `d1 export` backup and a D1 Time Travel bookmark first, confirm the table does not
-- already exist with a read-only check:
--   SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'w9_forms';
-- (stop if that returns 1), then apply with wrangler d1 execute by hand.
-- Rollback: DROP TABLE w9_forms; (code reads report migration_pending until it is re-applied).

CREATE TABLE w9_forms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL UNIQUE REFERENCES owners (id) ON DELETE RESTRICT,
  key_version INTEGER NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  payload_iv TEXT NOT NULL CHECK (length(payload_iv) > 0),
  payload_ciphertext TEXT NOT NULL CHECK (length(payload_ciphertext) > 0),
  tin_type TEXT NOT NULL CHECK (tin_type IN ('ssn', 'ein')),
  tin_last4 TEXT NOT NULL CHECK (length(tin_last4) = 4 AND tin_last4 NOT GLOB '*[^0-9]*'),
  submitted_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
