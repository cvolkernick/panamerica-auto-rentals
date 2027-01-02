-- W-9 payout-gate override log. Additive only: one new table, no change to any existing row.
--
-- There is no existing "mark W-9 received" path. Admin can record a payout for a payee who is
-- at or over $600 YTD without a W-9 on file only with an explicit override and a required reason.
-- Each override writes one row here. The payout itself is unchanged.
--
-- Do NOT apply this migration from a deploy step. Production apply is a separate, gated step:
-- take a fresh `d1 export` backup and a D1 Time Travel bookmark first, confirm the table does not
-- already exist with a read-only check:
--   SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'w9_payout_overrides';
-- (stop if that returns 1), then apply with wrangler d1 execute by hand.
--
-- Until it is applied, the payout hold still works. An admin override answers 409 migration_pending
-- and saves nothing. Rollback: DROP TABLE w9_payout_overrides;

CREATE TABLE w9_payout_overrides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER REFERENCES owners (id) ON DELETE RESTRICT,
  payee_kind TEXT NOT NULL CHECK (payee_kind IN ('owner', 'manager')),
  payee_id INTEGER NOT NULL,
  payout_kind TEXT NOT NULL CHECK (payout_kind IN ('owner', 'manager')),
  payout_id INTEGER NOT NULL,
  year INTEGER NOT NULL CHECK (year >= 2000 AND year <= 2100),
  ytd_before_cents INTEGER NOT NULL CHECK (ytd_before_cents >= 0),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 8 AND 500),
  created_at TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES owners (id) ON DELETE RESTRICT
);

CREATE INDEX idx_w9_payout_overrides_payee ON w9_payout_overrides (payee_kind, payee_id, id);
