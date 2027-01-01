/**
 * Manager view, phase 2 (docs/manager-role.md). Read-only except maintenance on a car this
 * manager currently manages (Chris, 2026-12-12) and expense requests for a car during this
 * manager's assignment dates (FE-25). Auth writes live in login.ts and invite.ts.
 *
 * The caller has authenticated the session. The manager role is the managers row whose
 * account_id is this account. Every car read is limited to this manager's own
 * car_manager_assignments windows (start inclusive, end exclusive). Manager JSON never
 * carries owner name, owner email, payouts, or guest data; a car carries ownerId only.
 *
 *   GET /api/portal/manager                          share, rates, assignments, accrued share
 *   GET /api/portal/manager/cars                     cars this manager has or had, with windows
 *   GET /api/portal/manager/cars/:id                 one car with its windows (404 if never assigned)
 *   GET /api/portal/manager/cars/:id/statement?month trips, earnings, expenses inside the windows
 *   GET /api/portal/manager/cars/:id/ledger?month    car ledger rows inside the windows (no payouts)
 */
import { withCarInsurance, withOneCarInsurance } from "./car-insurance";
import { withCarPhotos } from "./car-photos";
import { extraMileageOf, extrasOf, ownerIncomeOf, passThroughOf, tripMoneyColumns, reimbursementOf, selectReimbursement, wheelbasePartlyPaid, wheelbaseRenterDueCents } from "./reimbursements";
import { archiveResponse, listCarSnapshots, parseArchiveFormat, snapshotVerified } from "./car-archive";
import type { PortalD1 } from "./d1";
import { forbidden, json, validationError } from "./http";
import { currentMonthEastern, monthBounds, todayEastern } from "./ledger";
import { carLedgerStart, clampToLedgerStart } from "./ledger-start";
import {
  assignmentCovers,
  findManagerRole,
  listRates,
  managerShareCents,
  rateJson,
  rateOn,
  tripsForCars,
  buildManagerAccrual,
  type ManagerRow,
  type RateRow,
} from "./managers";
import { isManagerMaintenancePath, routeManagerMaintenance } from "./maintenance-routes";
import { isManagerExpensePath, routeManagerExpenses } from "./manager-expense-requests";
import type { PortalEnv } from "./env";
import { managerCarWindows } from "./party-windows";
import { feeForTrip, nextMonth, tripStatementMonth, type StatementTripInput } from "./statement";
import { getCarOwnerPromo } from "./db";
import { expandPaymentTrips } from "./payout-statements";
import { paymentInputsForTrips } from "./wheelbase-payments";
import { parseLedgerMonth } from "./validate";

export const MANAGER_API_PREFIX = "/api/portal/manager";

export type Window = { startDate: string; endDate: string | null };

type AssignmentRow = {
  id: number;
  car_id: number;
  start_date: string;
  end_date: string | null;
};

/** Car columns a manager may see. No owner join: no owner name or email can leak. */
type ManagerCarRow = {
  id: number;
  owner_id: number;
  year: number;
  make: string;
  model: string;
  color: string;
  license_plate: string;
  vin: string;
};

export function isManagerPath(path: string): boolean {
  return path === MANAGER_API_PREFIX || path.startsWith(`${MANAGER_API_PREFIX}/`);
}

/** True when the date falls in any window [start, end). */
export function inWindows(windows: Window[], date: string): boolean {
  return windows.some((w) => assignmentCovers({ start_date: w.startDate, end_date: w.endDate }, date));
}

/** Windows cut to [start, end) of one month. Windows that miss the month drop out. */
export function clipWindows(windows: Window[], bounds: { start: string; end: string }): Window[] {
  const out: Window[] = [];
  for (const w of windows) {
    const start = w.startDate > bounds.start ? w.startDate : bounds.start;
    const endRaw = w.endDate ?? bounds.end;
    const end = endRaw < bounds.end ? endRaw : bounds.end;
    if (start < end) out.push({ startDate: start, endDate: end });
  }
  return out;
}

