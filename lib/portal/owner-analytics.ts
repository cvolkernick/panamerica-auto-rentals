/**
 * Owner analytics read model (slice 1, no UI). Pure functions over rows that the store has already
 * scoped to ONE owner's cars. Integer cents throughout.
 *
 * No new money rules live here. Every figure is read from the existing builders:
 *   - per-car monthly statement: buildStatements (statement.ts), built without payouts
 *   - fleet totals, pooled payouts and amount due: summarizeFleet (fleet-summary.ts)
 *   - utilization, ADR, calendar days: carUtilizationDetail (utilization.ts, the shared helper)
 * so the analytics reconcile to the statements and the Fleet summary owners already see.
 *
 * Output objects are built field by field (allowlists). Database rows are never spread into a
 * response, and nothing here carries guest data, other owners' data, manager or deal data, company
 * delivery amounts, clock times, or storage internals (docs/owner-analytics.md).
 */
import { EXPENSE_CATEGORY_LABELS, isExpenseCategory, type ExpenseCategory } from "./expenses";
import { ownerIncomeOf, passThroughOf, wheelbasePartlyPaid, wheelbaseRenterDueCents } from "./reimbursements";
import { summarizeFleet, type FleetRepaymentInput } from "./fleet-summary";
import { expandPaymentTrips, type PaymentInput } from "./payout-statements";
import {
  buildStatements,
  tripStatementDate,
  nextMonth,
  statementForMonth,
  type MonthStatement,
  type StatementExpenseInput,
  type StatementTripInput,
} from "./statement";
import {
  calendarLeadingPad,
  carUtilizationDetail,
  pooledUtilization,
  rentalDayRange,
  type CarUtilizationDetail,
  type IncomeTrip,
  type UtilizationBlock,
} from "./utilization";
import type { OwnerCarBlock } from "./car-blocks";

// ---------------------------------------------------------------------------------------------
// Inputs (what the store loads, already scoped to the owner)
// ---------------------------------------------------------------------------------------------

export type OwnerCarInput = {
  id: number;
  year: number;
  make: string;
  model: string;
  color: string;
  licensePlate: string;
  /** YYYY-MM-DD. Nothing before it is loaded, so every figure starts here (the owner window start). */
  ledgerStart: string;
  /** Exclusive window end from ownerCarWindows(); null/absent = current owner. Rows after it are never loaded. */
  windowEnd?: string | null;
  /** Past window (read-only). Never serialized to the owner in v1. */
  readOnly?: boolean;
};

export type OwnerTripInput = {
  id: number;
  carId: number;
  platform: string;
  externalTripId: string;
  startDate: string;
  endDate: string | null;
  status: string;
  countsAsIncome: boolean;
  payoutCents: number;
  taxCents: number | null;
  deliveryCents: number | null;
  /** Booking subtotal. ADR uses it to spot a partially collected Wheelbase booking. Missing = full tax. */
  grossCents?: number | null;
  /** Tolls, gas and EV charging reimbursements inside the payout. Missing = 0. Never shown to owners. */
  reimbursementCents?: number | null;
  extraMileageCents?: number | null;
};

export type OwnerReceiptInput = { id: number; name: string; type: string; sizeBytes: number };

export type OwnerExpenseInput = {
  id: number;
  carId: number;
  entryDate: string;
  category: string;
  amountCents: number;
  note: string | null;
  receipt: OwnerReceiptInput | null;
};

export type OwnerPayoutInput = {
  id: number;
  carId: number;
  periodMonth: string;
  paidDate: string;
  amountCents: number;
};

export type OwnerDataInput = {
  cars: OwnerCarInput[];
  trips: OwnerTripInput[];
  expenses: OwnerExpenseInput[];
  payouts: OwnerPayoutInput[];
  /** Owner repayments (0022): count in the pooled balance. Absent before the migration. */
  repayments?: FleetRepaymentInput[];
  /** FE-76: stored Wheelbase payments by booking id. Absent = trip-end rule for every trip. */
  payments?: ReadonlyMap<string, readonly PaymentInput[]>;
  /** FE-156: car blocks (service / blocked days) for the owner's cars. Absent = no blocks. */
  blocks?: readonly OwnerCarBlock[];
  /** Owner's one-time 50% first-month promo calendar month (YYYY-MM), or null. */
  promoFirstMonth?: string | null;
  /** 0046 rolling 30-day promo start date (YYYY-MM-DD), or null. Governs when set. */
  promoStartDate?: string | null;
};

// ---------------------------------------------------------------------------------------------
// Labels and mappings (one place, so a later decision is a one-line change)
// ---------------------------------------------------------------------------------------------

export type PlatformKey = "turo" | "direct" | "other";

/**
 * Display grouping for income by platform. Wheelbase is shown as "Direct" and everything else
 * (manual income, unknown platforms) as "Other". Unconfirmed with Chris (spec Q7).
 */
