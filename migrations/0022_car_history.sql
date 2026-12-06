-- Car history and record retention, slice A1 (Chris 2026-12-06 3:18 PM ET via Grok: no record is ever lost
-- when a car moves to a new owner, moves to a new manager, or leaves the fleet). Plan:
-- /workspace/car-transfer-retention/PLAN.md (sections 2a and 2b). Numbered 0022: 0020 is reserved for FE-25,
-- 0021 is cars.owner_since. The held car_blocks migration moves to 0024 or later.
--
-- Additive only. New tables, new nullable/defaulted columns, and guard triggers. No existing row is
-- changed by this file (the backfill is 0023, a separate file so schema and data apply and verify apart).
--
--   car_assignment_history   one row per (owner, manager) segment of a car's life; start inclusive,
--                            end exclusive, NULL end = open; at most one open row per car.
--   car_closing_snapshots    frozen closing ledger per party when a segment closes (written in A2).
--                            A snapshot is also the period lock: rows dated inside its window are frozen.
--   owner_repayments         append-only "owner repayment received" entries (Chris 3:39 PM ET: a negative
--                            owner balance clears only when the owner pays it back; no waiver, no override).
--                            Admin-only to create (endpoint in A2); a correction is a new reversing entry.
--   car_history_backfill_runs one audit row per 0023 run; its CHECK is 0023's guard.
--   cars.status / retired_at / retired_reason   retirement is a status, never a DELETE.
--   car_manager_assignments.reason / closed_by  why and by whom a manager window changed.
--   payouts.owner_id         a payout belongs to an owner, not to whichever car stored it. NULL (legacy)
--                            reads as the owner of the payout's car.
--   Past parties (Chris 3:39 PM ET): every past owner and manager keeps read-only access to their own
--                            window of a car, bounded by these history dates. Always on, so no flag column.
--
-- Guard triggers abort with RAISE(ABORT, '<code>'); the API maps the code to a 409.
--
-- Before apply (production): fresh `d1 export` backup, a D1 Time Travel bookmark, and a read-only check:
--   SELECT COUNT(*) FROM sqlite_master WHERE name IN ('car_assignment_history','car_closing_snapshots');
-- Stop if that returns anything but 0. Apply with wrangler d1 execute --file, never from a deploy step,
-- and only in the prod change window Grok orders (after the owner portal v1 merge).
-- Rollback (only before any transfer has happened): drop the triggers and the new tables, then
--   ALTER TABLE payouts DROP COLUMN owner_id; ALTER TABLE car_manager_assignments DROP COLUMN closed_by;
--   ALTER TABLE car_manager_assignments DROP COLUMN reason; ALTER TABLE cars DROP COLUMN retired_reason;
--   ALTER TABLE cars DROP COLUMN retired_at; ALTER TABLE cars DROP COLUMN status;
-- (drop idx_payouts_owner before its column).

PRAGMA foreign_keys = ON;

-- Retirement is a status with a date.
ALTER TABLE cars ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired'));
ALTER TABLE cars ADD COLUMN retired_at TEXT CHECK (
  retired_at IS NULL OR retired_at GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
);
ALTER TABLE cars ADD COLUMN retired_reason TEXT CHECK (retired_reason IS NULL OR length(retired_reason) <= 200);

