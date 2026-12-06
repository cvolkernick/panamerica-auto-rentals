/**
 * Party car windows: the single place that decides which cars, and which dates of each car, an owner or a
 * manager may see (Chris 2026-12-06 3:39 PM ET via Grok). Everything historical stays viewable by whoever
 * the car was under at the time:
 *   - a current owner or manager sees the car from the start of their window (never before it);
 *   - a past owner or manager keeps READ-ONLY access to their own window [start, end), and nothing outside;
 *   - the last owner of a retired car keeps read-only access to their window;
 *   - writes need an open window on an active car (readOnly false).
 *
 * Windows come from car_assignment_history (migration 0022). Consecutive segments of the same party on the
 * same car (for example an owner whose manager changed) merge into one window; zero-length segments (same-day
 * corrections) hold no days and are dropped. Every window is clamped to the car's ledger start; a car's first
 * segment also covers older stored rows, so it starts at the ledger start.
 *
 * Before 0022 (no history table) it falls back to today's rules: an owner's current cars from the owner start
 * (ledger start / owner_since), and a manager's car_manager_assignments windows.
 *
 * Owner portal v1 routes scope owner cars through one function so this helper can replace it.
 */
import type { PortalD1 } from "./d1";
import { isMissingHistoryTable } from "./car-history";
import { isMissingLedgerStartColumn, isMissingOwnerSinceColumn, ledgerStartDate, ownerStartDate } from "./ledger-start";

export type PartyType = "owner" | "manager";

/** One visible stretch of one car for one party. start inclusive, end exclusive (null = open). */
export type PartyCarWindow = {
  carId: number;
  start: string;
  end: string | null;
  /** True for a past window or a retired car: reads only, every write is refused. */
  readOnly: boolean;
};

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
export function mergePartyWindows(rows: SegmentInput[]): PartyCarWindow[] {
  const sorted = [...rows].sort((a, b) =>
    a.car_id !== b.car_id ? a.car_id - b.car_id : a.start_date < b.start_date ? -1 : a.start_date > b.start_date ? 1 : 0
  );
  const out: PartyCarWindow[] = [];
  let last: (PartyCarWindow & { rawEnd: string | null }) | null = null;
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

function strip(w: PartyCarWindow & { rawEnd: string | null }): PartyCarWindow {
  return { carId: w.carId, start: w.start, end: w.end, readOnly: w.readOnly };
}

/** Every car window of one owner or manager, ordered by car id then start. */
export async function partyCarWindows(db: PortalD1, partyType: PartyType, partyId: number): Promise<PartyCarWindow[]> {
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
    if (!isMissingHistoryTable(error)) throw error;
  }
  return partyType === "owner" ? legacyOwnerWindows(db, partyId) : legacyManagerWindows(db, partyId);
}

/** The windows of one car for one party (usually one; several if the party held the car more than once). */
export async function partyWindowsForCar(
  db: PortalD1,
  partyType: PartyType,
  partyId: number,
  carId: number
): Promise<PartyCarWindow[]> {
  return (await partyCarWindows(db, partyType, partyId)).filter((w) => w.carId === carId);
}

/** The party's writable (open, active) window on the car, or null: every write route must require one. */
export function writableWindow(windows: PartyCarWindow[]): PartyCarWindow | null {
  return windows.find((w) => !w.readOnly) ?? null;
}

/** True when the date (YYYY-MM-DD) falls inside one of the windows. */
export function dateInWindows(windows: PartyCarWindow[], date: string): boolean {
  return windows.some((w) => date >= w.start && (w.end === null || date < w.end));
}

async function legacyOwnerWindows(db: PortalD1, ownerId: number): Promise<PartyCarWindow[]> {
  type Row = { id: number; ledger_start_date: string | null; owner_since: string | null };
  let rows: Row[];
  try {
    rows = (
      await db.prepare(`SELECT id, ledger_start_date, owner_since FROM cars WHERE owner_id = ? ORDER BY id`).bind(ownerId).all<Row>()
    ).results;
  } catch (error) {
    if (!isMissingOwnerSinceColumn(error) && !isMissingLedgerStartColumn(error)) throw error;
    rows = (await db.prepare(`SELECT id FROM cars WHERE owner_id = ? ORDER BY id`).bind(ownerId).all<{ id: number }>()).results.map(
      (r) => ({ id: r.id, ledger_start_date: null, owner_since: null })
    );
  }
  return rows.map((r) => ({
    carId: Number(r.id),
    start: ownerStartDate(r.ledger_start_date, r.owner_since),
    end: null,
    readOnly: false,
  }));
}

async function legacyManagerWindows(db: PortalD1, managerId: number): Promise<PartyCarWindow[]> {
  type Row = { car_id: number; start_date: string; end_date: string | null; ledger_start_date: string | null };
  let rows: Row[];
  try {
    rows = (
      await db
        .prepare(
          `SELECT a.car_id, a.start_date, a.end_date, c.ledger_start_date
           FROM car_manager_assignments a JOIN cars c ON c.id = a.car_id
           WHERE a.manager_id = ? ORDER BY a.car_id, a.start_date, a.id`
        )
        .bind(managerId)
        .all<Row>()
    ).results;
  } catch (error) {
    if (!isMissingLedgerStartColumn(error)) throw error;
    rows = (
      await db
        .prepare(`SELECT car_id, start_date, end_date, NULL AS ledger_start_date FROM car_manager_assignments WHERE manager_id = ? ORDER BY car_id, start_date, id`)
        .bind(managerId)
        .all<Row>()
    ).results;
  }
  return rows
    .map((r) => {
      const ledgerStart = ledgerStartDate(r.ledger_start_date);
      return {
        carId: Number(r.car_id),
        start: r.start_date > ledgerStart ? r.start_date : ledgerStart,
        end: r.end_date,
        readOnly: r.end_date !== null,
      };
    })
    .filter((w) => w.end === null || w.end > w.start);
}
