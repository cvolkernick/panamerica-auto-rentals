import { utilizationBlocksForCar } from "./car-blocks";
import { getOwnerPromo, listAllCars, type CarRow, type OwnerPromoSettings } from "./db";
import type { PortalD1 } from "./d1";
import {
  buildStatements,
  FEE_TIERS,
  isPromoMonth,
  monthOverlapsPromoWindow,
  promoWindow,
  PROMO_FEE_TIERS,
  statementForMonth,
  type MonthStatement,
  type StatementExpenseInput,
  type StatementPayoutInput,
  type StatementTripInput,
} from "./statement";
import type { PayoutWrite } from "./validate";
import { applyMonthLocks, expandPaymentTrips } from "./payout-statements";
import { tripStatementDate } from "./statement";
import { listLocks } from "./statement-locks";
import { paymentInputsForTrips } from "./wheelbase-payments";
import { summarizeFleet } from "./fleet-summary";
import { carLedgerStart, DEFAULT_LEDGER_START_DATE, carViewEnd, ownerViewOwnerId } from "./ledger-start";
import { listOwnerRepayments, repaymentInputs, repaymentLines } from "./owner-repayments";
import { isMissingPayoutOwnerColumn } from "./car-history";
import { lifetimeStatementNetCents } from "./roi";
import {
  carUtilization,
  carUtilizationDetail,
  pooledUtilization,
  withReservedDays,
  type CarUtilizationCalendar,
  type IncomeTrip,
  type UtilizationBlock,
  type UtilizationTrip,
} from "./utilization";
import { monthBounds, todayEastern } from "./ledger";
import { extraMileageOf, extrasOf, ownerIncomeOf, passThroughOf, tripMoneyColumns, reimbursementOf, selectReimbursement, wheelbasePartlyPaid, wheelbaseRenterDueCents } from "./reimbursements";

export type PayoutRow = {
  id: number;
  /** Storage car. Null after migration 0049 when that car was removed; the payout stays with the owner. */
  car_id: number | null;
  period_month: string;
  paid_date: string;
  amount_cents: number;
  note: string | null;
  created_at: string;
  created_by: number;
};

type StatementTripRow = {
  id: number;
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
  extra_mileage_cents?: number | null;
  gross_cents?: number | null;
  pending_payout_cents: number | null;
  has_pending: number;
};

type StatementExpenseRow = {
  id: number;
  entry_date: string;
  category: string;
  amount_cents: number;
  note: string | null;
};

const PAYOUT_COLUMNS = "id, car_id, period_month, paid_date, amount_cents, note, created_at, created_by";

/**
 * Record a payout. `ownerId` is the owner it was paid to (migration 0022 payouts.owner_id): the row stays
 * that owner's even if the car that stores it later changes owner. Before 0022 the column is skipped.
 */