export function platformGroup(platform: string): { key: PlatformKey; label: string } {
  const value = platform.trim().toLowerCase();
  if (value === "turo") return { key: "turo", label: "Turo" };
  // "direct" is the display/group key, so a second pass (API label then UI) stays Direct.
  if (value === "wheelbase" || value === "direct") return { key: "direct", label: "Direct" };
  return { key: "other", label: "Other" };
}

export type ExpenseBucketKey =
  | "insurance"
  | "maintenance"
  | "cleaning"
  | "fuel"
  | "tolls"
  | "other"
  | "fleet_management";

export const EXPENSE_BUCKET_LABELS: Record<ExpenseBucketKey, string> = {
  insurance: "Insurance",
  maintenance: "Maintenance",
  cleaning: "Cleaning",
  fuel: "Charging & fuel",
  tolls: "Tolls",
  other: "Other",
  fleet_management: "Fleet management",
};

const BUCKET_ORDER: ExpenseBucketKey[] = [
  "fleet_management",
  "insurance",
  "cleaning",
  "fuel",
  "maintenance",
  "tolls",
  "other",
];

/**
 * Logged expense category to display bucket. The legacy manual `commission` category lands in
 * Other: the management fee is automatic, and only the statement's fee line is shown as
 * "Fleet management", so a hand-entered commission can never be double counted as the fee.
 */
export function expenseBucket(category: string): ExpenseBucketKey {
  switch (category) {
    case "insurance":
    case "maintenance":
    case "cleaning":
    case "fuel":
    case "tolls":
      return category;
    default:
      return "other";
  }
}

export type TripStatusClass = "completed" | "in_progress" | "cancelled" | "other";

export function tripStatusClass(status: string | null | undefined): TripStatusClass {
  const value = (status ?? "").trim().toLowerCase().replace(/[\s_-]+/g, " ");
  if (value.includes("cancel")) return "cancelled";
  if (value === "completed" || value === "complete" || value === "returned") return "completed";
  if (value === "in progress" || value === "on vacation") return "in_progress";
  return "other";
}

/** Owner-visible expense text: control characters out, whitespace collapsed, at most 200 chars. */
export function cleanExpenseNote(note: string | null | undefined): string | null {
  if (!note) return null;
  const cleaned = note
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return cleaned || null;
}

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

function lastDayOfMonth(month: string): string {
  const year = Number(month.slice(0, 4));
  const index = Number(month.slice(5, 7));
  return `${month}-${String(new Date(Date.UTC(year, index, 0)).getUTCDate()).padStart(2, "0")}`;
}

export function previousMonth(month: string): string {
  const year = Number(month.slice(0, 4));
  const index = Number(month.slice(5, 7));
  return index === 1 ? `${year - 1}-12` : `${year}-${String(index - 1).padStart(2, "0")}`;
}

function pct(part: number, whole: number): number | null {
  if (whole <= 0) return null;
  return Math.round((part / whole) * 1000) / 10;
}

/** Half away from zero, whole cents. */
function divRound(numerator: number, denominator: number): number {
  const magnitude = Math.floor((Math.abs(numerator) * 2 + denominator) / (2 * denominator));
  return numerator < 0 ? -magnitude : magnitude;
}

export type Delta = { cents: number; percent: number | null };

function delta(current: number, previous: number | null): Delta | null {
  if (previous === null) return null;
  const diff = current - previous;
  return { cents: diff, percent: previous === 0 ? null : Math.round((diff / Math.abs(previous)) * 1000) / 10 };
}

export type CarLabel = {
  carId: number;
  year: number;
  make: string;
  model: string;
  licensePlate: string;
  color: string;
};

function carLabel(car: OwnerCarInput): CarLabel {
  return {
    carId: car.id,
    year: car.year,
    make: car.make,
    model: car.model,
    licensePlate: car.licensePlate,
    color: car.color,
  };
}

function monthKey(date: string): string {
  return date.slice(0, 7);
}

// ---------------------------------------------------------------------------------------------
// Context: statements per car, computed once per request
// ---------------------------------------------------------------------------------------------

type CarContext = {
  car: OwnerCarInput;
  statements: MonthStatement[];
  incomeTrips: IncomeTrip[];
  trips: OwnerTripInput[];
  expenses: OwnerExpenseInput[];
  blocks: UtilizationBlock[];
};

export type OwnerContext = {
  today: string;
  currentMonth: string;
  month: string;
  /** Earliest ledger month through the current month. Empty when the owner has no cars. */
  months: string[];
  cars: CarContext[];
  payouts: OwnerPayoutInput[];
  repayments?: FleetRepaymentInput[];
};

