/**
 * Owner car windows: the ONE place that decides which cars an owner sees and from what date.
 *
 * Every owner-facing read (the owner portal v1 analytics endpoints, and the classic owner money
 * routes through carLedgerStart on an ownerViewDb binding) takes its car list and date bounds from
 * ownerCarWindows(). Nothing else on an owner path reads cars.owner_since.
 *
 * Since migration 0022 (car history, A1) windows come from car_assignment_history: every car the owner
 * holds or ever held, each bounded by their assignment dates. A past window (or a retired car) has an
 * `end` and readOnly = true, so a past owner keeps read-only access to their own period and nothing
 * outside it; the current owner's window starts at their assignment date. One car can carry more than one
 * window for the same owner (held, transferred away, held again).
 *
 * Before 0022 a window comes from cars.owner_id plus cars.owner_since (migration 0021): the current
 * owner of each car, starting at the later of the ledger start and owner_since, open-ended and
 * writable.
 *
 * Read defensively like the rest of the portal: before 0021 the start is the ledger start; before
 * 0011 it is the code default.
 */
import type { PortalD1 } from "./d1";
import { historyPartyWindows } from "./car-history";
import { isMissingLedgerStartColumn, isMissingOwnerSinceColumn, ownerStartDate } from "./ledger-start";

export type OwnerCarWindow = {
  carId: number;
  /** YYYY-MM-DD, inclusive: the first day this owner sees. */
  start: string;
  /** YYYY-MM-DD, exclusive: the first day this owner no longer sees. null = open (current owner). */
  end: string | null;
  /** true for a past window: reads only, every write is refused. */
  readOnly: boolean;
};

type WindowRow = { id: number; ledger_start_date?: string | null; owner_since?: string | null };

const COLUMN_VARIANTS = ["ledger_start_date, owner_since", "ledger_start_date", ""];

/** Every car window for one owner, ordered by car id. The session owner id is the only bound identity. */
export async function ownerCarWindows(db: PortalD1, ownerId: number): Promise<OwnerCarWindow[]> {
  const fromHistory = await historyPartyWindows(db, "owner", ownerId);
  if (fromHistory !== null) return fromHistory;
  let rows: WindowRow[] = [];
  for (let i = 0; i < COLUMN_VARIANTS.length; i += 1) {
    const extra = COLUMN_VARIANTS[i] ? `, ${COLUMN_VARIANTS[i]}` : "";
    try {
      rows = (await db.prepare(`SELECT id${extra} FROM cars WHERE owner_id = ? ORDER BY id`).bind(ownerId).all<WindowRow>()).results;
      break;
    } catch (error) {
      const missing = isMissingOwnerSinceColumn(error) || isMissingLedgerStartColumn(error);
      if (i === COLUMN_VARIANTS.length - 1 || !missing) throw error;
    }
  }
  return rows.map((row) => ({
    carId: Number(row.id),
    start: ownerStartDate(row.ledger_start_date ?? null, row.owner_since ?? null),
    end: null,
    readOnly: false,
  }));
}

/**
 * One car's window for this owner, or null when the owner has no window on it (route answers 404). When the
 * owner held the car more than once, the open (writable) window wins, else the latest past one.
 */
export async function ownerCarWindow(db: PortalD1, ownerId: number, carId: number): Promise<OwnerCarWindow | null> {
  const mine = (await ownerCarWindows(db, ownerId)).filter((w) => w.carId === carId);
  return mine.find((w) => !w.readOnly) ?? mine[mine.length - 1] ?? null;
}

/** Is a YYYY-MM-DD date inside the window? */
export function inWindow(window: Pick<OwnerCarWindow, "start" | "end">, date: string): boolean {
  return date >= window.start && (window.end === null || date < window.end);
}

/** Is any day of a YYYY-MM month inside the window? (payout periods are months) */
export function monthInWindow(window: Pick<OwnerCarWindow, "start" | "end">, month: string): boolean {
  return month >= window.start.slice(0, 7) && (window.end === null || `${month}-01` < window.end);
}
