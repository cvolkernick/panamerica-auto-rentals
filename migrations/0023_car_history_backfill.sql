-- Backfill for car history (slice A1; plan section 2c). Deterministic and idempotent: it only touches cars
-- that have no car_assignment_history row yet, and payouts whose owner_id is still NULL.
--
-- Guard first: the run-log insert below aborts the apply (CHECK constraint) before any data changes if a
-- car without history has a CLOSED manager assignment (this backfill models only open ones) or already has
-- owner_since set (its earlier owner is unknown). Production as of 2026-12-06 12:59 PM ET: 7 cars,
-- 5 manager assignments, all open; 0 payouts.
--
-- Per car without history:
--   first = the earliest date any record of the car carries: creation day (Eastern, EST offset), first trip
--           start, first expense, first legacy ledger row, first payout month, first manager assignment,
--           the ledger start (NULL = the 2026-11-01 default, as for new cars in 0022). Trips stored before the 2026-11-01 ledger start are inside the window, so
--           nothing is orphaned. What owners see does not change: reads still clamp by ledger start and
--           owner_since.
--   No open manager, or the manager's open assignment starts on `first`: one open row [first, open).
--   Open manager starting later: a closed row [first, manager start) with no manager, then an open row
--           [manager start, open) with the manager. Either way each car ends with exactly one open row.
-- owner_since is not touched (NULL stays NULL, which is what "no owner change recorded" means).
--
-- Apply after 0022, with wrangler d1 execute --file, only in the prod change window Grok orders.
-- Post-checks (read-only): one open row per car; open rows with a manager = open manager assignments;
--   SELECT COUNT(*) FROM payouts WHERE owner_id IS NULL;  -- 0
-- Rollback: DELETE is refused by the history guard on purpose. Before any transfer, drop the triggers
-- from 0022 first, then DELETE FROM car_assignment_history WHERE start_kind = 'backfill'.

INSERT INTO car_history_backfill_runs (closed_manager_assignments, cars_with_owner_since, cars_without_history)
VALUES (
  (SELECT COUNT(*) FROM car_manager_assignments a
    WHERE a.end_date IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM car_assignment_history h WHERE h.car_id = a.car_id)),
  (SELECT COUNT(*) FROM cars c
    WHERE c.owner_since IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM car_assignment_history h WHERE h.car_id = c.id)),
  (SELECT COUNT(*) FROM cars c
    WHERE NOT EXISTS (SELECT 1 FROM car_assignment_history h WHERE h.car_id = c.id))
);

-- One statement, so both rows of a split car are planned before either is written.
INSERT INTO car_assignment_history (
  car_id, owner_id, manager_id, start_date, end_date, start_kind, end_kind, reason, end_reason, closed_at
)
SELECT car_id, owner_id, manager_id, start_date, end_date, 'backfill', end_kind,
       'backfill 2026-12 (no prior history)', end_reason,
       CASE WHEN end_date IS NULL THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END
FROM (
  -- Open row.
  SELECT b.id AS car_id, b.owner_id, b.manager_id,
         CASE WHEN b.manager_start IS NOT NULL AND b.manager_start > b.first THEN b.manager_start ELSE b.first END AS start_date,
         NULL AS end_date, NULL AS end_kind, NULL AS end_reason
  FROM (
    SELECT c.id, c.owner_id, a.manager_id, a.start_date AS manager_start,
           min(
             COALESCE(date(c.created_at, '-5 hours'), '9999-12-31'),
             COALESCE((SELECT MIN(t.start_date) FROM trips t WHERE t.car_id = c.id), '9999-12-31'),
             COALESCE((SELECT MIN(e.entry_date) FROM expenses e WHERE e.car_id = c.id), '9999-12-31'),
             COALESCE((SELECT MIN(l.entry_date) FROM car_ledger l WHERE l.car_id = c.id), '9999-12-31'),
             COALESCE((SELECT MIN(p.period_month) || '-01' FROM payouts p WHERE p.car_id = c.id), '9999-12-31'),
             COALESCE((SELECT MIN(m.start_date) FROM car_manager_assignments m WHERE m.car_id = c.id), '9999-12-31'),
             COALESCE(c.ledger_start_date, '2026-11-01')
           ) AS first
    FROM cars c
    LEFT JOIN car_manager_assignments a ON a.car_id = c.id AND a.end_date IS NULL
    WHERE NOT EXISTS (SELECT 1 FROM car_assignment_history h WHERE h.car_id = c.id)
  ) b
  UNION ALL
  -- Closed no-manager row before a later manager start.
  SELECT b.id, b.owner_id, NULL, b.first, b.manager_start, 'manager_transfer', 'backfill: manager assigned'
  FROM (
    SELECT c.id, c.owner_id, a.start_date AS manager_start,
           min(
             COALESCE(date(c.created_at, '-5 hours'), '9999-12-31'),
             COALESCE((SELECT MIN(t.start_date) FROM trips t WHERE t.car_id = c.id), '9999-12-31'),
             COALESCE((SELECT MIN(e.entry_date) FROM expenses e WHERE e.car_id = c.id), '9999-12-31'),
             COALESCE((SELECT MIN(l.entry_date) FROM car_ledger l WHERE l.car_id = c.id), '9999-12-31'),
             COALESCE((SELECT MIN(p.period_month) || '-01' FROM payouts p WHERE p.car_id = c.id), '9999-12-31'),
             COALESCE((SELECT MIN(m.start_date) FROM car_manager_assignments m WHERE m.car_id = c.id), '9999-12-31'),
             COALESCE(c.ledger_start_date, '2026-11-01')
           ) AS first
    FROM cars c
    JOIN car_manager_assignments a ON a.car_id = c.id AND a.end_date IS NULL
    WHERE NOT EXISTS (SELECT 1 FROM car_assignment_history h WHERE h.car_id = c.id)
  ) b
  WHERE b.manager_start > b.first
);

-- Payouts belong to the owner of the car that stored them (no owner has changed yet).
UPDATE payouts
SET owner_id = (SELECT c.owner_id FROM cars c WHERE c.id = payouts.car_id)
WHERE owner_id IS NULL;
