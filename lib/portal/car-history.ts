/**
 * Car history and record retention, slice A1 (migrations 0022 and 0023; plan:
 * /workspace/car-transfer-retention/PLAN.md). Chris 2026-12-06: no record is ever lost when a car moves to a
 * new owner, moves to a new manager, or leaves the fleet.
 *
 * car_assignment_history holds one row per (owner, manager) segment of a car's life: start inclusive, end
 * exclusive, NULL end = open, at most one open row per car. The database enforces the rules with triggers
 * (0022), so no route, import, connector or later feature can bypass them:
 *   - a car's owner_id changes only after an open history row for the new owner exists (same batch);
 *   - history rows, closing snapshots and owner repayments are never rewritten or deleted (one exception:
 *     the history of a mistaken car with no records at all, deleted together with that car);
 *   - money rows dated inside a closed window are frozen, and a retired car takes no new dated rows.
 * Trigger aborts surface as SQLite errors whose message is the code; guardConflictCode maps them to 409s.
 *
 * A1 has no transfer or retire endpoint (that is A2, with the reconcile check and the closing snapshots).
 * Until then the existing admin car PATCH still changes owners, and now records the change here, in the
 * same D1 batch as the cars update. Code reads defensively: before 0022 everything behaves
 * exactly as before; with 0022 but before the 0023 backfill an owner change is refused (migration_pending).
 */
import type { D1Prepared, PortalD1 } from "./d1";
import { ledgerStartDate } from "./ledger-start";

/** RAISE(ABORT, ...) codes from migration 0022's triggers. */
export const HISTORY_GUARD_CODES = [
  "owner_change_requires_history",
  "retire_requires_history",
  "history_is_permanent",
  "snapshot_is_permanent",
  "repayment_is_permanent",
  "repayment_reversal_mismatch",
  "period_closed",
  "car_retired",
] as const;
export type HistoryGuardCode = (typeof HISTORY_GUARD_CODES)[number];

export function guardConflictCode(error: unknown): HistoryGuardCode | null {
  const message = error instanceof Error ? error.message : String(error);
  for (const code of HISTORY_GUARD_CODES) {
    if (new RegExp(`(^|[^a-z_])${code}([^a-z_]|$)`).test(message)) return code;
  }
  return null;
}

export function isMissingHistoryTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:?\s*(main\.)?car_assignment_history/i.test(message);
}

/** True for the error when migration 0022's payouts.owner_id column is not there yet. */
export function isMissingPayoutOwnerColumn(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such column:?\s*(\w+\.)?owner_id/i.test(message);
}

export type HistoryRow = {
  id: number;
  car_id: number;
  owner_id: number;
  manager_id: number | null;
  start_date: string;
  end_date: string | null;
  start_kind: string;
  end_kind: string | null;
  reason: string | null;
  end_reason: string | null;
  created_by: number | null;
  created_at: string;
  closed_by: number | null;
  closed_at: string | null;
};

const HISTORY_COLUMNS =
  "id, car_id, owner_id, manager_id, start_date, end_date, start_kind, end_kind, reason, end_reason, created_by, created_at, closed_by, closed_at";

/** The car's open segment; null when none (0023 not applied); "missing_table" before 0022. */
export async function openSegment(db: PortalD1, carId: number): Promise<HistoryRow | null | "missing_table"> {
  try {
    return await db
      .prepare(`SELECT ${HISTORY_COLUMNS} FROM car_assignment_history WHERE car_id = ? AND end_date IS NULL`)
      .bind(carId)
      .first<HistoryRow>();
  } catch (error) {
    if (isMissingHistoryTable(error)) return "missing_table";
    throw error;
  }
}

/** All segments of a car, oldest first. Empty before 0022. */
export async function carHistory(db: PortalD1, carId: number): Promise<HistoryRow[]> {
  try {
    const result = await db
      .prepare(`SELECT ${HISTORY_COLUMNS} FROM car_assignment_history WHERE car_id = ? ORDER BY start_date, id`)
      .bind(carId)
      .all<HistoryRow>();
    return result.results;
  } catch (error) {
    if (isMissingHistoryTable(error)) return [];
    throw error;
  }
}

