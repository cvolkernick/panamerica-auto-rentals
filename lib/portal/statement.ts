/**
 * Management fee, per-car running balance, and monthly statements.
 *
 * Pure functions only. Integer cents everywhere. See docs/portal-statement-spec.md.
 *
 * Rules (Chris, 2026-11-23):
 * - Each car is self-contained. Nothing is pooled across an owner's cars.
 * - The management fee is figured on rental revenue only, before expenses, and is
 *   booked as the last expense of the month.
 * - One running balance per car. Expenses that rental income has not covered stay in the
 *   balance and come out of later rental income. A payout is due only when the accrued
 *   balance, net of every payout recorded so far, is above zero.
 */

import type { MonthAdjustment, PaymentLineInfo } from "./payout-statements";

/** Trip-length tiers of the one flagship plan, in basis points. */
export const FEE_TIERS = [
  { label: "Under 7 days", minDays: 0, maxDays: 6, bps: 2000 },
  { label: "7 to 21 days", minDays: 7, maxDays: 21, bps: 1500 },
  { label: "Over 21 days", minDays: 22, maxDays: Number.POSITIVE_INFINITY, bps: 1000 },
] as const;

/** First-month owner promo tiers: 50% off standard trip-length tiers, in basis points. */
export const PROMO_FEE_TIERS = [
  { label: "Under 7 days", minDays: 0, maxDays: 6, bps: 1000 },
  { label: "7 to 21 days", minDays: 7, maxDays: 21, bps: 750 },
  { label: "Over 21 days", minDays: 22, maxDays: Number.POSITIVE_INFINITY, bps: 500 },
] as const;

