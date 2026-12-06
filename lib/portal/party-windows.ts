/**
 * Party car windows: which cars, and which dates of each car, an owner or a manager may see (Chris 2026-12-06
 * 3:39 PM ET via Grok). Everything historical stays viewable by whoever the car was under at the time:
 *   - a current owner or manager sees the car from the start of their window (never before it);
 *   - a past owner or manager keeps READ-ONLY access to their own window [start, end), and nothing outside;
 *   - the last owner of a retired car keeps read-only access to their window;
 *   - writes need an open window on an active car (readOnly false): writableWindow().
 *
 * Owners: ownerCarWindows(db, ownerId) in owner-car-windows.ts is the single owner-scoping function (owner
 * portal v1); since migration 0022 it reads these windows from car_assignment_history. Managers:
 * managerCarWindows(db, managerId) below has the same shape. Both come from historyPartyWindows (car-history.ts).
 * Before 0022 each falls back to today's rules (owners: current cars from the owner start; managers: their
 * car_manager_assignments windows).
 */
import type { PortalD1 } from "./d1";
import { historyPartyWindows, type HistoryWindow } from "./car-history";
import { isMissingLedgerStartColumn, ledgerStartDate } from "./ledger-start";
import { ownerCarWindows } from "./owner-car-windows";

export type PartyType = "owner" | "manager";

/** Same shape as OwnerCarWindow: start inclusive, end exclusive (null = open), readOnly for past/retired. */
export type PartyCarWindow = HistoryWindow;

/** Every car window of one manager (managers.id), ordered by car id then start. */
export async function managerCarWindows(db: PortalD1, managerId: number): Promise<PartyCarWindow[]> {
  return (await historyPartyWindows(db, "manager", managerId)) ?? legacyManagerWindows(db, managerId);
}

/** Every car window of one owner or manager. */
export async function partyCarWindows(db: PortalD1, partyType: PartyType, partyId: number): Promise<PartyCarWindow[]> {
  return partyType === "owner" ? ownerCarWindows(db, partyId) : managerCarWindows(db, partyId);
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
export function writableWindow(windows: readonly PartyCarWindow[]): PartyCarWindow | null {
  return windows.find((w) => !w.readOnly) ?? null;
}

/** True when the date (YYYY-MM-DD) falls inside one of the windows. */
export function dateInWindows(windows: readonly PartyCarWindow[], date: string): boolean {
  return windows.some((w) => date >= w.start && (w.end === null || date < w.end));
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