export function buildOwnerContext(input: OwnerDataInput, month: string, today: string): OwnerContext {
  const currentMonth = today.slice(0, 7);
  const lastMonth = month > currentMonth ? month : currentMonth;
  const carIds = new Set(input.cars.map((car) => car.id));
  const cars = input.cars.map((car): CarContext => {
    const trips = input.trips.filter((trip) => trip.carId === car.id);
    const expenses = input.expenses.filter((expense) => expense.carId === car.id);
    const tripInputs: StatementTripInput[] = trips.map((trip) => ({
      id: trip.id,
      platform: trip.platform,
      externalTripId: trip.externalTripId,
      startDate: trip.startDate,
      endDate: trip.endDate,
      status: trip.status,
      countsAsIncome: trip.countsAsIncome,
      incomeCents: ownerIncomeOf({
        platform: trip.platform,
        payout_cents: trip.payoutCents,
        tax_cents: trip.taxCents,
        delivery_cents: trip.deliveryCents,
        reimbursement_cents: trip.reimbursementCents,
        extras_cents: 0,
        gross_cents: trip.grossCents,
      }),
      reimbursementCents: Math.max(0, trip.reimbursementCents ?? 0),
      extraMileageCents: Math.max(0, trip.extraMileageCents ?? 0),
      hasPending: false,
      pendingPayoutCents: null,
      passThroughCents: passThroughOf({
        platform: trip.platform,
        payout_cents: trip.payoutCents,
        tax_cents: trip.taxCents,
        delivery_cents: trip.deliveryCents,
        reimbursement_cents: trip.reimbursementCents,
        extras_cents: 0,
        gross_cents: trip.grossCents,
      }),
      partlyPaid: wheelbasePartlyPaid({
        platform: trip.platform,
        payoutCents: trip.payoutCents,
        grossCents: trip.grossCents,
      }),
      renterDueCents: wheelbaseRenterDueCents({
        platform: trip.platform,
        payout_cents: trip.payoutCents,
        tax_cents: trip.taxCents,
        gross_cents: trip.grossCents,
      }),
    }));
    // FE-76: same payment-month lines as the owner statement (statement-store), clipped to the window.
    const statementTrips = input.payments
      ? expandPaymentTrips(tripInputs, input.payments, {
          today,
          floor: car.ledgerStart,
          promoFirstMonth: input.promoFirstMonth ?? null,
          promoStartDate: input.promoStartDate ?? null,
        }).filter((trip) => {
          const date = tripStatementDate(trip);
          return date >= car.ledgerStart && (!car.windowEnd || date < car.windowEnd);
        })
      : tripInputs;
    const expenseInputs: StatementExpenseInput[] = expenses.map((expense) => ({
      id: expense.id,
      entryDate: expense.entryDate,
      category: expense.category,
      amountCents: expense.amountCents,
      note: expense.note,
    }));
    // FE-156: this car's blocks, clipped to the owner's window (start inclusive, end exclusive).
    const blocks: UtilizationBlock[] = [];
    for (const block of input.blocks ?? []) {
      if (block.carId !== car.id) continue;
      const startDate = block.startDate < car.ledgerStart ? car.ledgerStart : block.startDate;
      let endDate = block.endDate;
      if (car.windowEnd && endDate >= car.windowEnd) {
        endDate = new Date(Date.UTC(Number(car.windowEnd.slice(0, 4)), Number(car.windowEnd.slice(5, 7)) - 1, Number(car.windowEnd.slice(8, 10)) - 1))
          .toISOString()
          .slice(0, 10);
      }
      if (endDate < startDate) continue;
      blocks.push({ startDate, endDate, kind: block.kind });
    }
    return {
      car,
      trips,
      expenses,
      blocks,
      statements: buildStatements({
        trips: statementTrips,
        expenses: expenseInputs,
        payouts: [],
        lastMonth,
        currentMonth,
        promoFirstMonth: input.promoFirstMonth ?? null,
          promoStartDate: input.promoStartDate ?? null,
      }),
      incomeTrips: trips.map((trip) => ({
        startDate: trip.startDate,
        endDate: trip.endDate,
        status: trip.status,
        countsAsIncome: trip.countsAsIncome,
        payoutCents: trip.payoutCents,
        taxCents: trip.taxCents,
        deliveryCents: trip.deliveryCents,
        grossCents: trip.grossCents ?? null,
        platform: trip.platform,
      })),
    };
  });
  const earliest = input.cars.map((car) => car.ledgerStart.slice(0, 7)).sort()[0];
  const months: string[] = [];
  if (earliest) for (let m = earliest; m <= currentMonth; m = nextMonth(m)) months.push(m);
  return {
    today,
    currentMonth,
    month,
    months,
    cars,
    // Defense in depth: a payout that is not on one of this owner's cars is ignored.
    // After every car is gone, owner-tagged payouts (already scoped by the loader) still count.
    payouts: carIds.size === 0 ? input.payouts : input.payouts.filter((payout) => carIds.has(payout.carId)),
    ...(input.repayments ? { repayments: input.repayments } : {}),
  };
}

