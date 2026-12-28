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
import { getOwnerPromo, type OwnerPromoSettings } from "./db";
import { tripMoneyColumns, selectReimbursement } from "./reimbursements";
import type { PortalD1 } from "./d1";
import { utilizationBlocksForCars } from "./car-blocks";
import { isMissingSchema } from "./receipts";
import { isMissingPayoutOwnerColumn } from "./car-history";
import { DEFAULT_LEDGER_START_DATE } from "./ledger-start";
import { inWindow, monthInWindow, ownerCarWindows, type OwnerCarWindow } from "./owner-car-windows";
import { listOwnerRepayments, repaymentInputs } from "./owner-repayments";
import { paymentInputsForTrips } from "./wheelbase-payments";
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
  reimbursement_cents?: number | null;
  extras_cents?: number | null;
  gross_cents?: number | null;
  extra_mileage_cents?: number | null;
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
  car_id: number | null;
  period_month: string;
  paid_date: string;
  amount_cents: number;
  /** payouts.owner_id, or the storing car's current owner for legacy NULL rows (migration 0022 path only). */
  paid_owner_id?: number;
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
        selectReimbursement(
          `SELECT t.id, t.car_id, t.platform, t.external_trip_id, t.start_date, t.end_date, t.status,
                t.counts_as_income, t.payout_cents, t.tax_cents, t.delivery_cents, t.reimbursement_cents, t.gross_cents
         FROM trips t
         WHERE t.car_id IN (${placeholders(ids.length)}) AND COALESCE(t.end_date, t.start_date) >= ?
         ORDER BY COALESCE(t.end_date, t.start_date), t.id`,
          await tripMoneyColumns(db)
        )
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

/**
 * Since migration 0022 a payout belongs to payouts.owner_id (legacy NULL rows: the storing car's owner), so it
 * stays with the owner it was paid to after the storing car changes owner. Payouts are owner-level (pooled),
 * so they are not bounded by one car's window: rows count from the storing car's plain ledger start month.
 * Before 0022: the payouts stored on the owner's window cars (filtered by window below).
 */
async function loadPayouts(
  db: PortalD1,
  ownerId: number,
  ids: number[],
  floor: string
): Promise<{ rows: PayoutRowOut[]; byOwner: boolean }> {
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
  if (ids.length === 0) return { rows: [], byOwner: false };
  const rows = (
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
  return { rows, byOwner: false };
}

/**
 * Fail closed on owner payouts. 0022 path: every row must be paid to this owner; a row stored on a car outside
 * the owner's windows is re-anchored to the owner's lowest window car (payouts are never shown per car).
 * Before 0022: rows must be on the owner's cars and inside the car's window.
 */
export function ownedPayoutRows(
  ownerId: number,
  windows: OwnerCarWindow[],
  loaded: { rows: PayoutRowOut[]; byOwner: boolean }
): PayoutRowOut[] {
  const carIds = new Set(windows.map((w) => w.carId));
  if (!loaded.byOwner) {
    assertOwned(carIds, loaded.rows as { car_id: number }[]);
    return loaded.rows.filter((r) => r.car_id !== null && windows.some((w) => w.carId === Number(r.car_id) && monthInWindow(w, r.period_month)));
  }
  if (carIds.size === 0) {
    return loaded.rows.map((row) => {
      if (Number(row.paid_owner_id) !== ownerId) throw new OwnerScopeViolation();
      return row;
    });
  }
  const anchor = Math.min(...carIds);
  return loaded.rows.map((row) => {
    if (Number(row.paid_owner_id) !== ownerId) throw new OwnerScopeViolation();
    return row.car_id !== null && carIds.has(Number(row.car_id)) ? row : { ...row, car_id: anchor };
  });
}

/** One owner's cars, trips, expenses and payouts. Four queries (five before migration 0018). */
export async function loadOwnerData(
  db: PortalD1,
  ownerId: number,
  knownPromo?: string | null | OwnerPromoSettings
): Promise<OwnerDataInput> {
  const windows = await ownerCarWindows(db, ownerId);
  if (windows.length === 0) {
    // Payouts belong to the owner (0022/0049), so they still count after every car is gone.
    const loaded = await loadPayouts(db, ownerId, [], DEFAULT_LEDGER_START_DATE);
    const payoutRows = ownedPayoutRows(ownerId, windows, loaded);
    return {
      cars: [],
      trips: [],
      expenses: [],
      payouts: payoutRows.map((row) => ({
        id: Number(row.id),
        carId: row.car_id === null ? 0 : Number(row.car_id),
        periodMonth: row.period_month,
        paidDate: row.paid_date,
        amountCents: Number(row.amount_cents),
      })),
    };
  }
  const cars = await loadCars(db, windows);
  const ids = [...new Set(windows.map((w) => w.carId))];
  const floor = windows.map((w) => w.start).sort()[0];
  const [allTrips, allExpenses, allPayouts, repaymentRows, promoFirstMonth] = await Promise.all([
    loadTrips(db, ids, floor),
    loadExpenses(db, ids, floor),
    loadPayouts(db, ownerId, ids, floor),
    listOwnerRepayments(db, ownerId),
    knownPromo !== undefined && typeof knownPromo === "object" && knownPromo !== null
      ? Promise.resolve(knownPromo)
      : getOwnerPromo(db, ownerId).then((settings) =>
          typeof knownPromo === "string" || knownPromo === null ? { ...settings, promoFirstMonth: knownPromo } : settings
        ),
  ]);
  const carIds = new Set(ids);
  assertOwned(carIds, allTrips);
  assertOwned(carIds, allExpenses);
  // Per-car date bounds come only from the owner's windows (start inclusive, end exclusive). A car can
  // have more than one window for the same owner (held, transferred away, held again).
  const inCarWindow = (carId: number, date: string) => windows.some((w) => w.carId === carId && inWindow(w, date));
  const tripRows = allTrips.filter((r) => inCarWindow(Number(r.car_id), r.end_date ?? r.start_date));
  const expenseRows = allExpenses.filter((r) => inCarWindow(Number(r.car_id), r.entry_date));
  const payoutRows = ownedPayoutRows(ownerId, windows, allPayouts);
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
    grossCents: row.gross_cents === null || row.gross_cents === undefined ? null : Number(row.gross_cents),
    reimbursementCents: Math.max(0, Number(row.reimbursement_cents ?? 0)) + Math.max(0, Number(row.extras_cents ?? 0)),
    extraMileageCents: Math.max(0, Number(row.extra_mileage_cents ?? 0)),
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
    carId: row.car_id === null ? 0 : Number(row.car_id),
    periodMonth: row.period_month,
    paidDate: row.paid_date,
    amountCents: Number(row.amount_cents),
  }));
  // FE-76: stored Wheelbase payments, so owner analytics count by deposit month like the statement.
  const payments = await paymentInputsForTrips(db, trips);
  // FE-156: service / blocked days for these cars (car_blocks, migration 0044; empty before it is applied).
  const blocks = (await utilizationBlocksForCars(db, ids)).filter((block) =>
    windows.some(
      (w) => w.carId === block.carId && block.startDate < (w.end ?? "9999-12-31") && block.endDate >= w.start
    )
  );
  // Owner repayments (0022) are the owner's own entries; they count in the pooled balance.
  return repaymentRows
    ? { cars, trips, expenses, payouts, repayments: repaymentInputs(repaymentRows), payments, blocks, ...promoFirstMonth }
    : { cars, trips, expenses, payouts, payments, blocks, ...promoFirstMonth };
}