/** Months (YYYY-MM) a manager may open for a car, oldest first, capped at the current month. */
export function windowMonths(windows: Window[], currentMonth: string): string[] {
  const months = new Set<string>();
  for (const w of windows) {
    let month = w.startDate.slice(0, 7);
    // Exclusive end: the last covered day is the day before end_date.
    const lastDay = w.endDate ? previousDay(w.endDate) : null;
    const last = lastDay ? lastDay.slice(0, 7) : currentMonth;
    const stop = last < currentMonth ? last : currentMonth;
    while (month <= stop) {
      months.add(month);
      month = nextMonth(month);
    }
  }
  return [...months].sort();
}

function previousDay(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const prev = new Date(Date.UTC(y, m - 1, d - 1));
  return prev.toISOString().slice(0, 10);
}

function notFound(): Response {
  return json({ error: "not_found" }, 404);
}

function readOnly(): Response {
  return json({ error: "method_not_allowed", reason: "manager_view_read_only" }, 405, { allow: "GET" });
}

function parsePathId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

async function myAssignments(db: PortalD1, managerId: number): Promise<AssignmentRow[]> {
  const result = await db
    .prepare(
      `SELECT id, car_id, start_date, end_date FROM car_manager_assignments
        WHERE manager_id = ? ORDER BY start_date, id`
    )
    .bind(managerId)
    .all<AssignmentRow>();
  return result.results;
}

/**
 * Car read scope (A1b): this manager's windows from managerCarWindows() (car_assignment_history, or
 * car_manager_assignments before 0022), current and past, keyed by car. Every manager route is GET, so a
 * past window is read-only by construction.
 */
async function myCarWindows(db: PortalD1, managerId: number): Promise<Map<number, Window[]>> {
  const map = new Map<number, Window[]>();
  for (const window of await managerCarWindows(db, managerId)) {
    const list = map.get(window.carId) ?? [];
    list.push({ startDate: window.start, endDate: window.end });
    map.set(window.carId, list);
  }
  return map;
}

async function managerCar(db: PortalD1, carId: number): Promise<ManagerCarRow | null> {
  return db
    .prepare(
      `SELECT id, owner_id, year, make, model, color, license_plate, vin FROM cars WHERE id = ?`
    )
    .bind(carId)
    .first<ManagerCarRow>();
}

export function managerCarJson(row: ManagerCarRow, windows: Window[]) {
  return {
    id: Number(row.id),
    ownerId: Number(row.owner_id),
    year: Number(row.year),
    make: row.make,
    model: row.model,
    color: row.color,
    licensePlate: row.license_plate,
    vin: row.vin,
    windows,
    current: windows.some((w) => w.endDate === null),
    months: windowMonths(windows, currentMonthEastern()),
  };
}

function managerSelfJson(row: ManagerRow, rates: RateRow[], today: string) {
  const sorted = [...rates].sort((a, b) => (a.effective_from < b.effective_from ? -1 : 1));
  return {
    id: Number(row.id),
    name: row.name,
    shareBps: rateOn(sorted, today),
    rates: sorted.map(rateJson),
  };
}

type TripRow = {
  id: number;
  platform: string;
  external_trip_id: string | null;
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
};

type ExpenseRow = {
  id: number;
  entry_date: string;
  category: string;
  amount_cents: number;
  note: string | null;
};

type LedgerRow = {
  id: number;
  entry_date: string;
  type: string;
  amount_cents: number;
  note: string | null;
};