/** Calendar day states for owners: the helper's states plus "reserved" for upcoming reservations. */
export type OwnerDayState = "booked" | "service" | "blocked" | "available" | "future" | "out_of_window" | "reserved";

function isoDay(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000);
}

/**
 * Nights after today covered by a reservation that is not cancelled (Turo "Booked", or a trip still
 * running past today). Checkout is excluded, matching utilization. The helper marks every day after
 * today "future"; owners also see which of those are already reserved (Chris 12/6: upcoming
 * reservations show). Never changes utilization.
 */
function reservedDays(trips: readonly OwnerTripInput[], today: string): Set<number> {
  const after = isoDay(today);
  const days = new Set<number>();
  for (const trip of trips) {
    if (tripStatusClass(trip.status) === "cancelled") continue;
    const range = rentalDayRange(trip.startDate, trip.endDate);
    for (let day = Math.max(range.first, after + 1); day <= range.last; day += 1) days.add(day);
  }
  return days;
}

function ownerDays(
  util: CarUtilizationDetail,
  trips: readonly OwnerTripInput[],
  today: string
): { date: string; state: OwnerDayState }[] {
  const reserved = reservedDays(trips, today);
  return util.days.map((day) => ({
    date: day.date,
    state: day.state === "future" && reserved.has(isoDay(day.date)) ? "reserved" : day.state,
  }));
}

type CarMonth = {
  ctx: CarContext;
  statement: MonthStatement;
  util: CarUtilizationDetail;
  tripCount: number;
  revenueCents: number;
  extraMileageCents: number;
  loggedExpenseCents: number;
  feeCents: number;
  netCents: number;
  platformIncome: Record<PlatformKey, number>;
};

function carMonth(owner: OwnerContext, ctx: CarContext, month: string): CarMonth {
  const statement = statementForMonth(ctx.statements, month, owner.currentMonth);
  const util = carUtilizationDetail(ctx.incomeTrips, ctx.blocks, { ledgerStart: ctx.car.ledgerStart, month, today: owner.today });
  const platformIncome: Record<PlatformKey, number> = { turo: 0, direct: 0, other: 0 };
  for (const trip of statement.trips) {
    if (trip.countsAsIncome) platformIncome[platformGroup(trip.platform).key] += trip.incomeCents;
  }
  return {
    ctx,
    statement,
    util,
    // A payment-based trip has a line in each month with money; it counts once (see PaymentLineInfo.countsAsTrip).
    tripCount: statement.trips.filter((trip) => trip.countsAsIncome && (!trip.payment || trip.payment.countsAsTrip)).length,
    revenueCents: statement.incomeCents,
    extraMileageCents: statement.extraMileageCents ?? 0,
    loggedExpenseCents: statement.expenseCents,
    feeCents: statement.managementFeeCents,
    netCents: statement.incomeCents - statement.expenseCents - statement.managementFeeCents,
    platformIncome,
  };
}

function monthRows(owner: OwnerContext, month: string): CarMonth[] {
  return owner.cars.map((ctx) => carMonth(owner, ctx, month));
}

function pooledAdr(rows: CarMonth[]): { cents: number | null; bookedDays: number; incomeCents: number } {
  const bookedDays = rows.reduce((sum, row) => sum + row.util.adrBookedDays, 0);
  const incomeCents = rows.reduce((sum, row) => sum + row.util.adrIncomeCents, 0);
  return { cents: bookedDays > 0 ? divRound(incomeCents, bookedDays) : null, bookedDays, incomeCents };
}

export type UtilizationSummary = {
  bookedDays: number;
  availableDays: number;
  ratio: number | null;
  percentLabel: string;
};

function utilizationOf(rows: CarMonth[]): UtilizationSummary {
  const pooled = pooledUtilization(rows.map((row) => row.util.utilization));
  return {
    bookedDays: pooled.bookedDays,
    availableDays: pooled.availableDays,
    ratio: pooled.ratio,
    percentLabel: pooled.percentLabel,
  };
}

type MonthTotals = {
  revenueCents: number;
  loggedExpenseCents: number;
  feeCents: number;
  /** Logged expenses plus the Panamerica fee (the mockup's single "Expenses" figure). */
  expensesInclFeeCents: number;
  netCents: number;
  trips: number;
  utilization: UtilizationSummary;
  adrCents: number | null;
};

