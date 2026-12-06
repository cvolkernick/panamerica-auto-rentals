/**
 * Owner-scoped batch loaders for the analytics read model (slice 1).
 *
 * Which cars and from what date come ONLY from ownerCarWindows(db, ownerId) (owner-car-windows.ts),
 * keyed by the session owner id. Statements bind the window car ids (server-side, never from the
 * client) and the earliest window start; each row is then kept only inside its car's window.
 * One query per table regardless of how many cars the owner has. After loading, assertOwned makes
 * the whole request fail closed if any row is not on one of the owner's cars.
 *
 * Optional schema is read defensively, like the rest of the portal: before migration 0011 the
 * ledger start is the code default; before 0018 no expense has a receipt.
 */
import type { PortalD1 } from "./d1";
import { isMissingSchema } from "./receipts";
import { inWindow, monthInWindow, ownerCarWindows, type OwnerCarWindow } from "./owner-car-windows";
import type {
  OwnerCarInput,
  OwnerDataInput,
  OwnerExpenseInput,
  OwnerPayoutInput,
  OwnerTripInput,
} from "./owner-analytics";

type CarRowOut = {
  id: number;
  year: number;
  make: string;
  model: string;
  color: string;
  license_plate: string;
};

type TripRowOut = {
  id: number;
  car_id: number;
  platform: string;
  external_trip_id: string;
  start_date: string;
  end_date: string | null;
  status: string;
  counts_as_income: number;
  payout_cents: number;
  tax_cents: number | null;
  delivery_cents: number | null;
};

type ExpenseRowOut = {
  id: number;
  car_id: number;
  entry_date: string;
  category: string;
  amount_cents: number;
  note: string | null;
  file_id?: number | null;
  file_name?: string | null;
  file_type?: string | null;
  file_size?: number | null;
};

type PayoutRowOut = {
  id: number;
  car_id: number;
  period_month: string;
  paid_date: string;
  amount_cents: number;
};

export class OwnerScopeViolation extends Error {
  constructor() {
    super("owner_scope_violation");
    this.name = "OwnerScopeViolation";
  }
}

/** Fail closed: every loaded row must belong to one of the owner's cars. */
export function assertOwned(carIds: ReadonlySet<number>, rows: readonly { car_id: number }[]): void {
  for (const row of rows) {
    if (!carIds.has(Number(row.car_id))) throw new OwnerScopeViolation();
  }
}

/** `?, ?, ?` for the window car ids. The ids come from ownerCarWindows(), never from the client. */
function placeholders(n: number): string {
  return Array.from({ length: n }, () => "?").join(", ");
}

async function loadCars(db: PortalD1, windows: readonly OwnerCarWindow[]): Promise<OwnerCarInput[]> {
  const ids = windows.map((w) => w.carId);
  const rows = (
    await db
      .prepare(
        `SELECT id, year, make, model, color, license_plate
         FROM cars WHERE id IN (${placeholders(ids.length)}) ORDER BY year DESC, make, model, id`
      )
      .bind(...ids)
      .all<CarRowOut>()
  ).results;
  const byId = new Map(windows.map((w) => [w.carId, w]));
  return rows.map((row) => {
    const w = byId.get(Number(row.id))!;
    return {
      id: Number(row.id),
      year: Number(row.year),
      make: row.make,
      model: row.model,
      color: row.color,
      licensePlate: row.license_plate,
      ledgerStart: w.start,
      windowEnd: w.end,
      readOnly: w.readOnly,
    };
  });
}

async function loadTrips(db: PortalD1, ids: number[], floor: string): Promise<TripRowOut[]> {
  return (
    await db
      .prepare(
        `SELECT t.id, t.car_id, t.platform, t.external_trip_id, t.start_date, t.end_date, t.status,
                t.counts_as_income, t.payout_cents, t.tax_cents, t.delivery_cents
         FROM trips t
         WHERE t.car_id IN (${placeholders(ids.length)}) AND COALESCE(t.end_date, t.start_date) >= ?
         ORDER BY COALESCE(t.end_date, t.start_date), t.id`
      )
      .bind(...ids, floor)
      .all<TripRowOut>()
  ).results;
}