const PROMO_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** True when `month` matches the owner's first-month 50% promo calendar month (YYYY-MM). */
export function isPromoMonth(month: string, promoFirstMonth?: string | null): boolean {
  return typeof promoFirstMonth === "string" && PROMO_MONTH_RE.test(promoFirstMonth) && month === promoFirstMonth;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function isoDateUtc(date: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const [year, month, day] = date.split("-").map(Number);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  return ms;
}

/**
 * Trip length in whole days: calendar days from start_date to end_date.
 * A same-day trip, or a trip with no usable end date, counts as 1 day.
 */
export function tripLengthDays(startDate: string, endDate: string | null): number {
  const start = isoDateUtc(startDate);
  const end = endDate ? isoDateUtc(endDate) : null;
  if (start === null || end === null) return 1;
  const days = Math.round((end - start) / DAY_MS);
  return days < 1 ? 1 : days;
}

/**
 * Fee rate in basis points. Exactly 7 and exactly 21 days are both in the 15% tier.
 * When `promo` is true (owner's first-month 50% promo), rates are halved: 1000 / 750 / 500 bps.
 */
export function feeRateBps(days: number, promo = false): number {
  if (days < 7) return promo ? 1000 : 2000;
  if (days <= 21) return promo ? 750 : 1500;
  return promo ? 500 : 1000;
}

/**
 * Fee on one trip, in integer cents, rounded half up (0.5 cent rounds up).
 * A base of zero or less earns no fee.
 */
export function managementFeeCents(baseCents: number, bps: number): number {
  if (!Number.isSafeInteger(baseCents) || !Number.isSafeInteger(bps)) throw new Error("integer cents only");
  if (baseCents <= 0 || bps <= 0) return 0;
  return Math.floor((baseCents * bps + 5000) / 10000);
}

export type StatementTripInput = {
  id: number;
  platform: string;
  externalTripId: string;
  startDate: string;
  endDate: string | null;
  status: string;
  countsAsIncome: boolean;
  /** Owner counted income: payout minus pass-through tax, delivery and reimbursements. Also the management-fee base. */
  incomeCents: number;
  /** Turo delivery fee inside the payout. Not owner income and not in the fee base. Missing = 0. */
  deliveryCents?: number;
  /** Tolls, gas and EV charging reimbursed by the renter, inside the payout. Not owner income, not in the fee base. */
  reimbursementCents?: number;
  /**
   * Extra mileage inside the payout (Turo Excess distance, Wheelbase Mileage Fee). 100% owner income.
   * From 2027-01-01 it is left out of the management-fee base only. Missing = 0.
   */
  extraMileageCents?: number;
  hasPending: boolean;
  pendingPayoutCents: number | null;
  /** payout - incomeCents (tax, delivery, reimbursements). Used to split tax across Wheelbase payments. Missing = 0. */
  passThroughCents?: number;
  /** FE-76: the date this line counts on. Missing = end date (or start date). */
  statementDate?: string;
  /** FE-76: the fee already figured for this line (per payment, plus any true-up). Can be negative. */
  feeCentsOverride?: number;
  /** FE-76: the tier shown for this line. */
  feeRateBpsOverride?: number;
  /** FE-76: set on a payment-based Wheelbase line. */
  payment?: PaymentLineInfo;
};

export type StatementExpenseInput = {
  id: number;
  entryDate: string;
  category: string;
  amountCents: number;
  note: string | null;
};

export type StatementPayoutInput = {
  id: number;
  periodMonth: string;
  paidDate: string;
  amountCents: number;
  note: string | null;
};

export type StatementTrip = StatementTripInput & {
  days: number;
  feeRateBps: number;
  feeCents: number;
};

/** First statement date on which extra mileage is 100% owner income and excluded from the fee base. */
export const EXTRA_MILEAGE_CUTOVER = "2027-01-01";

/** Extra mileage on this line, never negative, never more than counted owner income. Missing = 0. */
export function extraMileageCentsOf(trip: { extraMileageCents?: number; incomeCents: number }): number {
  const extra = Math.max(0, trip.extraMileageCents ?? 0);
  return Math.min(extra, Math.max(0, trip.incomeCents));
}

/** True when this line's statement date is on or after the 2027-01-01 extra-mileage carve-out. */
export function extraMileageCarveOutApplies(trip: { startDate: string; endDate: string | null; statementDate?: string }): boolean {
  return tripStatementDate(trip) >= EXTRA_MILEAGE_CUTOVER;
}

/**
 * Management-fee base for one line. Before 2027-01-01 this is counted income (extra mileage stays in).
 * On or after that date extra mileage is left out, and the base never goes below 0.
 */
export function feeBaseCents(trip: StatementTripInput): number {
  if (!extraMileageCarveOutApplies(trip)) return trip.incomeCents;
  return Math.max(0, trip.incomeCents - extraMileageCentsOf(trip));
}

export type MonthStatement = {
  month: string;
  /** Running balance at the start of the month, after earlier payouts. Positive or negative. */
  openingBalanceCents: number;
  incomeCents: number;
  /**
   * Extra mileage credited 100% to the owner this month (carve-out lines only). 0 before 2027-01-01
   * and when every counted line has none. Already inside incomeCents.
   */
  extraMileageCents: number;
  expenseCents: number;
  managementFeeCents: number;
  /** opening + income - expenses - fee, before this month's payouts. */
  closingBalanceCents: number;
  /** Payouts recorded against this month. */
  paidCents: number;
  /** closing - paid. Rolls into next month as its opening balance, positive or negative. */
  endingBalanceCents: number;
  /** max(0, ending): accrued surplus still owed to the owner through this month. */
  payoutDueCents: number;
  /** Payouts recorded for this month exceed the accrued surplus they could draw on. */
  overpaidCents: number;
  /** The month has not ended yet in America/New_York. */
  open: boolean;
  trips: StatementTrip[];
  expenses: StatementExpenseInput[];
  payouts: StatementPayoutInput[];
  /** FE-76: month-lock lines in this month (already inside incomeCents). Absent when there are none. */
  adjustments?: MonthAdjustment[];
};

export function feeForTrip(
  trip: StatementTripInput,
  options?: { promoFirstMonth?: string | null }
): StatementTrip {
  const days = tripLengthDays(trip.startDate, trip.endDate);
  const promo = isPromoMonth(tripStatementMonth(trip), options?.promoFirstMonth);
  if (trip.feeCentsOverride !== undefined) {
    const bps = trip.feeRateBpsOverride ?? feeRateBps(days, promo);
    return { ...trip, days, feeRateBps: bps, feeCents: trip.countsAsIncome ? trip.feeCentsOverride : 0 };
  }
  const bps = feeRateBps(days, promo);
  const feeCents = trip.countsAsIncome ? managementFeeCents(feeBaseCents(trip), bps) : 0;
  return { ...trip, days, feeRateBps: bps, feeCents };
}

export function nextMonth(month: string): string {
  const year = Number(month.slice(0, 4));
  const index = Number(month.slice(5, 7));
  return index === 12 ? `${year + 1}-01` : `${year}-${String(index + 1).padStart(2, "0")}`;
}

function monthOf(date: string): string {
  return date.slice(0, 7);
}

/**
 * The date a trip is attributed to on statements: its end date (scheduled end, so a paid
 * cancellation uses it too). A trip with no end date falls back to its start date so it is
 * never dropped. Fee tier length, utilization and manager assignment still use the start date.
 */
export function tripStatementDate(trip: { startDate: string; endDate: string | null; statementDate?: string }): string {
  return trip.statementDate || trip.endDate || trip.startDate;
}

export function tripStatementMonth(trip: { startDate: string; endDate: string | null; statementDate?: string }): string {
  return monthOf(tripStatementDate(trip));
}

/**
 * Builds one statement per month, oldest first, from the car's first activity month
 * through max(lastMonth, latest activity month). One running balance per car:
 *
 * balance through M = sum over months <= M of (income - expenses - fee)
 *                     - sum of payouts recorded for months <= M
 *
 * opening(m)   = ending(m - 1)              (0 for the first month)
 * closing(m)   = opening(m) + income(m) - expenses(m) - fee(m)
 * ending(m)    = closing(m) - paid(m)       (= balance through m)
 * payoutDue(m) = max(0, ending(m))
 *
 * A negative balance is the carried shortfall. An unpaid surplus is not owed separately:
 * it stays in the balance and is netted against later shortfalls before anything is paid.
 * Payouts are never rewritten; a re-import that changes income just moves the balance.
 */
export function buildStatements(input: {
  trips: StatementTripInput[];
  expenses: StatementExpenseInput[];
  payouts: StatementPayoutInput[];
  lastMonth: string;
  currentMonth: string;
  /** FE-76 month-lock lines. Each one is added to its month's income and listed on that month. */
  adjustments?: readonly MonthAdjustment[];
  /** Owner's one-time 50% first-month promo calendar month (YYYY-MM), or null/undefined when none. */
  promoFirstMonth?: string | null;
}): MonthStatement[] {
  const months = new Set<string>();
  // A trip that does not count as income (Booked, In-progress) never opens a month beyond the
  // current one, so a still-running trip stays off statements until it finishes.
  for (const trip of input.trips) {
    const month = tripStatementMonth(trip);
    if (trip.countsAsIncome || month <= input.currentMonth) months.add(month);
  }
  for (const expense of input.expenses) months.add(monthOf(expense.entryDate));
  for (const payout of input.payouts) months.add(payout.periodMonth);
  for (const adjustment of input.adjustments ?? []) months.add(adjustment.month);
  if (months.size === 0) return [];
  const sorted = [...months].sort();
  const first = sorted[0];
  const last = [sorted[sorted.length - 1], input.lastMonth].sort()[1];

  const statements: MonthStatement[] = [];
  let balance = 0;
  for (let month = first; month <= last; month = nextMonth(month)) {
    const trips = input.trips
      .filter((trip) => tripStatementMonth(trip) === month)
      .map((trip) => feeForTrip(trip, { promoFirstMonth: input.promoFirstMonth }));
    const expenses = input.expenses.filter((expense) => monthOf(expense.entryDate) === month);
    const payouts = input.payouts.filter((payout) => payout.periodMonth === month);
    const adjustments = (input.adjustments ?? []).filter((row) => row.month === month);
    const adjustmentCents = adjustments.reduce((sum, row) => sum + row.cents, 0);
    const incomeCents =
      trips.reduce((sum, trip) => sum + (trip.countsAsIncome ? trip.incomeCents : 0), 0) + adjustmentCents;
    const extraMileageCents = trips.reduce(
      (sum, trip) =>
        sum + (trip.countsAsIncome && extraMileageCarveOutApplies(trip) ? extraMileageCentsOf(trip) : 0),
      0
    );
    const feeCents = trips.reduce((sum, trip) => sum + trip.feeCents, 0);
    const expenseCents = expenses.reduce((sum, expense) => sum + expense.amountCents, 0);
    const paidCents = payouts.reduce((sum, payout) => sum + payout.amountCents, 0);
    const closing = balance + incomeCents - expenseCents - feeCents;
    const ending = closing - paidCents;
    statements.push({
      month,
      openingBalanceCents: balance,
      incomeCents,
      extraMileageCents,
      expenseCents,
      managementFeeCents: feeCents,
      closingBalanceCents: closing,
      paidCents,
      endingBalanceCents: ending,
      payoutDueCents: Math.max(0, ending),
      overpaidCents: Math.max(0, paidCents - Math.max(0, closing)),
      open: month >= input.currentMonth,
      trips,
      expenses,
      payouts,
      ...(adjustments.length > 0 ? { adjustments } : {}),
    });
    balance = ending;
  }
  return statements;
}

export function emptyStatement(month: string, currentMonth: string, openingBalanceCents = 0): MonthStatement {
  return {
    month,
    openingBalanceCents,
    incomeCents: 0,
    extraMileageCents: 0,
    expenseCents: 0,
    managementFeeCents: 0,
    closingBalanceCents: openingBalanceCents,
    paidCents: 0,
    endingBalanceCents: openingBalanceCents,
    payoutDueCents: Math.max(0, openingBalanceCents),
    overpaidCents: 0,
    open: month >= currentMonth,
    trips: [],
    expenses: [],
    payouts: [],
  };
}

/** Statement for one month, with a zero statement before the car's first activity. */
export function statementForMonth(
  statements: MonthStatement[],
  month: string,
  currentMonth: string
): MonthStatement {
  const found = statements.find((statement) => statement.month === month);
  if (found) return found;
  return emptyStatement(month, currentMonth);
}

/** Payout owed now: the accrued balance after the latest month, if positive. */
export function totalPayoutDueCents(statements: MonthStatement[]): number {
  const last = statements[statements.length - 1];
  return last ? last.payoutDueCents : 0;
}