async function statementJson(
  db: PortalD1,
  carId: number,
  month: string,
  windows: Window[],
  rates: RateRow[]
) {
  const bounds = monthBounds(month);
  const scoped = clipWindows(windows, bounds);
  // Rows before the car's ledger start never count (see ledger-start.ts).
  const [ledgerFloor, promoFirstMonth] = await Promise.all([
    carLedgerStart(db, carId),
    getCarOwnerPromo(db, carId),
  ]);
  const counted = clampToLedgerStart(bounds, ledgerFloor);
  const ready = await tripMoneyColumns(db);
  const [trips, expenses] = await Promise.all([
    db
      .prepare(
        selectReimbursement(
          `SELECT id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents, tax_cents, delivery_cents, reimbursement_cents, gross_cents
           FROM trips WHERE car_id = ? AND COALESCE(end_date, start_date) >= ? AND start_date < ?
           ORDER BY COALESCE(end_date, start_date), id`,
          ready
        )
      )
      .bind(carId, ledgerFloor, counted.end)
      .all<TripRow>(),
    db
      .prepare(
        `SELECT id, entry_date, category, amount_cents, note
           FROM expenses WHERE car_id = ? AND entry_date >= ? AND entry_date < ? ORDER BY entry_date, id`
      )
      .bind(carId, counted.start, counted.end)
      .all<ExpenseRow>(),
  ]);
  // A trip belongs to whoever managed the car on its start date (same rule as accrual).
  // FE-76: trips are loaded from the ledger floor and kept by the month they count in, so a Wheelbase trip
  // from the cutover shows its deposit-month line here. Other trips still count in their end month.
  const rawTrips: StatementTripInput[] = trips.results
    .filter((row) => inWindows(windows, row.start_date))
    .map((row) => {
      const deliveryCents = row.delivery_cents === null || row.delivery_cents === undefined ? 0 : Number(row.delivery_cents);
      const reimbursementCents = reimbursementOf(row) + extrasOf(row);
      return {
        id: Number(row.id),
        platform: row.platform,
        externalTripId: row.external_trip_id ?? "",
        startDate: row.start_date,
        endDate: row.end_date,
        status: row.status,
        countsAsIncome: Number(row.counts_as_income) === 1,
        incomeCents: ownerIncomeOf(row),
        deliveryCents,
        reimbursementCents,
        extraMileageCents: extraMileageOf(row),
        hasPending: false,
        pendingPayoutCents: null,
        passThroughCents: passThroughOf(row),
        partlyPaid: wheelbasePartlyPaid(row),
        renterDueCents: wheelbaseRenterDueCents(row),
      };
    });
  const lines = expandPaymentTrips(rawTrips, await paymentInputsForTrips(db, rawTrips), {
    today: todayEastern(),
    floor: ledgerFloor,
    ...promoFirstMonth,
  });
  const monthLines = lines
    .filter((trip) => tripStatementMonth(trip) === month && trip.startDate < counted.end)
    .filter((trip) => {
      const date = trip.statementDate ?? trip.endDate ?? trip.startDate;
      return date >= counted.start && date < counted.end;
    });
  const tripRows = monthLines
    .map((trip) => {
      const fee = feeForTrip(trip, promoFirstMonth);
      const deliveryCents = trip.deliveryCents ?? 0;
      const countedDeliveryCents = fee.countsAsIncome ? Math.max(0, deliveryCents) : 0;
      const shareBps = fee.feeCents !== 0 || countedDeliveryCents > 0 ? rateOn(rates, trip.startDate) ?? 0 : 0;
      const deliveryShareCents = managerShareCents(countedDeliveryCents, shareBps);
      const feeShare = fee.feeCents < 0 ? -managerShareCents(-fee.feeCents, shareBps) : managerShareCents(fee.feeCents, shareBps);
      return {
        id: trip.id,
        platform: trip.platform,
        startDate: trip.startDate,
        endDate: trip.endDate,
        status: trip.status,
        countsAsIncome: fee.countsAsIncome,
        incomeCents: fee.countsAsIncome ? trip.incomeCents : 0,
        days: fee.days,
        feeRateBps: fee.feeRateBps,
        feeCents: fee.feeCents,
        deliveryCents: countedDeliveryCents,
        shareBps,
        shareCents: feeShare + deliveryShareCents,
        deliveryShareCents,
      };
    });
  const expenseRows = expenses.results
    .filter((row) => inWindows(scoped, row.entry_date))
    .map((row) => ({
      id: Number(row.id),
      entryDate: row.entry_date,
      category: row.category,
      amountCents: Number(row.amount_cents),
      note: row.note,
    }));
  return {
    carId,
    month,
    windows: scoped,
    trips: tripRows,
    expenses: expenseRows,
    totals: {
      // A payment-based trip is counted once (in its end month), though it can have a line in several months.
      tripCount: monthLines.filter((trip) => !(trip as { payment?: { countsAsTrip: boolean } }).payment || (trip as { payment: { countsAsTrip: boolean } }).payment.countsAsTrip).length,
      incomeCents: tripRows.reduce((sum, t) => sum + t.incomeCents, 0),
      expenseCents: expenseRows.reduce((sum, e) => sum + e.amountCents, 0),
      feeCents: tripRows.reduce((sum, t) => sum + t.feeCents, 0),
      shareCents: tripRows.reduce((sum, t) => sum + t.shareCents, 0),
    },
  };
}