CREATE TABLE car_assignment_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  car_id INTEGER NOT NULL,
  owner_id INTEGER NOT NULL,
  -- NULL = no manager (Panamerica runs the car directly).
  manager_id INTEGER,
  start_date TEXT NOT NULL CHECK (start_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  -- end_date = start_date is a zero-length segment: a same-day correction that held no days but stays on record.
  end_date TEXT CHECK (
    end_date IS NULL OR (end_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND end_date >= start_date)
  ),
  start_kind TEXT NOT NULL CHECK (
    start_kind IN ('initial', 'backfill', 'owner_transfer', 'manager_transfer', 'reactivate')
  ),
  end_kind TEXT CHECK (end_kind IS NULL OR end_kind IN ('owner_transfer', 'manager_transfer', 'retire')),
  -- Why this segment was opened, and why it was closed.
  reason TEXT CHECK (reason IS NULL OR length(reason) <= 200),
  end_reason TEXT CHECK (end_reason IS NULL OR length(end_reason) <= 200),
  -- NULL only for rows the system wrote (backfill, initial row of a new car).
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  closed_by INTEGER,
  closed_at TEXT,
  CHECK ((end_date IS NULL) = (end_kind IS NULL)),
  FOREIGN KEY (car_id) REFERENCES cars (id) ON DELETE RESTRICT,
  FOREIGN KEY (owner_id) REFERENCES owners (id) ON DELETE RESTRICT,
  FOREIGN KEY (manager_id) REFERENCES managers (id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by) REFERENCES owners (id) ON DELETE RESTRICT,
  FOREIGN KEY (closed_by) REFERENCES owners (id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX idx_cah_open ON car_assignment_history (car_id) WHERE end_date IS NULL;
CREATE INDEX idx_cah_car ON car_assignment_history (car_id, start_date);
-- Party window lookups (partyCarWindows): one index range scan per party.
CREATE INDEX idx_cah_owner ON car_assignment_history (owner_id, car_id, start_date, end_date);
CREATE INDEX idx_cah_manager ON car_assignment_history (manager_id, car_id, start_date, end_date)
  WHERE manager_id IS NOT NULL;

CREATE TABLE car_closing_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  car_id INTEGER NOT NULL,
  -- The segment that closed.
  history_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'manager')),
  -- owners.id when role = 'owner', managers.id when role = 'manager'.
  party_id INTEGER NOT NULL,
  window_start TEXT NOT NULL CHECK (window_start GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  window_end TEXT NOT NULL CHECK (
    window_end GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND window_end > window_start
  ),
  closed_through_month TEXT NOT NULL CHECK (closed_through_month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  -- Owner: the car's running net to date. Manager: share accrued on this car in the window.
  car_net_cents INTEGER NOT NULL,
  -- The party's pooled balance through closed_through_month at close. Reconcile requires $0.
  pool_balance_cents INTEGER NOT NULL CHECK (pool_balance_cents = 0),
  income_cents INTEGER NOT NULL,
  expense_cents INTEGER NOT NULL,
  fee_cents INTEGER NOT NULL,
  payouts_cents INTEGER NOT NULL,
  statement_json TEXT NOT NULL CHECK (length(statement_json) <= 1000000),
  content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
  reason TEXT CHECK (reason IS NULL OR length(reason) <= 200),
  created_by INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (history_id, role),
  FOREIGN KEY (car_id) REFERENCES cars (id) ON DELETE RESTRICT,
  FOREIGN KEY (history_id) REFERENCES car_assignment_history (id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by) REFERENCES owners (id) ON DELETE RESTRICT
);

CREATE INDEX idx_ccs_car ON car_closing_snapshots (car_id, role, window_start, window_end);
CREATE INDEX idx_ccs_party ON car_closing_snapshots (role, party_id, window_end);

-- Owner repayment received: the only way a negative owner balance is cleared. Owner-level (the balance is
-- pooled per owner). car_id is the car the shortfall came from, for display inside the owner's window of
-- that car only. A correction is a reversing entry (negative, reverses_id = the original), never an edit.
CREATE TABLE owner_repayments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  car_id INTEGER,
  received_date TEXT NOT NULL CHECK (received_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  amount_cents INTEGER NOT NULL CHECK (amount_cents <> 0),
  reverses_id INTEGER UNIQUE,
  -- Free text, e.g. "Zelle" or "cash at handoff". No account numbers: no run of 5 or more digits.
  method_note TEXT NOT NULL CHECK (
    length(method_note) BETWEEN 1 AND 120 AND method_note NOT GLOB '*[0-9][0-9][0-9][0-9][0-9]*'
  ),
  -- Optional receipt, through the existing expense_files / R2 path (and its Drive archive).
  file_id INTEGER,
  recorded_by INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ((reverses_id IS NULL AND amount_cents > 0) OR (reverses_id IS NOT NULL AND amount_cents < 0)),
  FOREIGN KEY (owner_id) REFERENCES owners (id) ON DELETE RESTRICT,
  FOREIGN KEY (car_id) REFERENCES cars (id) ON DELETE RESTRICT,
  FOREIGN KEY (reverses_id) REFERENCES owner_repayments (id) ON DELETE RESTRICT,
  FOREIGN KEY (file_id) REFERENCES expense_files (id) ON DELETE RESTRICT,
  FOREIGN KEY (recorded_by) REFERENCES owners (id) ON DELETE RESTRICT
);

CREATE INDEX idx_owner_repayments_owner ON owner_repayments (owner_id, received_date);

CREATE TABLE car_history_backfill_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ran_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- 0023's guard: the backfill models only open manager assignments. A closed one aborts the apply.
  closed_manager_assignments INTEGER NOT NULL CHECK (closed_manager_assignments = 0),
  -- 0023's second guard: a car whose owner already changed (owner_since set) has an unknown earlier owner.
  cars_with_owner_since INTEGER NOT NULL CHECK (cars_with_owner_since = 0),
  cars_without_history INTEGER NOT NULL
);