function totalsOf(rows: CarMonth[]): MonthTotals {
  const revenueCents = rows.reduce((sum, row) => sum + row.revenueCents, 0);
  const loggedExpenseCents = rows.reduce((sum, row) => sum + row.loggedExpenseCents, 0);
  const feeCents = rows.reduce((sum, row) => sum + row.feeCents, 0);
  return {
    revenueCents,
    loggedExpenseCents,
    feeCents,
    expensesInclFeeCents: loggedExpenseCents + feeCents,
    netCents: revenueCents - loggedExpenseCents - feeCents,
    trips: rows.reduce((sum, row) => sum + row.tripCount, 0),
    utilization: utilizationOf(rows),
    adrCents: pooledAdr(rows).cents,
  };
}

/** Prior month's totals, or null when the prior month is before every car's ledger start. */
function previousTotals(owner: OwnerContext, month: string): { month: string; totals: MonthTotals } | null {
  const prior = previousMonth(month);
  if (!owner.months.includes(prior)) return null;
  return { month: prior, totals: totalsOf(monthRows(owner, prior)) };
}

function utilDelta(current: UtilizationSummary, previous: UtilizationSummary | null): number | null {
  if (!previous || current.ratio === null || previous.ratio === null) return null;
  return Math.round((current.ratio - previous.ratio) * 1000) / 10;
}

/** Chris 12/6: the owner sees only Paid or Pending (no payout method label). */
export type PayoutStatus = "paid" | "pending";

function payoutBlock(owner: OwnerContext, month: string, rows: CarMonth[]) {
  const summary = summarizeFleet({
    month,
    cars: rows.map((row) => ({
      car: {
        id: row.ctx.car.id,
        year: row.ctx.car.year,
        make: row.ctx.car.make,
        model: row.ctx.car.model,
        licensePlate: row.ctx.car.licensePlate,
      },
      statement: row.statement,
    })),
    payouts: owner.payouts.map((payout) => ({
      id: payout.id,
      periodMonth: payout.periodMonth,
      paidDate: payout.paidDate,
      amountCents: payout.amountCents,
      note: null,
    })),
    ...(owner.repayments ? { repayments: owner.repayments } : {}),
  });
  const paidCents = summary.payouts.thisMonthCents;
  const lastPaid = summary.payouts.thisMonth.map((payout) => payout.paidDate).sort().pop() ?? null;
  const open = month >= owner.currentMonth;
  // Paid: a payout is recorded for the month and nothing is still owed after it. Everything else
  // (open month, partial payout, nothing paid yet, nothing due) reads Pending; amountDueCents says how much.
  const status: PayoutStatus = paidCents > 0 && summary.amountDueCents === 0 ? "paid" : "pending";
  return {
    status,
    paidCents,
    paidCount: summary.payouts.thisMonth.length,
    lastPaidDate: lastPaid,
    /** Pooled across the owner's cars, carried forward, after payouts through this month. */
    amountDueCents: summary.amountDueCents,
    balanceCents: summary.balanceCents,
    netToDateCents: summary.totals.netToDateCents,
    open,
  };
}

function header(owner: OwnerContext, month: string) {
  return {
    month,
    currentMonth: owner.currentMonth,
    open: month >= owner.currentMonth,
    months: owner.months,
    hasCars: owner.cars.length > 0,
  };
}

// ---------------------------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------------------------

function vehicleRow(row: CarMonth) {
  return {
    ...carLabel(row.ctx.car),
    trips: row.tripCount,
    bookedDays: row.util.utilization.bookedDays,
    availableDays: row.util.utilization.availableDays,
    utilizationPercentLabel: row.util.utilization.percentLabel,
    utilizationRatio: row.util.utilization.ratio,
    adrCents: row.util.adrCents,
    revenueCents: row.revenueCents,
    loggedExpenseCents: row.loggedExpenseCents,
    feeCents: row.feeCents,
    ownerNetCents: row.netCents,
  };
}