async function loadExpenses(db: PortalD1, ids: number[], floor: string): Promise<ExpenseRowOut[]> {
  try {
    return (
      await db
        .prepare(
          `SELECT e.id, e.car_id, e.entry_date, e.category, e.amount_cents, e.note,
                  e.file_id, f.name AS file_name, f.content_type AS file_type, f.size_bytes AS file_size
           FROM expenses e
           LEFT JOIN expense_files f ON f.id = e.file_id
           WHERE e.car_id IN (${placeholders(ids.length)}) AND e.entry_date >= ?
           ORDER BY e.entry_date, e.id`
        )
        .bind(...ids, floor)
        .all<ExpenseRowOut>()
    ).results;
  } catch (error) {
    if (!isMissingSchema(error)) throw error;
    // Before migration 0018: no receipts exist.
    return (
      await db
        .prepare(
          `SELECT e.id, e.car_id, e.entry_date, e.category, e.amount_cents, e.note
           FROM expenses e
           WHERE e.car_id IN (${placeholders(ids.length)}) AND e.entry_date >= ?
           ORDER BY e.entry_date, e.id`
        )
        .bind(...ids, floor)
        .all<ExpenseRowOut>()
    ).results;
  }
}

async function loadPayouts(db: PortalD1, ids: number[], floor: string): Promise<PayoutRowOut[]> {
  return (
    await db
      .prepare(
        `SELECT p.id, p.car_id, p.period_month, p.paid_date, p.amount_cents
         FROM payouts p
         WHERE p.car_id IN (${placeholders(ids.length)}) AND p.period_month >= ?
         ORDER BY p.period_month, p.paid_date, p.id`
      )
      .bind(...ids, floor.slice(0, 7))
      .all<PayoutRowOut>()
  ).results;
}

/** One owner's cars, trips, expenses and payouts. Four queries (five before migration 0018). */
export async function loadOwnerData(db: PortalD1, ownerId: number): Promise<OwnerDataInput> {
  const windows = await ownerCarWindows(db, ownerId);
  if (windows.length === 0) return { cars: [], trips: [], expenses: [], payouts: [] };
  const cars = await loadCars(db, windows);
  const ids = windows.map((w) => w.carId);
  const floor = windows.map((w) => w.start).sort()[0];
  const [allTrips, allExpenses, allPayouts] = await Promise.all([
    loadTrips(db, ids, floor),
    loadExpenses(db, ids, floor),
    loadPayouts(db, ids, floor),
  ]);
  const carIds = new Set(ids);
  assertOwned(carIds, allTrips);
  assertOwned(carIds, allExpenses);
  assertOwned(carIds, allPayouts);
  // Per-car date bounds come only from the owner's windows (start inclusive, end exclusive).
  const windowOf = new Map(windows.map((w) => [w.carId, w]));
  const tripRows = allTrips.filter((r) => inWindow(windowOf.get(Number(r.car_id))!, r.end_date ?? r.start_date));
  const expenseRows = allExpenses.filter((r) => inWindow(windowOf.get(Number(r.car_id))!, r.entry_date));
  const payoutRows = allPayouts.filter((r) => monthInWindow(windowOf.get(Number(r.car_id))!, r.period_month));
  const trips: OwnerTripInput[] = tripRows.map((row) => ({
    id: Number(row.id),
    carId: Number(row.car_id),
    platform: row.platform,
    externalTripId: row.external_trip_id,
    startDate: row.start_date,
    endDate: row.end_date,
    status: row.status,
    countsAsIncome: Number(row.counts_as_income) === 1,
    payoutCents: Number(row.payout_cents),
    taxCents: row.tax_cents === null || row.tax_cents === undefined ? null : Number(row.tax_cents),
    deliveryCents: row.delivery_cents === null || row.delivery_cents === undefined ? null : Number(row.delivery_cents),
  }));
  const expenses: OwnerExpenseInput[] = expenseRows.map((row) => ({
    id: Number(row.id),
    carId: Number(row.car_id),
    entryDate: row.entry_date,
    category: row.category,
    amountCents: Number(row.amount_cents),
    note: row.note,
    receipt:
      row.file_id !== null && row.file_id !== undefined && row.file_name && row.file_type
        ? { id: Number(row.file_id), name: row.file_name, type: row.file_type, sizeBytes: Number(row.file_size ?? 0) }
        : null,
  }));
  const payouts: OwnerPayoutInput[] = payoutRows.map((row) => ({
    id: Number(row.id),
    carId: Number(row.car_id),
    periodMonth: row.period_month,
    paidDate: row.paid_date,
    amountCents: Number(row.amount_cents),
  }));
  return { cars, trips, expenses, payouts };
}
