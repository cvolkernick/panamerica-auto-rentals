-- Car blocks: service days and calendar blocking (FE-156). Additive only: one new table and one index.
-- Nothing is backfilled and no existing table, column or row changes.
--
-- A block is an inclusive date range on one car that is not a rental:
--   kind 'service'  the car is in for service / maintenance (for example a warranty appointment)
--   kind 'blocked'  the car is held off the calendar for any other reason
-- Optional reason (short label), note (longer text), and maintenance_item_id linking the block to the
-- maintenance item it belongs to (checked in lib/portal/car-blocks.ts to belong to the same car).
--
-- On the admin car utilization calendar and the owner utilization views a block day shows as service or
-- blocked, including days after today, so an upcoming service day is visible. A booked day wins over a
-- block. Utilization (booked / available) never changes because of a block; idle days exclude block days.
--
-- Apply once, by hand, after a full D1 export and a D1 Time Travel bookmark (wrangler d1 execute --remote --file).
-- Before it is applied every page and route keeps working exactly as before (no blocks, service days 0),
-- and only a block create/delete answers 503 car_blocks_unavailable migration_pending.
--
-- Rollback:
--   DROP TABLE IF EXISTS car_blocks;

CREATE TABLE IF NOT EXISTS car_blocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  car_id INTEGER NOT NULL,
  start_date TEXT NOT NULL CHECK (start_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  end_date TEXT NOT NULL CHECK (end_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  kind TEXT NOT NULL CHECK (kind IN ('service', 'blocked')),
  reason TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 200),
  note TEXT CHECK (note IS NULL OR length(note) BETWEEN 1 AND 1000),
  maintenance_item_id INTEGER,
  -- 'admin' (portal admin session) or 'connector' (team API / MCP, with the self-asserted agent name).
  source TEXT NOT NULL CHECK (source IN ('admin', 'connector')),
  agent_name TEXT CHECK (agent_name IS NULL OR length(agent_name) BETWEEN 1 AND 80),
  created_by INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (end_date >= start_date),
  CHECK (source <> 'connector' OR agent_name IS NOT NULL),
  FOREIGN KEY (car_id) REFERENCES cars (id) ON DELETE RESTRICT,
  FOREIGN KEY (maintenance_item_id) REFERENCES maintenance_items (id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by) REFERENCES owners (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_car_blocks_car_dates ON car_blocks (car_id, start_date, end_date);