/**
 * Close the open segment and open the new owner's segment on `date` (same manager). Test-seed helper (transfer-owner writes the same shape itself, with closing snapshots). Run these BEFORE the cars update in one batch: the owner trigger requires the new
 * open row to exist first.
 */
export function ownerChangeStatements(
  db: PortalD1,
  input: { segment: HistoryRow; newOwnerId: number; date: string; actorId: number; reason: string }
): D1Prepared[] {
  // Returns: close the open segment, open the new owner's segment, pin legacy payouts to the old owner.
  const { segment, newOwnerId, date, actorId, reason } = input;
  return [
    db
      .prepare(
        `UPDATE car_assignment_history
            SET end_date = ?, end_kind = 'owner_transfer', end_reason = ?, closed_by = ?,
                closed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id = ? AND end_date IS NULL`
      )
      .bind(date, reason, actorId, segment.id),
    db
      .prepare(
        `INSERT INTO car_assignment_history (car_id, owner_id, manager_id, start_date, start_kind, reason, created_by)
         VALUES (?, ?, ?, ?, 'owner_transfer', ?, ?)`
      )
      .bind(segment.car_id, newOwnerId, segment.manager_id, date, reason, actorId),
    // Legacy payouts with no owner_id follow the car's current owner; pin them to the outgoing owner first
    // so they stay with the owner they were paid to.
    db
      .prepare(`UPDATE payouts SET owner_id = ? WHERE car_id = ? AND owner_id IS NULL`)
      .bind(segment.owner_id, segment.car_id),
  ];
}

export const MANAGER_ROUTE_REASON = "admin manager assignment";

/**
 * Keep history in step with the manager assign / reassign / end routes (A2): close the open segment on `date`
 * and open the same owner's segment with the new manager (null = no manager), in the caller's batch. Nothing
 * when 0022 is not applied, the manager is unchanged, or the date is before the open segment (history is
 * never rewritten backward; car_manager_assignments stays the manager's read and pay source either way).
 */
export async function managerChangeStatements(
  db: PortalD1,
  carId: number,
  managerId: number | null,
  date: string,
  actorId: number
): Promise<D1Prepared[]> {
  const segment = await openSegment(db, carId);
  if (!segment || segment === "missing_table") return [];
  const current = segment.manager_id === null ? null : Number(segment.manager_id);
  if (current === managerId || date < segment.start_date) return [];
  return [
    db
      .prepare(
        `UPDATE car_assignment_history
            SET end_date = ?, end_kind = 'manager_transfer', end_reason = ?, closed_by = ?,
                closed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id = ? AND end_date IS NULL`
      )
      .bind(date, MANAGER_ROUTE_REASON, actorId, segment.id),
    db
      .prepare(
        `INSERT INTO car_assignment_history (car_id, owner_id, manager_id, start_date, start_kind, reason, created_by)
         VALUES (?, ?, ?, ?, 'manager_transfer', ?, ?)`
      )
      .bind(carId, segment.owner_id, managerId, date, MANAGER_ROUTE_REASON, actorId),
  ];
}

/** True when the car is retired (0022); false before the migration. */
export async function carIsRetired(db: PortalD1, carId: number): Promise<boolean> {
  try {
    const row = await db.prepare(`SELECT status FROM cars WHERE id = ?`).bind(carId).first<{ status: string | null }>();
    return row?.status === "retired";
  } catch (error) {
    if (/no such column:\s*status/i.test(error instanceof Error ? error.message : String(error))) return false;
    throw error;
  }
}

/** The mistaken-car delete: its only history row goes with it (the 0022 trigger refuses any other case). */
export function deleteCarHistoryStatement(db: PortalD1, carId: number): D1Prepared {
  return db.prepare(`DELETE FROM car_assignment_history WHERE car_id = ?`).bind(carId);
}