ALTER TABLE car_manager_assignments ADD COLUMN reason TEXT CHECK (reason IS NULL OR length(reason) <= 200);
ALTER TABLE car_manager_assignments ADD COLUMN closed_by INTEGER REFERENCES owners (id) ON DELETE RESTRICT;

ALTER TABLE payouts ADD COLUMN owner_id INTEGER REFERENCES owners (id) ON DELETE RESTRICT;
CREATE INDEX idx_payouts_owner ON payouts (owner_id, period_month);

-- ---------------------------------------------------------------------------------------------------
-- Guards: cars
-- ---------------------------------------------------------------------------------------------------

-- Every new car gets its initial open segment. It starts on the earlier of the creation day (Eastern, EST
-- offset) and the car's ledger start (NULL = the 2026-11-01 portal default), so money that counts for the
-- car is always inside a segment. A car's first segment also covers any older stored rows.
CREATE TRIGGER trg_cars_initial_history AFTER INSERT ON cars
BEGIN
  INSERT INTO car_assignment_history (car_id, owner_id, manager_id, start_date, start_kind)
  VALUES (
    NEW.id, NEW.owner_id, NULL,
    min(COALESCE(date(NEW.created_at, '-5 hours'), '9999-12-31'), COALESCE(NEW.ledger_start_date, '2026-11-01')),
    'initial'
  );
END;

-- An owner change must be recorded in history first (same batch, history row before the cars update).
CREATE TRIGGER trg_cars_owner_change BEFORE UPDATE OF owner_id ON cars
WHEN NEW.owner_id IS NOT OLD.owner_id
  AND NOT EXISTS (
    SELECT 1 FROM car_assignment_history h
    WHERE h.car_id = NEW.id AND h.owner_id = NEW.owner_id AND h.end_date IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'owner_change_requires_history');
END;

-- Retirement only through a closed 'retire' segment with the same date and no open segment.
-- Un-retiring (reactivation) is v1.1 and refused here.
CREATE TRIGGER trg_cars_lifecycle BEFORE UPDATE OF status, retired_at, retired_reason ON cars
WHEN (NEW.status IS NOT OLD.status OR NEW.retired_at IS NOT OLD.retired_at OR NEW.retired_reason IS NOT OLD.retired_reason)
  AND NOT (
    OLD.status = 'active' AND NEW.status = 'retired' AND NEW.retired_at IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM car_assignment_history h
      WHERE h.car_id = NEW.id AND h.end_kind = 'retire' AND h.end_date = NEW.retired_at
    )
    AND NOT EXISTS (SELECT 1 FROM car_assignment_history h WHERE h.car_id = NEW.id AND h.end_date IS NULL)
  )
