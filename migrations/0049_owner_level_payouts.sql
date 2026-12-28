-- Owner-level payouts (issue #60, follow-up to #59).
--
-- Since #59 a payout is one payment to an owner for all their cars. Migration 0022 added
-- payouts.owner_id and reads already select by that owner, but car_id stayed NOT NULL and
-- ON DELETE RESTRICT, so the storing car could not be removed and a payout still sat on a car.
--
-- This rebuild:
--   payouts.car_id     nullable. New payouts still record the owner's lowest-id car when one
--                      exists (team_write_log.car_id stays NOT NULL). Removing that car sets
--                      car_id to NULL; the payout stays with payouts.owner_id.
--   payouts.owner_id   unchanged (nullable for the 0022 fallback). Any remaining NULL is
--                      backfilled from the storing car's current owner.
--   ON DELETE SET NULL on car_id, so a car delete cannot take the payout with it.
--
-- Guard triggers from 0022 are recreated. Detaching car_id (NULL, money columns unchanged) is
-- allowed even when the owner's books are closed: it is not a money change. History for a car
-- whose only remaining rows were owner-tagged payouts can be removed with that mistaken car.
--
-- Apply once, by hand, after a full D1 export and a D1 Time Travel bookmark. Do not apply from
-- a deploy step. Until it is applied, a car that still holds payout rows stays undeletable
-- (409 car_has_payouts), same as today.
--
-- Rollback (only if no payout has a NULL car_id): rebuild payouts from 0006+0022+0030 with
-- car_id NOT NULL and restore the 0022 triggers.

PRAGMA foreign_keys = ON;

-- trg_cah_delete reads payouts. Drop it before the table rebuild so SQLite does not
-- revalidate that trigger against a missing payouts table.
DROP TRIGGER IF EXISTS trg_cah_delete;
DROP TRIGGER IF EXISTS trg_payouts_frozen_insert;
DROP TRIGGER IF EXISTS trg_payouts_frozen_update;
DROP TRIGGER IF EXISTS trg_payouts_frozen_delete;

CREATE TABLE payouts_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  car_id INTEGER,
  period_month TEXT NOT NULL CHECK (
    period_month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'
  ),
  paid_date TEXT NOT NULL CHECK (
    paid_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  note TEXT CHECK (note IS NULL OR length(note) <= 80),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_by INTEGER NOT NULL,
  owner_id INTEGER REFERENCES owners (id) ON DELETE RESTRICT,
  reference TEXT CHECK (reference IS NULL OR length(reference) BETWEEN 1 AND 256),
  FOREIGN KEY (car_id) REFERENCES cars (id) ON DELETE SET NULL,
  FOREIGN KEY (created_by) REFERENCES owners (id) ON DELETE RESTRICT
);

INSERT INTO payouts_new (
  id, car_id, period_month, paid_date, amount_cents, note, created_at, created_by, owner_id, reference
)
SELECT
  id,
  car_id,
  period_month,
  paid_date,
  amount_cents,
  note,
  created_at,
  created_by,
  COALESCE(owner_id, (SELECT c.owner_id FROM cars c WHERE c.id = payouts.car_id)),
  reference
FROM payouts;

DROP TABLE payouts;
ALTER TABLE payouts_new RENAME TO payouts;

CREATE INDEX idx_payouts_car_month ON payouts (car_id, period_month);
CREATE INDEX idx_payouts_owner ON payouts (owner_id, period_month);
CREATE UNIQUE INDEX idx_payouts_reference ON payouts (reference) WHERE reference IS NOT NULL;

CREATE TRIGGER trg_payouts_frozen_insert BEFORE INSERT ON payouts
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.role = 'owner'
    AND s.party_id = COALESCE(NEW.owner_id, (SELECT c.owner_id FROM cars c WHERE c.id = NEW.car_id))
    AND NEW.period_month <= s.closed_through_month
)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;

-- Detaching the storage car (car_id -> NULL, every money column unchanged) is not a money edit.
CREATE TRIGGER trg_payouts_frozen_update BEFORE UPDATE ON payouts
WHEN NOT (
  NEW.car_id IS NULL AND OLD.car_id IS NOT NULL
  AND NEW.id IS OLD.id
  AND NEW.owner_id IS OLD.owner_id
  AND NEW.period_month IS OLD.period_month
  AND NEW.paid_date IS OLD.paid_date
  AND NEW.amount_cents IS OLD.amount_cents
  AND NEW.note IS OLD.note
  AND NEW.created_at IS OLD.created_at
  AND NEW.created_by IS OLD.created_by
  AND NEW.reference IS OLD.reference
)
AND EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.role = 'owner'
    AND (
      (s.party_id = COALESCE(OLD.owner_id, (SELECT c.owner_id FROM cars c WHERE c.id = OLD.car_id))
       AND OLD.period_month <= s.closed_through_month)
      OR (s.party_id = COALESCE(NEW.owner_id, (SELECT c.owner_id FROM cars c WHERE c.id = NEW.car_id))
       AND NEW.period_month <= s.closed_through_month)
    )
)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;

CREATE TRIGGER trg_payouts_frozen_delete BEFORE DELETE ON payouts
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.role = 'owner'
    AND s.party_id = COALESCE(OLD.owner_id, (SELECT c.owner_id FROM cars c WHERE c.id = OLD.car_id))
    AND OLD.period_month <= s.closed_through_month
)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;

CREATE TRIGGER trg_cah_delete BEFORE DELETE ON car_assignment_history
WHEN NOT (
  NOT EXISTS (SELECT 1 FROM car_closing_snapshots s WHERE s.car_id = OLD.car_id)
  AND NOT EXISTS (SELECT 1 FROM trips t WHERE t.car_id = OLD.car_id)
  AND NOT EXISTS (SELECT 1 FROM expenses e WHERE e.car_id = OLD.car_id)
  AND NOT EXISTS (SELECT 1 FROM payouts p WHERE p.car_id = OLD.car_id)
  AND NOT EXISTS (SELECT 1 FROM car_ledger l WHERE l.car_id = OLD.car_id)
  AND NOT EXISTS (SELECT 1 FROM car_manager_assignments a WHERE a.car_id = OLD.car_id)
)
BEGIN
  SELECT RAISE(ABORT, 'history_is_permanent');
END;