export function buildOverview(owner: OwnerContext) {
  const month = owner.month;
  const rows = monthRows(owner, month);
  const totals = totalsOf(rows);
  const previous = previousTotals(owner, month);
  const seriesMonths = owner.months.filter((m) => m <= month).slice(-6);
  const series = seriesMonths.map((m) => {
    const monthRowsForSeries = m === month ? rows : monthRows(owner, m);
    const t = totalsOf(monthRowsForSeries);
    return {
      month: m,
      open: m >= owner.currentMonth,
      revenueCents: t.revenueCents,
      expensesInclFeeCents: t.expensesInclFeeCents,
      ownerNetCents: t.netCents,
    };
  });
  return {
    ...header(owner, month),
    kpis: {
      revenueCents: totals.revenueCents,
      expensesInclFeeCents: totals.expensesInclFeeCents,
      loggedExpenseCents: totals.loggedExpenseCents,
      feeCents: totals.feeCents,
      ownerNetCents: totals.netCents,
      trips: totals.trips,
      utilization: totals.utilization,
      adrCents: totals.adrCents,
    },
    previous: previous
      ? {
          month: previous.month,
          revenueDelta: delta(totals.revenueCents, previous.totals.revenueCents),
          expensesDelta: delta(totals.expensesInclFeeCents, previous.totals.expensesInclFeeCents),
          loggedExpenseDelta: delta(totals.loggedExpenseCents, previous.totals.loggedExpenseCents),
          feeDelta: delta(totals.feeCents, previous.totals.feeCents),
          ownerNetDelta: delta(totals.netCents, previous.totals.netCents),
          utilizationPointsDelta: utilDelta(totals.utilization, previous.totals.utilization),
          tripsDelta: totals.trips - previous.totals.trips,
        }
      : null,
    series,
    snapshot: {
      grossCents: totals.revenueCents,
      loggedExpenseCents: totals.loggedExpenseCents,
      feeCents: totals.feeCents,
      expensesInclFeeCents: totals.expensesInclFeeCents,
      ownerNetCents: totals.netCents,
      payout: payoutBlock(owner, month, rows),
      adrCents: totals.adrCents,
    },
    vehicles: rows.map(vehicleRow),
  };
}

// ---------------------------------------------------------------------------------------------
// Earnings
// ---------------------------------------------------------------------------------------------