BEGIN
  SELECT RAISE(ABORT, 'retire_requires_history');
END;

-- ---------------------------------------------------------------------------------------------------
-- Guards: history and snapshots are permanent
-- ---------------------------------------------------------------------------------------------------

-- Only the close columns of the open row may be set, once.
CREATE TRIGGER trg_cah_update BEFORE UPDATE ON car_assignment_history
WHEN NEW.id IS NOT OLD.id OR NEW.car_id IS NOT OLD.car_id OR NEW.owner_id IS NOT OLD.owner_id
  OR NEW.manager_id IS NOT OLD.manager_id OR NEW.start_date IS NOT OLD.start_date
  OR NEW.start_kind IS NOT OLD.start_kind OR NEW.reason IS NOT OLD.reason
  OR NEW.created_by IS NOT OLD.created_by OR NEW.created_at IS NOT OLD.created_at
  OR (OLD.end_date IS NOT NULL AND (
    NEW.end_date IS NOT OLD.end_date OR NEW.end_kind IS NOT OLD.end_kind OR NEW.end_reason IS NOT OLD.end_reason
    OR NEW.closed_by IS NOT OLD.closed_by OR NEW.closed_at IS NOT OLD.closed_at
  ))
BEGIN
  SELECT RAISE(ABORT, 'history_is_permanent');
END;

-- History can be removed only for a mistaken car that never had any record (the admin car delete removes
-- it with the car, in one batch): no snapshot and no money or manager rows for the car. That includes a
-- same-day owner correction on such a car. Once any record exists, every row is permanent.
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

CREATE TRIGGER trg_ccs_update BEFORE UPDATE ON car_closing_snapshots
BEGIN
  SELECT RAISE(ABORT, 'snapshot_is_permanent');
END;

CREATE TRIGGER trg_ccs_delete BEFORE DELETE ON car_closing_snapshots
BEGIN
  SELECT RAISE(ABORT, 'snapshot_is_permanent');
END;

-- Reserved table stays inert until Chris decides (see header).
-- Repayments are append-only. A reversal must undo exactly one original entry of the same owner.
CREATE TRIGGER trg_owner_repayments_reversal BEFORE INSERT ON owner_repayments
WHEN NEW.reverses_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM owner_repayments o
  WHERE o.id = NEW.reverses_id AND o.reverses_id IS NULL AND o.owner_id = NEW.owner_id
    AND o.amount_cents = -NEW.amount_cents
)
BEGIN
  SELECT RAISE(ABORT, 'repayment_reversal_mismatch');
END;

CREATE TRIGGER trg_owner_repayments_frozen_insert BEFORE INSERT ON owner_repayments
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.role = 'owner' AND s.party_id = NEW.owner_id
    AND substr(NEW.received_date, 1, 7) <= s.closed_through_month
)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;

CREATE TRIGGER trg_owner_repayments_update BEFORE UPDATE ON owner_repayments
BEGIN
  SELECT RAISE(ABORT, 'repayment_is_permanent');
END;

CREATE TRIGGER trg_owner_repayments_delete BEFORE DELETE ON owner_repayments
BEGIN
  SELECT RAISE(ABORT, 'repayment_is_permanent');
END;

-- A manager window covered by a closing snapshot cannot be deleted, reopened or re-dated.
CREATE TRIGGER trg_cma_delete BEFORE DELETE ON car_manager_assignments
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.car_id = OLD.car_id AND s.role = 'manager' AND s.party_id = OLD.manager_id
    AND s.window_end > OLD.start_date
)
BEGIN
  SELECT RAISE(ABORT, 'history_is_permanent');