async function ledgerJson(db: PortalD1, carId: number, windows: Window[], month: string | null) {
  const bounds = month ? monthBounds(month) : null;
  const scoped = bounds ? clipWindows(windows, bounds) : windows;
  const ledgerStart = await carLedgerStart(db, carId);
  const counted = bounds ? clampToLedgerStart(bounds, ledgerStart) : null;
  // Payout rows are owner payouts: they stay out of the manager view.
  const result = counted
    ? await db
        .prepare(
          `SELECT id, entry_date, type, amount_cents, note FROM car_ledger
            WHERE car_id = ? AND type <> 'payout' AND entry_date >= ? AND entry_date < ?
            ORDER BY entry_date, id`
        )
        .bind(carId, counted.start, counted.end)
        .all<LedgerRow>()
    : await db
        .prepare(
          `SELECT id, entry_date, type, amount_cents, note FROM car_ledger
            WHERE car_id = ? AND type <> 'payout' AND entry_date >= ? ORDER BY entry_date, id`
        )
        .bind(carId, ledgerStart)
        .all<LedgerRow>();
  const entries = result.results
    .filter((row) => inWindows(scoped, row.entry_date))
    .map((row) => ({
      id: Number(row.id),
      entryDate: row.entry_date,
      type: row.type,
      amountCents: Number(row.amount_cents),
      note: row.note,
    }));
  return { carId, month, windows: scoped, entries };
}