export function buildEarnings(owner: OwnerContext) {
  const month = owner.month;
  const rows = monthRows(owner, month);
  const totals = totalsOf(rows);
  const previous = previousTotals(owner, month);
  const mixCents: Record<PlatformKey, number> = { turo: 0, direct: 0, other: 0 };
  for (const row of rows) {
    for (const key of ["turo", "direct", "other"] as PlatformKey[]) mixCents[key] += row.platformIncome[key];
  }
  const mixKeys: PlatformKey[] = ["turo", "direct", "other"];
  const platformMix = mixKeys.map((key) => ({
    key,
    label: key === "turo" ? "Turo" : key === "direct" ? "Direct" : "Other",
    incomeCents: mixCents[key],
    percent: pct(mixCents[key], totals.revenueCents),
  }));
  const booked = totals.utilization.bookedDays;
  return {
    ...header(owner, month),
    kpis: {
      revenueCents: totals.revenueCents,
      expensesInclFeeCents: totals.expensesInclFeeCents,
      ownerNetCents: totals.netCents,
      ownerNetPerBookedDayCents: booked > 0 ? divRound(totals.netCents, booked) : null,
      directIncomeCents: mixCents.direct,
      directPercent: pct(mixCents.direct, totals.revenueCents),
    },
    previous: previous
      ? {
          month: previous.month,
          revenueDelta: delta(totals.revenueCents, previous.totals.revenueCents),
          expensesDelta: delta(totals.expensesInclFeeCents, previous.totals.expensesInclFeeCents),
          ownerNetDelta: delta(totals.netCents, previous.totals.netCents),
        }
      : null,
    statement: {
      grossCents: totals.revenueCents,
      extraMileageCents: rows.reduce((sum, row) => sum + row.extraMileageCents, 0),
      loggedExpenseCents: totals.loggedExpenseCents,
      feeCents: totals.feeCents,
      expensesInclFeeCents: totals.expensesInclFeeCents,
      ownerNetCents: totals.netCents,
      payout: payoutBlock(owner, month, rows),
    },
    platformMix,
    vehicles: rows.map(vehicleRow),
    totals: {
      trips: totals.trips,
      bookedDays: totals.utilization.bookedDays,
      adrCents: totals.adrCents,
      revenueCents: totals.revenueCents,
      loggedExpenseCents: totals.loggedExpenseCents,
      feeCents: totals.feeCents,
      ownerNetCents: totals.netCents,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Expenses
// ---------------------------------------------------------------------------------------------

type ExpenseItem = {
  kind: "expense" | "fee";
  /** Expense id, or null for the statement-based fee row. */
  id: number | null;
  date: string;
  bucket: ExpenseBucketKey;
  categoryLabel: string;
  description: string;
  vehicle: CarLabel;
  amountCents: number;
  receipt: OwnerReceiptInput | null;
};

function expenseItems(owner: OwnerContext, rows: CarMonth[], month: string): ExpenseItem[] {
  const items: ExpenseItem[] = [];
  for (const row of rows) {
    const vehicle = carLabel(row.ctx.car);
    for (const expense of row.ctx.expenses) {
      if (monthKey(expense.entryDate) !== month) continue;
      const bucket = expenseBucket(expense.category);
      const label = isExpenseCategory(expense.category)
        ? bucket === "other" && expense.category !== "other"
          ? EXPENSE_CATEGORY_LABELS[expense.category as ExpenseCategory]
          : EXPENSE_BUCKET_LABELS[bucket]
        : EXPENSE_BUCKET_LABELS.other;
      items.push({
        kind: "expense",
        id: expense.id,
        date: expense.entryDate,
        bucket,
        categoryLabel: label,
        description: cleanExpenseNote(expense.note) ?? label,
        vehicle,
        amountCents: expense.amountCents,
        receipt: expense.receipt
          ? {
              id: expense.receipt.id,
              name: expense.receipt.name,
              type: expense.receipt.type,
              sizeBytes: expense.receipt.sizeBytes,
            }
          : null,
      });
    }
    if (row.feeCents > 0) {
      items.push({
        kind: "fee",
        id: null,
        date: lastDayOfMonth(month),
        bucket: "fleet_management",
        categoryLabel: EXPENSE_BUCKET_LABELS.fleet_management,
        description: "Fleet management",
        vehicle,
        amountCents: row.feeCents,
        receipt: null,
      });
    }
  }
  return items.sort((a, b) =>
    a.date === b.date
      ? a.kind === b.kind
        ? (a.id ?? 0) - (b.id ?? 0)
        : a.kind === "expense"
          ? -1
          : 1
      : a.date < b.date
        ? -1
        : 1
  );
}

function bucketRollup(items: ExpenseItem[]) {
  const cents: Record<ExpenseBucketKey, number> = {
    insurance: 0,
    maintenance: 0,
    cleaning: 0,
    fuel: 0,
    tolls: 0,
    other: 0,
    fleet_management: 0,
  };
  for (const item of items) cents[item.bucket] += item.amountCents;
  const total = items.reduce((sum, item) => sum + item.amountCents, 0);
  return {
    total,
    categories: BUCKET_ORDER.map((key) => ({
      key,
      label: EXPENSE_BUCKET_LABELS[key],
      cents: cents[key],
      percent: pct(cents[key], total),
    })).filter((entry) => entry.cents > 0),
    cents,
  };
}

export function buildExpenses(owner: OwnerContext) {
  const month = owner.month;
  const rows = monthRows(owner, month);
  const items = expenseItems(owner, rows, month);
  const logged = items.filter((item) => item.kind === "expense");
  const rollup = bucketRollup(items);
  const loggedTotal = logged.reduce((sum, item) => sum + item.amountCents, 0);
  const sum = (keys: ExpenseBucketKey[]) => keys.reduce((s, key) => s + rollup.cents[key], 0);
  return {
    ...header(owner, month),
    totals: {
      totalCents: rollup.total,
      loggedCents: loggedTotal,
      feeCents: rollup.cents.fleet_management,
      lineCount: items.length,
      loggedLineCount: logged.length,
      receiptsOnFile: logged.filter((item) => item.receipt !== null).length,
      receiptsOf: logged.length,
      operatingCents: loggedTotal,
    },
    categories: rollup.categories,
    includes: [
      { key: "upkeep", label: "Insurance, maintenance, cleaning", cents: sum(["insurance", "maintenance", "cleaning"]) },
      { key: "running", label: "Charging, fuel, tolls", cents: sum(["fuel", "tolls"]) },
      { key: "other", label: "Other", cents: sum(["other"]) },
      { key: "fleet_management", label: "Fleet management", cents: sum(["fleet_management"]) },
    ],
    items,
  };
}

// ---------------------------------------------------------------------------------------------
// Utilization
// ---------------------------------------------------------------------------------------------

function bestUtilized(rows: CarMonth[]) {
  const candidates = rows.filter((row) => row.util.utilization.ratio !== null && row.util.utilization.availableDays > 0);
  if (candidates.length === 0) return null;
  const best = [...candidates].sort((a, b) => {
    const ra = a.util.utilization.ratio as number;
    const rb = b.util.utilization.ratio as number;
    if (ra !== rb) return rb - ra;
    if (a.util.utilization.bookedDays !== b.util.utilization.bookedDays) {
      return b.util.utilization.bookedDays - a.util.utilization.bookedDays;
    }
    return a.ctx.car.id - b.ctx.car.id;
  })[0];
  return {
    ...carLabel(best.ctx.car),
    bookedDays: best.util.utilization.bookedDays,
    availableDays: best.util.utilization.availableDays,
    percentLabel: best.util.utilization.percentLabel,
  };
}

export function buildUtilization(owner: OwnerContext) {
  const month = owner.month;
  const rows = monthRows(owner, month);
  const totals = totalsOf(rows);
  const window = rows[0] ? { start: rows[0].util.windowStart, end: rows[0].util.windowEnd } : null;
  return {
    ...header(owner, month),
    today: owner.today,
    window,
    leadingPad: calendarLeadingPad(month, 0),
    kpis: {
      utilization: totals.utilization,
      adrCents: totals.adrCents,
      bestUtilized: bestUtilized(rows),
      serviceDays: rows.reduce((sum, row) => sum + row.util.serviceDays, 0),
      idleDays: rows.reduce((sum, row) => sum + row.util.idleDays, 0),
    },
    vehicles: rows.map((row) => ({
      ...carLabel(row.ctx.car),
      bookedDays: row.util.utilization.bookedDays,
      availableDays: row.util.utilization.availableDays,
      percentLabel: row.util.utilization.percentLabel,
      ratio: row.util.utilization.ratio,
      adrCents: row.util.adrCents,
      serviceDays: row.util.serviceDays,
      idleDays: row.util.idleDays,
    })),
    heatmap: rows.map((row) => ({
      carId: row.ctx.car.id,
      days: ownerDays(row.util, row.ctx.trips, owner.today),
    })),
  };
}

// ---------------------------------------------------------------------------------------------
// Vehicle detail
// ---------------------------------------------------------------------------------------------

/** One car of the owner's. Returns null when the car is not in the owner's scoped set. */
export function buildVehicleDetail(owner: OwnerContext, carId: number) {
  const index = owner.cars.findIndex((ctx) => ctx.car.id === carId);
  if (index < 0) return null;
  const month = owner.month;
  const rows = monthRows(owner, month);
  const row = rows[index];
  const items = expenseItems(owner, [row], month);
  const logged = items.filter((item) => item.kind === "expense");
  const previousMonthValue = previousMonth(month);
  const previous = owner.months.includes(previousMonthValue) ? carMonth(owner, row.ctx, previousMonthValue) : null;
  const ranked = [...rows].sort((a, b) => b.netCents - a.netCents || a.ctx.car.id - b.ctx.car.id);
  const mixTotal = row.revenueCents;
  const mixKeys: PlatformKey[] = ["turo", "direct", "other"];
  return {
    ...header(owner, month),
    today: owner.today,
    car: carLabel(row.ctx.car),
    kpis: {
      revenueCents: row.revenueCents,
      trips: row.tripCount,
      loggedExpenseCents: row.loggedExpenseCents,
      feeCents: row.feeCents,
      expensesInclFeeCents: row.loggedExpenseCents + row.feeCents,
      ownerNetCents: row.netCents,
      rank: rows.length > 1 ? { position: ranked.findIndex((r) => r.ctx.car.id === carId) + 1, of: rows.length } : null,
      utilization: {
        bookedDays: row.util.utilization.bookedDays,
        availableDays: row.util.utilization.availableDays,
        ratio: row.util.utilization.ratio,
        percentLabel: row.util.utilization.percentLabel,
      },
      adrCents: row.util.adrCents,
      serviceDays: row.util.serviceDays,
      revenueDelta: previous ? delta(row.revenueCents, previous.revenueCents) : null,
    },
    platformMix: mixKeys.map((key) => ({
      key,
      label: key === "turo" ? "Turo" : key === "direct" ? "Direct" : "Other",
      incomeCents: row.platformIncome[key],
      percent: pct(row.platformIncome[key], mixTotal),
    })),
    calendar: {
      leadingPad: calendarLeadingPad(month, 0),
      days: ownerDays(row.util, row.ctx.trips, owner.today),
    },
    statement: {
      grossCents: row.revenueCents,
      extraMileageCents: row.extraMileageCents,
      grossByPlatform: mixKeys
        .filter((key) => row.platformIncome[key] !== 0)
        .map((key) => ({
          key,
          label: key === "turo" ? "Turo" : key === "direct" ? "Direct" : "Other",
          incomeCents: row.platformIncome[key],
        })),
      loggedExpenseCents: row.loggedExpenseCents,
      feeCents: row.feeCents,
      ownerNetCents: row.netCents,
    },
    // Reservations still ahead of today (Chris 12/6: upcoming reservations show). Dates and platform only:
    // no guest, no amounts (a reservation that has not finished is not income yet).
    upcoming: row.ctx.trips
      .filter((trip) => tripStatusClass(trip.status) !== "cancelled" && (trip.endDate ?? trip.startDate) > owner.today)
      .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.id - b.id)
      .map((trip) => ({
        startDate: trip.startDate,
        endDate: trip.endDate,
        platform: platformGroup(trip.platform).label,
        reservationId: trip.externalTripId,
      })),
    trips: row.statement.trips
      .filter((trip) => trip.countsAsIncome)
      .map((trip) => ({
        startDate: trip.startDate,
        endDate: trip.endDate,
        days: trip.days,
        platform: platformGroup(trip.platform).label,
        reservationId: trip.externalTripId,
        revenueCents: trip.incomeCents,
        extraMileageCents: trip.extraMileageCents ?? 0,
        status: tripStatusClass(trip.status),
      })),
    expenses: {
      lineCount: items.length,
      receiptsOnFile: logged.filter((item) => item.receipt !== null).length,
      receiptsOf: logged.length,
      items,
    },
  };
}