END;

CREATE TRIGGER trg_cma_update BEFORE UPDATE ON car_manager_assignments
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.car_id = OLD.car_id AND s.role = 'manager' AND s.party_id = OLD.manager_id
    AND s.window_end > OLD.start_date
) AND (
  OLD.end_date IS NOT NULL OR NEW.start_date IS NOT OLD.start_date
  OR NEW.manager_id IS NOT OLD.manager_id OR NEW.car_id IS NOT OLD.car_id
)
BEGIN
  SELECT RAISE(ABORT, 'history_is_permanent');
END;

-- ---------------------------------------------------------------------------------------------------
-- Guards: money rows inside a closed window are frozen; a retired car takes no new dated rows.
-- trips use COALESCE(end_date, start_date), the statement date. Any snapshot (owner or manager)
-- freezes trips; only owner snapshots freeze expenses and the legacy car ledger.
-- ---------------------------------------------------------------------------------------------------

CREATE TRIGGER trg_trips_frozen_insert BEFORE INSERT ON trips
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.car_id = NEW.car_id
    AND COALESCE(NEW.end_date, NEW.start_date) >= s.window_start
    AND COALESCE(NEW.end_date, NEW.start_date) < s.window_end
)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;

CREATE TRIGGER trg_trips_frozen_update BEFORE UPDATE ON trips
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE (s.car_id = OLD.car_id
         AND COALESCE(OLD.end_date, OLD.start_date) >= s.window_start
         AND COALESCE(OLD.end_date, OLD.start_date) < s.window_end)
     OR (s.car_id = NEW.car_id
         AND COALESCE(NEW.end_date, NEW.start_date) >= s.window_start
         AND COALESCE(NEW.end_date, NEW.start_date) < s.window_end)
)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;

CREATE TRIGGER trg_trips_frozen_delete BEFORE DELETE ON trips
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.car_id = OLD.car_id
    AND COALESCE(OLD.end_date, OLD.start_date) >= s.window_start
    AND COALESCE(OLD.end_date, OLD.start_date) < s.window_end
)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;

CREATE TRIGGER trg_trips_retired_insert BEFORE INSERT ON trips
WHEN EXISTS (
  SELECT 1 FROM cars c
  WHERE c.id = NEW.car_id AND c.status = 'retired' AND COALESCE(NEW.end_date, NEW.start_date) >= c.retired_at
)
BEGIN
  SELECT RAISE(ABORT, 'car_retired');
END;

CREATE TRIGGER trg_trips_retired_update BEFORE UPDATE ON trips
WHEN EXISTS (
  SELECT 1 FROM cars c
  WHERE c.id = NEW.car_id AND c.status = 'retired' AND COALESCE(NEW.end_date, NEW.start_date) >= c.retired_at
)
BEGIN
  SELECT RAISE(ABORT, 'car_retired');
END;

CREATE TRIGGER trg_expenses_frozen_insert BEFORE INSERT ON expenses
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.car_id = NEW.car_id AND s.role = 'owner'
    AND NEW.entry_date >= s.window_start AND NEW.entry_date < s.window_end
)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;

CREATE TRIGGER trg_expenses_frozen_update BEFORE UPDATE ON expenses
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.role = 'owner' AND (
    (s.car_id = OLD.car_id AND OLD.entry_date >= s.window_start AND OLD.entry_date < s.window_end)
    OR (s.car_id = NEW.car_id AND NEW.entry_date >= s.window_start AND NEW.entry_date < s.window_end)
  )
)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;

CREATE TRIGGER trg_expenses_frozen_delete BEFORE DELETE ON expenses
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.car_id = OLD.car_id AND s.role = 'owner'
    AND OLD.entry_date >= s.window_start AND OLD.entry_date < s.window_end
)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;

