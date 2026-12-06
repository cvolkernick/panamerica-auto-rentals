/**
 * Owner-scoped batch loaders for the analytics read model (slice 1).
 *
 * Every statement joins `cars` and filters `c.owner_id = ?` with the session owner id as the only
 * identity bound. No car id from the client, and no id list built from client input, reaches SQL.
 * One query per table regardless of how many cars the owner has. After loading, assertOwned makes
 * the whole request fail closed if any row is not on one of the owner's cars.
 *
 * Optional schema is read defensively, like the rest of the portal: before migration 0011 the
 * ledger start is the code default; before 0018 no expense has a receipt.
 */
import type { PortalD1 } from "./d1";
import { isMissingSchema } from "./receipts";
import { isMissingPayoutOwnerColumn } from "./car-history";
import { DEFAULT_LEDGER_START_DATE, isMissingLedgerStartColumn, isMissingOwnerSinceColumn, ownerStartDate } from "./ledger-start";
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
  ledger_start_date?: string | null;
  owner_since?: string | null;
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
  /** payouts.owner_id, or the storing car's owner for legacy rows (migration 0022 path only). */
  paid_owner_id?: number;
};

// Owner start = the later of the car's ledger start and owner_since (migration 0021); see ledger-start.ts.
// Fallbacks keep the routes working before 0021 (ledger start only) and before 0011 (the default).
const START_VARIANTS = [
  `MAX(COALESCE(c.ledger_start_date, '${DEFAULT_LEDGER_START_DATE}'), COALESCE(c.owner_since, ''))`,
  `COALESCE(c.ledger_start_date, '${DEFAULT_LEDGER_START_DATE}')`,
  `'${DEFAULT_LEDGER_START_DATE}'`,
];

function isMissingStartColumn(error: unknown): boolean {
  return isMissingOwnerSinceColumn(error) || isMissingLedgerStartColumn(error);
}

/** Runs the query with the owner start, falling back one step per missing column. */
async function withLedgerStart<T>(run: (start: string) => Promise<T>): Promise<T> {
  for (let i = 0; i < START_VARIANTS.length - 1; i += 1) {
    try {
      return await run(START_VARIANTS[i]);
    } catch (error) {
      if (!isMissingStartColumn(error)) throw error;
    }
  }
  return run(START_VARIANTS[START_VARIANTS.length - 1]);
}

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

async function loadCars(db: PortalD1, ownerId: number): Promise<OwnerCarInput[]> {
  const columns = ["ledger_start_date, owner_since", "ledger_start_date", ""];
  let rows: CarRowOut[] = [];
  for (let i = 0; i < columns.length; i += 1) {
    const extra = columns[i] ? `, ${columns[i]}` : "";
    try {
      rows = (
        await db
          .prepare(
            `SELECT id, year, make, model, color, license_plate${extra}
             FROM cars WHERE owner_id = ? ORDER BY year DESC, make, model, id`
          )
          .bind(ownerId)
          .all<CarRowOut>()
      ).results;
      break;
    } catch (error) {
      if (i === columns.length - 1 || !isMissingStartColumn(error)) throw error;
    }
  }
  return rows.map((row) => ({
    id: Number(row.id),
    year: Number(row.year),
    make: row.make,
    model: row.model,
    color: row.color,
    licensePlate: row.license_plate,
    ledgerStart: ownerStartDate(row.ledger_start_date ?? null, row.owner_since ?? null),
  }));
}

async function loadTrips(db: PortalD1, ownerId: number): Promise<TripRowOut[]> {
  return withLedgerStart(async (start) =>
    (
      await db
        .prepare(
          `SELECT t.id, t.car_id, t.platform, t.external_trip_id, t.start_date, t.end_date, t.status,
                  t.counts_as_income, t.payout_cents, t.tax_cents, t.delivery_cents
           FROM trips t JOIN cars c ON c.id = t.car_id
           WHERE c.owner_id = ? AND COALESCE(t.end_date, t.start_date) >= ${start}
           ORDER BY COALESCE(t.end_date, t.start_date), t.id`
        )
        .bind(ownerId)
        .all<TripRowOut>()
    ).results
  );
}

