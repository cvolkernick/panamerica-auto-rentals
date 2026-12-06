/**
 * Ledger start date: the first day that counts toward a car's money.
 *
 * Panamerica started running cars through the portal in November 2026
 * (Chris, 2026-11-26). Trips, expenses, and payouts dated before a car's
 * ledger start stay in the database, untouched, but every money and report
 * path ignores them: balances, opening balances, statements, month, to-date
 * and all-time totals, the owner view, and the manager view. November 2026
 * therefore opens at zero for every car.
 *
 * Re-importing a trip dated before the start updates its stored row (the
 * import is idempotent) but cannot change any balance, because the report
 * queries never read it.
 *
 * Per car: cars.ledger_start_date (migration 0011) is nullable. NULL means
 * the default below, applied here in code, so every car starts on 2026-11-01
 * without rewriting any row. The column is read defensively: before 0011 is
 * applied, every car gets the default, so deploy order does not matter.
 */
import type { PortalD1 } from "./d1";

export const DEFAULT_LEDGER_START_DATE = "2026-11-01";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** YYYY-MM-DD. Rows dated on this day count; rows before it do not. */
export function ledgerStartDate(stored?: string | null): string {
  return stored && ISO_DATE.test(stored) ? stored : DEFAULT_LEDGER_START_DATE;
}

export function isMissingLedgerStartColumn(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such column:?\s*(\w+\.)?ledger_start_date/i.test(message);
}

export function isMissingOwnerSinceColumn(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such column:?\s*(\w+\.)?owner_since/i.test(message);
}

/**
 * Owner-scoped ledger reset (migration 0021, Chris + Grok 2026-12-06). When a car changes owner,
 * cars.owner_since records the change date. Owner-facing reads start at the later of the car's
 * ledger start and owner_since, so a new owner never sees the previous owner's months. Admin,
 * manager and team reads never look at owner_since: balances, manager shares and admin history
 * are unchanged by a reassignment.
 *
 * The handler wraps the D1 binding with ownerViewDb() for owner routes only. Every helper that
 * calls carLedgerStart(db, ...) then gets the owner start without changing its signature.
 */
const OWNER_VIEW = new WeakSet<object>();

export function ownerViewDb(db: PortalD1): PortalD1 {
  const view: PortalD1 = { prepare: (query: string) => db.prepare(query) };
  if (db.batch) view.batch = (statements) => db.batch!(statements);
  OWNER_VIEW.add(view);
  return view;
}

export function isOwnerViewDb(db: PortalD1): boolean {
  return OWNER_VIEW.has(db);
}

/** Later of the ledger start and a valid owner_since date. */
export function ownerStartDate(ledgerStart: string | null | undefined, ownerSince: string | null | undefined): string {
  const start = ledgerStartDate(ledgerStart ?? null);
  return ownerSince && ISO_DATE.test(ownerSince) && ownerSince > start ? ownerSince : start;
}

/** owner_since to store when the owner changes: the change date, never moving an existing value backward. */
export function ownerSinceOnChange(current: string | null | undefined, changeDate: string): string {
  return current && ISO_DATE.test(current) && current > changeDate ? current : changeDate;
}

async function storedLedgerStart(db: PortalD1, carId: number): Promise<string> {
  try {
    const row = await db
      .prepare(`SELECT ledger_start_date FROM cars WHERE id = ?`)
      .bind(carId)
      .first<{ ledger_start_date: string | null }>();
    return ledgerStartDate(row?.ledger_start_date ?? null);
  } catch (error) {
    if (isMissingLedgerStartColumn(error)) return DEFAULT_LEDGER_START_DATE;
    throw error;
  }
}

/**
 * The car's ledger start, or the default when unset or before migration 0011. Through an
 * ownerViewDb() binding it is the owner start (also honouring owner_since, migration 0021).
 */
export async function carLedgerStart(db: PortalD1, carId: number): Promise<string> {
  if (!isOwnerViewDb(db)) return storedLedgerStart(db, carId);
  try {
    const row = await db
      .prepare(`SELECT ledger_start_date, owner_since FROM cars WHERE id = ?`)
      .bind(carId)
      .first<{ ledger_start_date: string | null; owner_since: string | null }>();
    return ownerStartDate(row?.ledger_start_date ?? null, row?.owner_since ?? null);
  } catch (error) {
    if (isMissingOwnerSinceColumn(error) || isMissingLedgerStartColumn(error)) return storedLedgerStart(db, carId);
    throw error;
  }
}

/**
 * Clamp an inclusive-start / exclusive-end date range so nothing before the
 * ledger start is read. A range that ends on or before the start comes back
 * empty (start === end), which every query treats as no rows.
 */
export function clampToLedgerStart(
  bounds: { start: string; end: string },
  ledgerStart: string
): { start: string; end: string } {
  const start = bounds.start > ledgerStart ? bounds.start : ledgerStart;
  return { start, end: start > bounds.end ? start : bounds.end };
}

/** Error text for a write dated before the car's ledger start. */
export function beforeLedgerStartMessage(ledgerStart: string): string {
  return `This date is before this car's ledger start (${ledgerStart}).`;
}

/**
 * Expense and payout writes dated before the car's ledger start would be saved
 * but never count, so they are rejected. Returns validation fields, or null.
 */
export async function ledgerStartGuard(
  db: PortalD1,
  carId: number,
  dates: { entryDate?: string; periodMonth?: string; paidDate?: string }
): Promise<Record<string, string> | null> {
  const ledgerStart = await carLedgerStart(db, carId);
  const fields: Record<string, string> = {};
  if (dates.entryDate !== undefined && dates.entryDate < ledgerStart) {
    fields.entryDate = beforeLedgerStartMessage(ledgerStart);
  }
  if (dates.periodMonth !== undefined && dates.periodMonth < ledgerStart.slice(0, 7)) {
    fields.periodMonth = beforeLedgerStartMessage(ledgerStart);
  }
  if (dates.paidDate !== undefined && dates.paidDate < ledgerStart) {
    fields.paidDate = beforeLedgerStartMessage(ledgerStart);
  }
  return Object.keys(fields).length > 0 ? fields : null;
}