CREATE TRIGGER trg_expenses_retired_insert BEFORE INSERT ON expenses
WHEN EXISTS (
  SELECT 1 FROM cars c WHERE c.id = NEW.car_id AND c.status = 'retired' AND NEW.entry_date >= c.retired_at
)
BEGIN
  SELECT RAISE(ABORT, 'car_retired');
END;

CREATE TRIGGER trg_expenses_retired_update BEFORE UPDATE ON expenses
WHEN EXISTS (
  SELECT 1 FROM cars c WHERE c.id = NEW.car_id AND c.status = 'retired' AND NEW.entry_date >= c.retired_at
)
BEGIN
  SELECT RAISE(ABORT, 'car_retired');
END;

CREATE TRIGGER trg_car_ledger_frozen_insert BEFORE INSERT ON car_ledger
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.car_id = NEW.car_id AND s.role = 'owner'
    AND NEW.entry_date >= s.window_start AND NEW.entry_date < s.window_end
)
  OR EXISTS (SELECT 1 FROM cars c WHERE c.id = NEW.car_id AND c.status = 'retired' AND NEW.entry_date >= c.retired_at)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;

CREATE TRIGGER trg_car_ledger_frozen_update BEFORE UPDATE ON car_ledger
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.role = 'owner' AND (
    (s.car_id = OLD.car_id AND OLD.entry_date >= s.window_start AND OLD.entry_date < s.window_end)
    OR (s.car_id = NEW.car_id AND NEW.entry_date >= s.window_start AND NEW.entry_date < s.window_end)
  )
)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;

CREATE TRIGGER trg_car_ledger_frozen_delete BEFORE DELETE ON car_ledger
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.car_id = OLD.car_id AND s.role = 'owner'
    AND OLD.entry_date >= s.window_start AND OLD.entry_date < s.window_end
)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;

-- Owner payouts are pooled per owner: once an owner's books are closed through a month, payouts for that
-- month or earlier cannot be added, changed or removed. Legacy rows (owner_id NULL) use the car's owner.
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

CREATE TRIGGER trg_payouts_frozen_update BEFORE UPDATE ON payouts
WHEN EXISTS (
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

-- Manager payouts and reimbursements are pooled per manager: frozen before that manager's latest close.
CREATE TRIGGER trg_manager_payouts_frozen_insert BEFORE INSERT ON manager_payouts
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.role = 'manager' AND s.party_id = NEW.manager_id AND NEW.date < s.window_end
)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;

CREATE TRIGGER trg_manager_payouts_frozen_update BEFORE UPDATE ON manager_payouts
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.role = 'manager' AND (
    (s.party_id = OLD.manager_id AND OLD.date < s.window_end)
    OR (s.party_id = NEW.manager_id AND NEW.date < s.window_end)
  )
)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;

CREATE TRIGGER trg_manager_payouts_frozen_delete BEFORE DELETE ON manager_payouts
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.role = 'manager' AND s.party_id = OLD.manager_id AND OLD.date < s.window_end
)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;

CREATE TRIGGER trg_manager_reimbursements_frozen_insert BEFORE INSERT ON manager_reimbursements
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.role = 'manager' AND s.party_id = NEW.manager_id AND NEW.date < s.window_end
)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;

CREATE TRIGGER trg_manager_reimbursements_frozen_update BEFORE UPDATE ON manager_reimbursements
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.role = 'manager' AND (
    (s.party_id = OLD.manager_id AND OLD.date < s.window_end)
    OR (s.party_id = NEW.manager_id AND NEW.date < s.window_end)
  )
)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;

CREATE TRIGGER trg_manager_reimbursements_frozen_delete BEFORE DELETE ON manager_reimbursements
WHEN EXISTS (
  SELECT 1 FROM car_closing_snapshots s
  WHERE s.role = 'manager' AND s.party_id = OLD.manager_id AND OLD.date < s.window_end
)
BEGIN
  SELECT RAISE(ABORT, 'period_closed');
END;