export async function runBatch(db: PortalD1, statements: D1Prepared[]): Promise<unknown[]> {
  if (typeof db.batch !== "function") throw new Error("d1_batch_required");
  return db.batch(statements);
}

// ---------------------------------------------------------------------------------------------------
// Party windows from history (Chris 2026-12-06 3:39 PM ET): everything historical stays viewable by whoever
// the car was under at the time, read-only once their window has ended. Consecutive segments of the same
// party on the same car merge (an owner whose manager changed keeps one window); zero-length segments
// (same-day corrections) hold no days and are dropped. Windows are clamped to the car's ledger start; a car's
// first segment also covers older stored rows, so it starts at the ledger start. Owner callers go through
// ownerCarWindows (owner-car-windows.ts); manager callers through managerCarWindows (party-windows.ts).
// ---------------------------------------------------------------------------------------------------

/** One visible stretch of one car for one party. start inclusive, end exclusive (null = open). */
export type HistoryWindow = { carId: number; start: string; end: string | null; readOnly: boolean };

export type SegmentInput = {
  car_id: number;
  start_date: string;
  end_date: string | null;
  /** The car's earliest history start (its first segment). */
  first_start: string;
  ledger_start_date: string | null;
  status: string | null;
};

/** Pure: merge one party's history segments into clamped windows. Rows may come in any order. */
export function mergePartyWindows(rows: SegmentInput[]): HistoryWindow[] {
  const sorted = [...rows].sort((a, b) =>
    a.car_id !== b.car_id ? a.car_id - b.car_id : a.start_date < b.start_date ? -1 : a.start_date > b.start_date ? 1 : 0
  );
  const out: HistoryWindow[] = [];
  let last: (HistoryWindow & { rawEnd: string | null }) | null = null;
  for (const row of sorted) {
    if (row.end_date !== null && row.end_date <= row.start_date) continue; // zero-length: no days held
    const carId = Number(row.car_id);
    const ledgerStart = ledgerStartDate(row.ledger_start_date);
    const rawStart = row.start_date === row.first_start ? ledgerStart : row.start_date;
    const start = rawStart > ledgerStart ? rawStart : ledgerStart;
    const retired = row.status === "retired";
    if (last && last.carId === carId && last.rawEnd !== null && last.rawEnd === row.start_date) {
      last.rawEnd = row.end_date;
      last.end = row.end_date;
      last.readOnly = row.end_date !== null || retired;
      continue;
    }
    if (last) out.push(strip(last));
    last = { carId, start, end: row.end_date, rawEnd: row.end_date, readOnly: row.end_date !== null || retired };
  }
  if (last) out.push(strip(last));
  // A window that ends on or before the ledger start shows nothing.
  return out.filter((w) => w.end === null || w.end > w.start);
}

function strip(w: HistoryWindow & { rawEnd: string | null }): HistoryWindow {
  return { carId: w.carId, start: w.start, end: w.end, readOnly: w.readOnly };
}

/** The party's windows from car_assignment_history, or null before migration 0022 (caller falls back). */
export async function historyPartyWindows(
  db: PortalD1,
  partyType: "owner" | "manager",
  partyId: number
): Promise<HistoryWindow[] | null> {
  const column = partyType === "owner" ? "owner_id" : "manager_id";
  try {
    const rows = (
      await db
        .prepare(
          `SELECT h.car_id, h.start_date, h.end_date, c.ledger_start_date, c.status,
                  (SELECT MIN(f.start_date) FROM car_assignment_history f WHERE f.car_id = h.car_id) AS first_start
           FROM car_assignment_history h JOIN cars c ON c.id = h.car_id
           WHERE h.${column} = ?
           ORDER BY h.car_id, h.start_date, h.id`
        )
        .bind(partyId)
        .all<SegmentInput>()
    ).results;
    return mergePartyWindows(rows);
  } catch (error) {
    if (isMissingHistoryTable(error)) return null;
    throw error;
  }
}