async function loadExpenses(db: PortalD1, ownerId: number): Promise<ExpenseRowOut[]> {
  return withLedgerStart(async (start) => {
    try {
      return (
        await db
          .prepare(
            `SELECT e.id, e.car_id, e.entry_date, e.category, e.amount_cents, e.note,
                    e.file_id, f.name AS file_name, f.content_type AS file_type, f.size_bytes AS file_size
             FROM expenses e JOIN cars c ON c.id = e.car_id
             LEFT JOIN expense_files f ON f.id = e.file_id
             WHERE c.owner_id = ? AND e.entry_date >= ${start}
             ORDER BY e.entry_date, e.id`
          )
          .bind(ownerId)
          .all<ExpenseRowOut>()
      ).results;
    } catch (error) {
      if (!isMissingSchema(error) || isMissingStartColumn(error)) throw error;
      // Before migration 0018: no receipts exist.
      return (
        await db
          .prepare(
            `SELECT e.id, e.car_id, e.entry_date, e.category, e.amount_cents, e.note
             FROM expenses e JOIN cars c ON c.id = e.car_id
             WHERE c.owner_id = ? AND e.entry_date >= ${start}
             ORDER BY e.entry_date, e.id`
          )
          .bind(ownerId)
          .all<ExpenseRowOut>()
      ).results;
    }
  });
}

/**
 * Since migration 0022 a payout belongs to payouts.owner_id (legacy NULL rows: the car's owner), so payouts
 * stay with the owner they were paid to after a car changes owner. Rows count from the storing car's plain
 * ledger start month (not the current owner's owner_since). Before 0022: the payouts on the owner's cars.
 */
async function loadPayouts(db: PortalD1, ownerId: number): Promise<{ rows: PayoutRowOut[]; byOwner: boolean }> {
  try {
    const rows = (
      await db
        .prepare(
          `SELECT p.id, p.car_id, p.period_month, p.paid_date, p.amount_cents,
                  COALESCE(p.owner_id, c.owner_id) AS paid_owner_id
           FROM payouts p LEFT JOIN cars c ON c.id = p.car_id
           WHERE (p.owner_id = ? OR (p.owner_id IS NULL AND c.owner_id = ?))
             AND p.period_month >= substr(COALESCE(c.ledger_start_date, '${DEFAULT_LEDGER_START_DATE}'), 1, 7)
           ORDER BY p.period_month, p.paid_date, p.id`
        )
        .bind(ownerId, ownerId)
        .all<PayoutRowOut>()
    ).results;
    return { rows, byOwner: true };
  } catch (error) {
    if (!isMissingPayoutOwnerColumn(error)) throw error;
  }
  const rows = await withLedgerStart(async (start) =>
    (
      await db
        .prepare(
          `SELECT p.id, p.car_id, p.period_month, p.paid_date, p.amount_cents
           FROM payouts p JOIN cars c ON c.id = p.car_id
           WHERE c.owner_id = ? AND p.period_month >= substr(${start}, 1, 7)
           ORDER BY p.period_month, p.paid_date, p.id`
        )
        .bind(ownerId)
        .all<PayoutRowOut>()
    ).results
  );
  return { rows, byOwner: false };
}

/**
 * Fail closed on owner payouts: every row must be paid to this owner. A payout is owner-level (never shown
 * per car), so a row stored on a car the owner no longer has is re-anchored to the owner's lowest car id.
 */
export function ownedPayoutRows(
  ownerId: number,
  carIds: ReadonlySet<number>,
  loaded: { rows: PayoutRowOut[]; byOwner: boolean }
): PayoutRowOut[] {
  if (!loaded.byOwner) {
    assertOwned(carIds, loaded.rows);
    return loaded.rows;
  }
  const anchor = Math.min(...carIds);
  return loaded.rows.map((row) => {
    if (Number(row.paid_owner_id) !== ownerId) throw new OwnerScopeViolation();
    return carIds.has(Number(row.car_id)) ? row : { ...row, car_id: anchor };
  });
}

/** One owner's cars, trips, expenses and payouts. Four queries (five before migration 0018). */
export async function loadOwnerData(db: PortalD1, ownerId: number): Promise<OwnerDataInput> {
  const cars = await loadCars(db, ownerId);
  if (cars.length === 0) return { cars, trips: [], expenses: [], payouts: [] };
  const [tripRows, expenseRows, loadedPayouts] = await Promise.all([
    loadTrips(db, ownerId),
    loadExpenses(db, ownerId),
    loadPayouts(db, ownerId),
  ]);
  const carIds = new Set(cars.map((car) => car.id));
  assertOwned(carIds, tripRows);
  assertOwned(carIds, expenseRows);
  const payoutRows = ownedPayoutRows(ownerId, carIds, loadedPayouts);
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