export async function routeManager(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  accountId: number,
  env: PortalEnv
): Promise<Response> {
  const manager = await findManagerRole(db, accountId);
  if (!manager) return forbidden("not_manager");
  // Chris, 2026-12-12: maintenance on a car this manager currently manages.
  if (isManagerMaintenancePath(path)) {
    return routeManagerMaintenance(request, db, path, method, {
      accountId,
      managerId: Number(manager.id),
    }, env);
  }
  // FE-25: submit, list, withdraw, and the payout-due read. Every other write stays 405.
  if (isManagerExpensePath(path)) {
    return routeManagerExpenses(request, db, env, path, method, accountId, manager);
  }
  if (method !== "GET" && method !== "HEAD") return readOnly();
  const managerId = Number(manager.id);

  if (path === MANAGER_API_PREFIX) {
    const [rates, assignments] = await Promise.all([listRates(db, managerId), myAssignments(db, managerId)]);
    const tripsByCar = await tripsForCars(db, assignments.map((row) => Number(row.car_id)));
    const accrual = buildManagerAccrual({ rates, assignments, tripsByCar });
    return json({
      manager: managerSelfJson(manager, rates, todayEastern()),
      assignments: assignments.map((row) => ({
        id: Number(row.id),
        carId: Number(row.car_id),
        startDate: row.start_date,
        endDate: row.end_date,
        current: row.end_date === null,
      })),
      accrual,
    });
  }

  if (path === `${MANAGER_API_PREFIX}/cars`) {
    const byCar = await myCarWindows(db, managerId);
    const cars = [];
    for (const [carId, windows] of byCar) {
      const row = await managerCar(db, carId);
      if (row) cars.push(managerCarJson(row, windows));
    }
    cars.sort((a, b) => (a.current === b.current ? a.id - b.id : a.current ? -1 : 1));
    return json({ cars: await withCarInsurance(db, await withCarPhotos(db, cars)) });
  }

  const carMatch = path.match(/^\/api\/portal\/manager\/cars\/([1-9]\d*)(?:\/(statement|ledger|archive))?$/);
  if (!carMatch) return notFound();
  const carId = parsePathId(carMatch[1]);
  if (carId === null) return notFound();
  const windows = (await myCarWindows(db, managerId)).get(carId);
  // Never assigned to this manager (including another manager's car): same 404 as a missing car.
  if (!windows || windows.length === 0) return notFound();
  const car = await managerCar(db, carId);
  if (!car) return notFound();

  if (!carMatch[2]) return json({ car: await withOneCarInsurance(db, managerCarJson(car, windows)) });

  if (carMatch[2] === "archive") return managerCarArchive(request, db, car, windows, managerId);

  const month = parseLedgerMonth(new URL(request.url).searchParams.get("month"));
  if (!month.ok) return validationError(month.fields);

  if (carMatch[2] === "ledger") {
    if (month.value && clipWindows(windows, monthBounds(month.value)).length === 0) {
      return json({ error: "not_found", reason: "outside_assignment" }, 404);
    }
    return json(await ledgerJson(db, carId, windows, month.value));
  }

  const selected = month.value ?? currentMonthEastern();
  // A month with no day inside this manager's windows is not theirs to read.
  if (clipWindows(windows, monthBounds(selected)).length === 0) {
    return json({ error: "not_found", reason: "outside_assignment" }, 404);
  }
  const rates = await listRates(db, managerId);
  return json(await statementJson(db, carId, selected, windows, rates));
}

/**
 * Car history B: this manager's archive of one car, inside their own windows only (current and past,
 * read-only): the monthly manager statements, the car ledger lines, and this manager's closing snapshots
 * (index only, sha256 verified). Owner payouts and owner repayments never appear.
 */
async function managerCarArchive(request: Request, db: PortalD1, car: ManagerCarRow, windows: Window[], managerId: number): Promise<Response> {
  const format = parseArchiveFormat(request);
  if (!format) return validationError({ format: "Use json or csv." });
  const carId = Number(car.id);
  const rates = await listRates(db, managerId);
  const months: Awaited<ReturnType<typeof statementJson>>[] = [];
  for (const month of windowMonths(windows, currentMonthEastern())) {
    if (clipWindows(windows, monthBounds(month)).length === 0) continue;
    months.push(await statementJson(db, carId, month, windows, rates));
  }
  const ledger = await ledgerJson(db, carId, windows, null);
  const own = ((await listCarSnapshots(db, carId)) ?? []).filter((row) => row.role === "manager" && Number(row.party_id) === managerId);
  const snapshots = await Promise.all(
    own.map(async (row) => ({
      id: Number(row.id),
      windowStart: row.window_start,
      windowEnd: row.window_end,
      closedThroughMonth: row.closed_through_month,
      shareCents: Number(row.car_net_cents),
      sha256: row.content_sha256,
      sha256Verified: await snapshotVerified(row),
    }))
  );
  const data = { kind: "manager_car_archive", generatedAt: new Date().toISOString(), car: managerCarJson(car, windows), months, ledger: ledger.entries, snapshots };
  return archiveResponse(format, `car-${carId}-manager-archive`, data, () => [
    ...months.map((m) => ({ record: "month", month: m.month, ...m.totals })),
    ...months.flatMap((m) => m.trips.map((t) => ({ record: "trip", month: m.month, ...t }))),
    ...months.flatMap((m) => m.expenses.map((e) => ({ record: "expense", month: m.month, ...e }))),
    ...ledger.entries.map((l) => ({ record: "ledger", ...l })),
    ...snapshots.map((snap) => ({ record: "snapshot", ...snap })),
  ]);
}