export async function insertPayout(
  db: PortalD1,
  carId: number,
  payout: PayoutWrite,
  actorId: number,
  ownerId?: number
): Promise<number> {
  if (ownerId !== undefined) {
    try {
      const result = await db
        .prepare(
          `INSERT INTO payouts (car_id, period_month, paid_date, amount_cents, note, created_by, owner_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(carId, payout.periodMonth, payout.paidDate, payout.amountCents, payout.note, actorId, ownerId)
        .run();
      return Number(result.meta.last_row_id);
    } catch (error) {
      if (!isMissingPayoutOwnerColumn(error)) throw error;
    }
  }
  const result = await db
    .prepare(
      `INSERT INTO payouts (car_id, period_month, paid_date, amount_cents, note, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(carId, payout.periodMonth, payout.paidDate, payout.amountCents, payout.note, actorId)
    .run();
  return Number(result.meta.last_row_id);
}

export async function getPayout(db: PortalD1, carId: number, id: number): Promise<PayoutRow | null> {
  return db
    .prepare(`SELECT ${PAYOUT_COLUMNS} FROM payouts WHERE id = ? AND car_id = ?`)
    .bind(id, carId)
    .first<PayoutRow>();
}

/** Payouts that count: period month on or after the car's ledger start month. */
export async function listPayouts(db: PortalD1, carId: number): Promise<PayoutRow[]> {
  const startMonth = (await carLedgerStart(db, carId)).slice(0, 7);
  const result = await db
    .prepare(
      `SELECT ${PAYOUT_COLUMNS} FROM payouts WHERE car_id = ? AND period_month >= ? ORDER BY period_month, paid_date, id`
    )
    .bind(carId, startMonth)
    .all<PayoutRow>();
  return result.results;
}

export async function deletePayout(db: PortalD1, carId: number, id: number): Promise<boolean> {
  const result = await db
    .prepare(`DELETE FROM payouts WHERE id = ? AND car_id = ?`)
    .bind(id, carId)
    .run();
  return result.meta.changes > 0;
}

/** Delete a payout that belongs to this owner, even if its storage car was later removed. */
export async function deleteOwnerPayout(db: PortalD1, ownerId: number, id: number): Promise<boolean> {
  try {
    const result = await db
      .prepare(
        `DELETE FROM payouts
         WHERE id = ?
           AND (owner_id = ? OR (owner_id IS NULL AND car_id IN (SELECT id FROM cars WHERE owner_id = ?)))`
      )
      .bind(id, ownerId, ownerId)
      .run();
    return result.meta.changes > 0;
  } catch (error) {
    if (!isMissingPayoutOwnerColumn(error)) throw error;
  }
  const result = await db
    .prepare(`DELETE FROM payouts WHERE id = ? AND car_id IN (SELECT id FROM cars WHERE owner_id = ?)`)
    .bind(id, ownerId)
    .run();
  return result.meta.changes > 0;
}

export function payoutJson(row: PayoutRow): StatementPayoutInput & { carId: number | null; createdAt: string } {
  return {
    id: Number(row.id),
    carId: row.car_id === null || row.car_id === undefined ? null : Number(row.car_id),
    periodMonth: row.period_month,
    paidDate: row.paid_date,
    amountCents: Number(row.amount_cents),
    note: row.note,
    createdAt: row.created_at,
  };
}

/**
 * Only rows on or after the car's ledger start feed the statement, so the first
 * statement month opens at zero. Earlier rows stay stored (see ledger-start.ts).
 */
async function statementInputs(
  db: PortalD1,
  carId: number,
  promoInput: OwnerPromoSettings | string | null = null,
  today: string = todayEastern()
) {
  const promo: OwnerPromoSettings =
    typeof promoInput === "string" || promoInput === null
      ? { promoFirstMonth: promoInput, promoStartDate: null }
      : promoInput;
  const ledgerStart = await carLedgerStart(db, carId);
  const startMonth = ledgerStart.slice(0, 7);
  // Owner view: a past owner's statements stop at the end of their window (A1b). Open = no cap.
  const viewEnd = (await carViewEnd(db, carId)) ?? "9999-12-31";
  const ready = await tripMoneyColumns(db);
  const [trips, expenses, allPayouts] = await Promise.all([
    db
      .prepare(
        selectReimbursement(
          `SELECT id, platform, external_trip_id, start_date, end_date, status, counts_as_income,
                payout_cents, tax_cents, delivery_cents, reimbursement_cents, pending_payout_cents, has_pending, gross_cents
         FROM trips WHERE car_id = ? AND COALESCE(end_date, start_date) >= ? AND COALESCE(end_date, start_date) < ?
         ORDER BY COALESCE(end_date, start_date), id`,
          ready
        )
      )
      .bind(carId, ledgerStart, viewEnd)
      .all<StatementTripRow>(),
    db
      .prepare(
        `SELECT id, entry_date, category, amount_cents, note
         FROM expenses WHERE car_id = ? AND entry_date >= ? AND entry_date < ? ORDER BY entry_date, id`
      )
      .bind(carId, ledgerStart, viewEnd)
      .all<StatementExpenseRow>(),
    listPayouts(db, carId),
  ]);
  const payouts = allPayouts.filter((row) => row.period_month >= startMonth && `${row.period_month}-01` < viewEnd);
  const tripInputs: StatementTripInput[] = trips.results.map((row) => ({
    id: Number(row.id),
    platform: row.platform,
    externalTripId: row.external_trip_id,
    startDate: row.start_date,
    endDate: row.end_date,
    status: row.status,
    countsAsIncome: Number(row.counts_as_income) === 1,
    // Owner income: delivery and reimbursements (tolls, gas, EV charging) are inside payout but are not the owner's.
    incomeCents: ownerIncomeOf(row),
    reimbursementCents: reimbursementOf(row),
    extraMileageCents: extraMileageOf(row),
    hasPending: Number(row.has_pending) === 1,
    pendingPayoutCents: row.pending_payout_cents === null ? null : Number(row.pending_payout_cents),
    passThroughCents: passThroughOf(row),
    partlyPaid: wheelbasePartlyPaid(row),
    renterDueCents: wheelbaseRenterDueCents(row),
  }));
  // FE-76: Wheelbase trips from the cutover count by deposit month, one line per month with money.
  const expandedTrips = expandPaymentTrips(tripInputs, await paymentInputsForTrips(db, tripInputs), {
    today,
    floor: ledgerStart,
    promoFirstMonth: promo.promoFirstMonth,
    promoStartDate: promo.promoStartDate,
  }).filter((trip) => {
    const date = tripStatementDate(trip);
    return date >= ledgerStart && date < viewEnd;
  });
  const expenseInputs: StatementExpenseInput[] = expenses.results.map((row) => ({
    id: Number(row.id),
    entryDate: row.entry_date,
    category: row.category,
    amountCents: Number(row.amount_cents),
    note: row.note,
  }));
  const payoutInputs: StatementPayoutInput[] = payouts.map((row) => ({
    id: Number(row.id),
    periodMonth: row.period_month,
    paidDate: row.paid_date,
    amountCents: Number(row.amount_cents),
    note: row.note,
  }));
  return { ledgerStart, trips: expandedTrips, expenses: expenseInputs, payouts: payoutInputs };
}

/**
 * Trips that can touch utilization: anything that ends on or after the ledger start (a trip
 * that starts earlier but runs past it is clipped) and starts on or before today.
 */
async function utilizationTrips(db: PortalD1, carId: number, ledgerStart: string, today: string) {
  const result = await db
    .prepare(
      `SELECT start_date, end_date, status FROM trips
       WHERE car_id = ? AND start_date <= ? AND COALESCE(end_date, start_date) >= ?`
    )
    .bind(carId, today, ledgerStart)
    .all<{ start_date: string; end_date: string | null; status: string | null }>();
  return result.results.map(
    (row): UtilizationTrip => ({ startDate: row.start_date, endDate: row.end_date, status: row.status })
  );
}

/** Lifetime and selected-month utilization for one car. `today` is Eastern, injectable for tests. */
export async function carUtilizationFor(
  db: PortalD1,
  carId: number,
  month: string,
  today: string = todayEastern()
) {
  const ledgerStart = await carLedgerStart(db, carId);
  // Owner view: a past owner's utilization stops on the last day of their window.
  const viewEnd = await carViewEnd(db, carId);
  if (viewEnd !== null && viewEnd <= today) today = previousDay(viewEnd);
  return carUtilization(await utilizationTrips(db, carId, ledgerStart, today), { ledgerStart, month, today });
}

/**
 * Admin car page bundle for one month: utilization, idle and service days, ADR, and calendar days.
 * Reads trips only. Service days come from the `blocks` a caller passes (tests do).
 * `today` is Eastern, injectable for tests.
 */
type UtilizationTripRow = {
  start_date: string;
  end_date: string | null;
  status: string | null;
  counts_as_income: number;
  payout_cents: number;
  tax_cents: number | null;
  delivery_cents: number | null;
  reimbursement_cents?: number | null;
  extras_cents?: number | null;
  gross_cents?: number | null;
  platform?: string | null;
};

function incomeTripFromRow(row: UtilizationTripRow): IncomeTrip {
  return {
    startDate: row.start_date,
    endDate: row.end_date,
    status: row.status,
    countsAsIncome: Number(row.counts_as_income) === 1,
    payoutCents: Number(row.payout_cents),
    taxCents: row.tax_cents === null ? null : Number(row.tax_cents),
    deliveryCents: row.delivery_cents === null || row.delivery_cents === undefined ? null : Number(row.delivery_cents),
    reimbursementCents: reimbursementOf(row) + extrasOf(row),
    grossCents: row.gross_cents === null || row.gross_cents === undefined ? null : Number(row.gross_cents),
    platform: row.platform ?? null,
  };
}

const UTILIZATION_TRIP_COLUMNS =
  "platform, start_date, end_date, status, counts_as_income, payout_cents, tax_cents, delivery_cents, reimbursement_cents, gross_cents";

export async function carUtilizationDetailFor(
  db: PortalD1,
  carId: number,
  month: string,
  today: string = todayEastern(),
  blocks: readonly UtilizationBlock[] = []
) {
  const ledgerStart = await carLedgerStart(db, carId);
  const result = await db
    .prepare(
      `SELECT ${selectReimbursement(UTILIZATION_TRIP_COLUMNS, await tripMoneyColumns(db))} FROM trips
       WHERE car_id = ? AND start_date <= ? AND COALESCE(end_date, start_date) >= ?`
    )
    .bind(carId, today, ledgerStart)
    .all<UtilizationTripRow>();
  return carUtilizationDetail(result.results.map(incomeTripFromRow), blocks, { ledgerStart, month, today });
}

/**
 * Same figures as carUtilizationDetailFor for the month, plus upcoming reservations: trips that
 * start after today are loaded too, and the future days they cover come back as "reserved".
 * Read-only; the booked, idle, service and ADR numbers are identical to carUtilizationDetailFor.
 */
export async function carUtilizationCalendarFor(
  db: PortalD1,
  carId: number,
  month: string,
  today: string = todayEastern(),
  blocks?: readonly UtilizationBlock[]
): Promise<CarUtilizationCalendar> {
  const ledgerStart = await carLedgerStart(db, carId);
  const { end } = monthBounds(month);
  const result = await db
    .prepare(
      `SELECT ${selectReimbursement(UTILIZATION_TRIP_COLUMNS, await tripMoneyColumns(db))} FROM trips
       WHERE car_id = ? AND start_date < ? AND COALESCE(end_date, start_date) >= ?`
    )
    .bind(carId, end, ledgerStart)
    .all<UtilizationTripRow>();
  const trips = result.results.map(incomeTripFromRow);
  // FE-156: with no explicit blocks, load the car's car_blocks (migration 0044; none before it is applied).
  const carBlocks = blocks ?? (await utilizationBlocksForCar(db, carId));
  return withReservedDays(carUtilizationDetail(trips, carBlocks, { ledgerStart, month, today }), trips);
}

/** The per-car statement carries no payout lines: payouts live on the owner's fleet summary. */
export type CarMonthStatement = Omit<
  MonthStatement,
  "paidCents" | "endingBalanceCents" | "payoutDueCents" | "overpaidCents" | "payouts"
>;

function carView(statement: MonthStatement): CarMonthStatement {
  return {
    month: statement.month,
    openingBalanceCents: statement.openingBalanceCents,
    incomeCents: statement.incomeCents,
    extraMileageCents: statement.extraMileageCents,
    expenseCents: statement.expenseCents,
    managementFeeCents: statement.managementFeeCents,
    closingBalanceCents: statement.closingBalanceCents,
    open: statement.open,
    trips: statement.trips,
    expenses: statement.expenses,
    adjustments: statement.adjustments ?? [],
  };
}

function historyRow(statement: MonthStatement) {
  return {
    month: statement.month,
    openingBalanceCents: statement.openingBalanceCents,
    incomeCents: statement.incomeCents,
    extraMileageCents: statement.extraMileageCents,
    expenseCents: statement.expenseCents,
    managementFeeCents: statement.managementFeeCents,
    closingBalanceCents: statement.closingBalanceCents,
    open: statement.open,
  };
}

/**
 * One car's statements, oldest first. Built without payouts: a car's running balance is its
 * own net only. Payouts are owner-level and are subtracted in the fleet summary.
 */
async function promoMonthForCar(db: PortalD1, car: CarRow): Promise<OwnerPromoSettings> {
  const ownerId = ownerViewOwnerId(db) ?? Number(car.owner_id);
  return getOwnerPromo(db, ownerId);
}

async function carMonths(db: PortalD1, car: CarRow, month: string, currentMonth: string) {
  const promoFirstMonth = await promoMonthForCar(db, car);
  const inputs = await statementInputs(db, Number(car.id), promoFirstMonth);
  const { ledgerStart } = inputs;
  const lastMonth = month > currentMonth ? month : currentMonth;
  let statements = buildStatements({
    trips: inputs.trips,
    expenses: inputs.expenses,
    payouts: [],
    lastMonth,
    currentMonth,
    promoFirstMonth: promoFirstMonth.promoFirstMonth,
    promoStartDate: promoFirstMonth.promoStartDate,
  });
  // FE-76: a car month locked at the amount paid (income minus fee) stays there; the difference moves on.
  const locks = (await listLocks(db, "car", Number(car.id))).filter((lock) => lock.month >= ledgerStart.slice(0, 7));
  if (locks.length > 0) {
    const adjustments = applyMonthLocks(
      statements.map((row) => ({ month: row.month, cents: row.incomeCents - row.managementFeeCents })),
      locks
    );
    if (adjustments.length > 0) {
      statements = buildStatements({
        trips: inputs.trips,
        expenses: inputs.expenses,
        payouts: [],
        lastMonth,
        currentMonth,
        adjustments,
        promoFirstMonth: promoFirstMonth.promoFirstMonth,
    promoStartDate: promoFirstMonth.promoStartDate,
      });
    }
  }
  return { ledgerStart, promo: promoFirstMonth, statements, statement: statementForMonth(statements, month, currentMonth) };
}

/** FE-76: a car's per-month income minus fee, before any month lock (for the lock admin action). */
export async function carUnlockedMonthNets(db: PortalD1, car: CarRow, currentMonth: string) {
  const promoFirstMonth = await promoMonthForCar(db, car);
  const inputs = await statementInputs(db, Number(car.id), promoFirstMonth);
  return buildStatements({
    trips: inputs.trips,
    expenses: inputs.expenses,
    payouts: [],
    lastMonth: currentMonth,
    currentMonth,
    promoFirstMonth: promoFirstMonth.promoFirstMonth,
    promoStartDate: promoFirstMonth.promoStartDate,
  }).map((row) => ({ month: row.month, cents: row.incomeCents - row.managementFeeCents }));
}

/**
 * Lifetime net earnings under management: the running car net through the latest
 * counted month. This is the last per-car statement closing balance.
 *
 * carMonths passes payouts: [], so the closing balance is income minus expenses
 * minus the management fee and does not subtract payouts. Rows before the car's
 * ledger start never enter the statement. An empty history is zero.
 */
export async function lifetimeStatementCarNet(
  db: PortalD1,
  car: CarRow,
  currentMonth: string
): Promise<{ lifetimeNetCents: number; ledgerStartDate: string }> {
  const { ledgerStart, statements } = await carMonths(db, car, currentMonth, currentMonth);
  return {
    ledgerStartDate: ledgerStart,
    lifetimeNetCents: lifetimeStatementNetCents(statements),
  };
}

/**
 * Closing totals for one car through a month (car history A2 closing snapshots). Read through ownerViewDb()
 * so the totals cover only that owner's window. Payouts are pooled per owner and are not in these totals.
 */
export async function carStatementTotals(db: PortalD1, car: CarRow, throughMonth: string, currentMonth: string) {
  const { ledgerStart, statements } = await carMonths(db, car, throughMonth, currentMonth);
  const months = statements
    .filter((row) => row.month <= throughMonth)
    .map((row) => ({
      month: row.month,
      incomeCents: row.incomeCents,
      expenseCents: row.expenseCents,
      managementFeeCents: row.managementFeeCents,
      closingBalanceCents: row.closingBalanceCents,
    }));
  const sum = (key: "incomeCents" | "expenseCents" | "managementFeeCents") =>
    months.reduce((total, row) => total + row[key], 0);
  const incomeCents = sum("incomeCents");
  const expenseCents = sum("expenseCents");
  const feeCents = sum("managementFeeCents");
  return { ledgerStart, months, incomeCents, expenseCents, feeCents, netCents: incomeCents - expenseCents - feeCents };
}

export type PromoWindowJson = { startDate: string; lastDate: string };

/**
 * Statement promo callout fields. When the rolling 30-day start date (0046) is set it governs: promoApplied
 * means this statement month overlaps [start, start + 30 days), and promoWindow gives the window's first and
 * last day. Otherwise the legacy first-month rule (0045) applies unchanged and promoWindow is null.
 */
export function promoView(
  month: string,
  promo: OwnerPromoSettings
): { promoStartDate: string | null; promoWindow: PromoWindowJson | null; promoApplied: boolean } {
  const window = promoWindow(promo.promoStartDate);
  if (window) {
    return {
      promoStartDate: window.startDate,
      promoWindow: { startDate: window.startDate, lastDate: window.lastDate },
      promoApplied: monthOverlapsPromoWindow(month, window.startDate),
    };
  }
  return { promoStartDate: null, promoWindow: null, promoApplied: isPromoMonth(month, promo.promoFirstMonth) };
}

/** One car only. Callers check admin access or owner_id before calling. */
export async function carStatement(db: PortalD1, car: CarRow, month: string, currentMonth: string) {
  const { ledgerStart, promo, statements, statement } = await carMonths(db, car, month, currentMonth);
  const utilization = await carUtilizationFor(db, Number(car.id), month);
  const view = promoView(month, promo);
  const { promoApplied } = view;
  // Rolling window months can mix promo, prorated and standard trips, so they keep the standard tier table.
  const activeTiers = promoApplied && !view.promoWindow ? PROMO_FEE_TIERS : FEE_TIERS;
  return {
    car: {
      id: Number(car.id),
      year: Number(car.year),
      make: car.make,
      model: car.model,
      licensePlate: car.license_plate,
    },
    month,
    currentMonth,
    ledgerStartDate: ledgerStart,
    promoFirstMonth: promo.promoFirstMonth,
    ...view,
    utilization,
    feeTiers: activeTiers.map((tier) => ({
      label: tier.label,
      minDays: tier.minDays,
      maxDays: Number.isFinite(tier.maxDays) ? tier.maxDays : null,
      bps: tier.bps,
    })),
    rules: {
      attribution:
        "A trip counts entirely in the month it ends. Direct bookings from November 1, 2026 count in the month each payment was deposited. Expenses count in the month they are dated.",
      fee: view.promoWindow
        ? `The management fee is figured per trip on its counted income, before expenses, and is booked as the last expense of the month. 50% first-30-days owner promo: trip days from ${view.promoWindow.startDate} through ${view.promoWindow.lastDate} are charged 50% off standard rates across all of this owner's cars; trips that cross the start or the end of that window are prorated by day. From January 1, 2027, extra mileage is 100% owner income and is left out of the management-fee base.`
        : promoApplied
        ? "The management fee is figured per trip on its counted income, before expenses, and is booked as the last expense of the month. First-month owner promo applied for this month: management fees are 50% off standard rates. From January 1, 2027, extra mileage is 100% owner income and is left out of the management-fee base."
        : "The management fee is figured per trip on its counted income, before expenses, and is booked as the last expense of the month. From January 1, 2027, extra mileage is 100% owner income and is left out of the management-fee base.",
      start: `Money counts from ${ledgerStart}. Earlier trips and expenses stay on file but do not count, so the first month opens at $0.00.`,
      carry: "Each car keeps its own running net. Shortfalls and surplus carry into the next month.",
    },
    statement: carView(statement),
    history: statements.map(historyRow),
  };
}

/**
 * One owner's payouts, oldest first. Since migration 0022 a payout belongs to payouts.owner_id (legacy NULL
 * rows: the owner of the car that stores them), so a car that changes owner leaves its stored payouts with
 * the owner they were paid to. Each row counts from its car's ledger start month (the plain ledger start,
 * not the current owner's window start: the car may now belong to someone else). Before 0022: the payouts
 * stored on the owner's current cars, as before.
 */
export async function listOwnerPayouts(db: PortalD1, cars: CarRow[], ownerId?: number): Promise<PayoutRow[]> {
  const owner = ownerId ?? (cars[0] ? Number(cars[0].owner_id) : undefined);
  let rows: PayoutRow[] | null = null;
  if (owner !== undefined) {
    try {
      rows = (
        await db
          .prepare(
            `SELECT p.id, p.car_id, p.period_month, p.paid_date, p.amount_cents, p.note, p.created_at, p.created_by
             FROM payouts p LEFT JOIN cars c ON c.id = p.car_id
             WHERE (p.owner_id = ? OR (p.owner_id IS NULL AND c.owner_id = ?))
               AND p.period_month >= substr(COALESCE(c.ledger_start_date, ?), 1, 7)`
          )
          .bind(owner, owner, DEFAULT_LEDGER_START_DATE)
          .all<PayoutRow>()
      ).results;
    } catch (error) {
      if (!isMissingPayoutOwnerColumn(error)) throw error;
    }
  }
  if (rows === null) rows = (await Promise.all(cars.map((car) => listPayouts(db, Number(car.id))))).flat();
  return rows.sort((a, b) =>
    a.period_month === b.period_month
      ? a.paid_date === b.paid_date
        ? Number(a.id) - Number(b.id)
        : a.paid_date < b.paid_date
          ? -1
          : 1
      : a.period_month < b.period_month
        ? -1
        : 1
  );
}

/** A payout by id, only if it belongs to this owner (payouts.owner_id; legacy rows: the car's owner). */
export async function getOwnerPayout(db: PortalD1, ownerId: number, payoutId: number): Promise<PayoutRow | null> {
  try {
    return await db
      .prepare(
        `SELECT p.id, p.car_id, p.period_month, p.paid_date, p.amount_cents, p.note, p.created_at, p.created_by
         FROM payouts p LEFT JOIN cars c ON c.id = p.car_id
         WHERE p.id = ? AND (p.owner_id = ? OR (p.owner_id IS NULL AND c.owner_id = ?))`
      )
      .bind(payoutId, ownerId, ownerId)
      .first<PayoutRow>();
  } catch (error) {
    if (!isMissingPayoutOwnerColumn(error)) throw error;
  }
  return db
    .prepare(
      `SELECT p.id, p.car_id, p.period_month, p.paid_date, p.amount_cents, p.note, p.created_at, p.created_by
       FROM payouts p JOIN cars c ON c.id = p.car_id WHERE p.id = ? AND c.owner_id = ?`
    )
    .bind(payoutId, ownerId)
    .first<PayoutRow>();
}

/** Owner-level payout JSON: no car id, because the payout is for the whole fleet. */
export function ownerPayoutJson(row: PayoutRow): StatementPayoutInput & { createdAt: string } {
  return {
    id: Number(row.id),
    periodMonth: row.period_month,
    paidDate: row.paid_date,
    amountCents: Number(row.amount_cents),
    note: row.note,
    createdAt: row.created_at,
  };
}

/**
 * All of one owner's cars for a month. Each car's figures come from carMonths (the same
 * builder behind the per-car statement), so the fleet reconciles to the per-car statements.
 * Callers pass only that owner's cars.
 */
export async function fleetStatement(db: PortalD1, cars: CarRow[], month: string, currentMonth: string, ownerId?: number) {
  const effectiveOwnerId = ownerId ?? ownerViewOwnerId(db) ?? (cars[0] ? Number(cars[0].owner_id) : undefined);
  const promo: OwnerPromoSettings =
    effectiveOwnerId !== undefined
      ? await getOwnerPromo(db, effectiveOwnerId)
      : { promoFirstMonth: null, promoStartDate: null };
  const view = promoView(month, promo);
  const utilizations = await Promise.all(cars.map((car) => carUtilizationFor(db, Number(car.id), month)));
  const [perCar, payouts] = await Promise.all([
    Promise.all(
      cars.map(async (car) => {
        const { statement } = await carMonths(db, car, month, currentMonth);
        return {
          car: {
            id: Number(car.id),
            year: Number(car.year),
            make: car.make,
            model: car.model,
            licensePlate: car.license_plate,
          },
          statement,
        };
      })
    ),
    listOwnerPayouts(db, cars, ownerId),
  ]);
  // Owner repayments (0022) count in the pooled balance; null before the migration (no change).
  const repaymentRows = ownerId === undefined ? null : await listOwnerRepayments(db, ownerId);
  const summary = summarizeFleet({
    month,
    cars: perCar,
    payouts: payouts.map(ownerPayoutJson),
    ...(repaymentRows ? { repayments: repaymentInputs(repaymentRows) } : {}),
  });
  return {
    currentMonth,
    promoFirstMonth: promo.promoFirstMonth,
    ...view,
    ...summary,
    cars: summary.cars.map((row, index) => ({ ...row, utilization: utilizations[index] })),
    utilization: {
      lifetime: pooledUtilization(utilizations.map((item) => item.lifetime)),
      month: pooledUtilization(utilizations.map((item) => item.month)),
    },
    payouts: {
      ...summary.payouts,
      all: payouts.map(ownerPayoutJson),
    },
    ...(repaymentRows && summary.repayments
      ? { repayments: { ...summary.repayments, all: repaymentLines(repaymentRows) } }
      : {}),
  };
}

function previousDay(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

/**
 * Admin business financials (migration 0033): the management fee every car's statements book, summed across the
 * fleet per statement month, oldest first. Same carMonths figures as the per-car statements (ledger start, Wheelbase
 * payment months), read on the plain admin binding. Months with no fee are left out.
 */
export async function fleetManagementFeesByMonth(
  db: PortalD1,
  currentMonth: string
): Promise<{ month: string; feeCents: number }[]> {
  const byMonth = new Map<string, number>();
  for (const car of await listAllCars(db)) {
    const { statements } = await carMonths(db, car, currentMonth, currentMonth);
    for (const row of statements) {
      if (row.month > currentMonth || row.managementFeeCents === 0) continue;
      byMonth.set(row.month, (byMonth.get(row.month) ?? 0) + row.managementFeeCents);
    }
  }
  return [...byMonth.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([month, feeCents]) => ({ month, feeCents }));
}
