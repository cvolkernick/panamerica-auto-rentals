/**
 * Wheelbase statements from actual payouts (FE-76 PR 2). Pure functions, integer cents.
 *
 * Approved by Chris on 2026-12-09:
 *   - Cutover: November 1, 2026, recalculated. A Wheelbase trip that would land on or after the cutover
 *     under the old rule (its end date) uses its stored payments. Earlier trips keep the trip-end rule, so
 *     no month before the cutover changes. Turo and other platforms are unchanged.
 *   - Each deposited payment counts in the month of its deposit date. A pending payment counts in no
 *     month; it is "still to come". A payment deposited before the first counted month (the cutover, or
 *     the car's ledger start if later) counts in that first month, so nothing is lost.
 *   - Tax (and any other pass-through the trip carries) is split across the trip's payments in proportion
 *     to each payment, with the rounding on the last payment, so the shares add up to the trip exactly.
 *   - The management fee is charged per payment at the tier for the trip length known when the payment
 *     was imported. Once the trip has ended, final fee = final tier x deposited income, and the difference
 *     is a fee true-up in the later of the end month and the last deposit month.
 *   - A trip with no stored payments yet (imported before migration 0027) keeps the trip-end rule until
 *     its transactions are re-imported.
 *   - A month locked at an amount actually paid stays at that amount. The difference goes into the next
 *     month as an "adjustment for <month>" line (applyMonthLocks).
 */
import {
  EXTRA_MILEAGE_CUTOVER,
  extraMileageCentsOf,
  feeRateBps,
  isPromoMonth,
  linePromo,
  managementFeeCents,
  promoWindow,
  type PromoOptions,
  nextMonth,
  tripLengthDays,
  tripStatementDate,
  type StatementTripInput,
} from "./statement";
import { reconcileTrip, type Reconcile } from "./reconcile";

/** First day the payment-based method applies (Chris, 2026-12-09). */
export const WHEELBASE_PAYMENT_CUTOVER = "2026-11-01";

export type PaymentInput = {
  id: number;
  /** null = pending. */
  depositDate: string | null;
  txnDate: string | null;
  payoutCents: number;
  /** Trip length when this payment was imported. null = use the trip's current length. */
  tripDays: number | null;
  /**
   * 0034: a Manual Charge that deposits a toll or fuel renter charge (lib/portal/reimbursements.ts). It is a
   * reimbursement of a business expense: never owner income, never in the fee or manager-pay base.
   */
  reimbursement?: boolean;
};

/** Per-trip, per-month figures an owner can follow: trip total = paid earlier + paid this month + still to come. */
export type PaymentLineInfo = {
  /** The trip row's payout from the latest import (the expected total). */
  tripPayoutCents: number;
  /** All stored payments of the trip, deposited and pending. */
  paymentsTotalCents: number;
  /** Deposited payments only. */
  depositedCents: number;
  /** Owner income of all stored payments (payments minus their tax shares). */
  tripIncomeTotalCents: number;
  paidEarlierCents: number;
  paidThisMonthCents: number;
  stillToComeCents: number;
  /** Fee true-up booked in this month line (0 when none). */
  feeTrueUpCents: number;
  /** Income in this line from payments deposited before the first counted month. */
  paidBeforeCutoverCents: number;
  /** Number of payments deposited in this month. */
  depositCount: number;
  /** Trip has ended (end date on or before today). */
  ended: boolean;
  /**
   * Set on the line that books the fee true-up when the final trip-length tier differs from the tier(s) the
   * earlier payments were charged at: those earlier tiers, in basis points. null otherwise.
   */
  previousRateBps: number[] | null;
  /**
   * A trip counts once in trip counts: in the month it ends, or in its last month with money when it has no
   * line in its end month. False on every other line of the trip.
   */
  countsAsTrip: boolean;
  /** Open, Settled or Flagged, with a one-line reason in owner terms (tax excluded), as the columns show. */
  reconcile: Reconcile;
};

export type PaymentTripLine = StatementTripInput & { payment: PaymentLineInfo };

function monthOf(date: string): string {
  return date.slice(0, 7);
}

function minString(a: string, b: string): string {
  return a < b ? a : b;
}

/** "2026-11" -> "2026-11-30". */
function lastDayOfMonth(month: string): string {
  const day = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  return month + "-" + String(day).padStart(2, "0");
}

function maxString(a: string, b: string): string {
  return a > b ? a : b;
}

/** a * b / c rounded half away from zero. */
function proportional(a: number, b: number, c: number): number {
  if (c === 0) return 0;
  const exact = (a * b) / c;
  return exact < 0 ? -Math.round(-exact) : Math.round(exact);
}

function orderPayments(payments: readonly PaymentInput[]): PaymentInput[] {
  return [...payments].sort((x, y) => {
    if ((x.depositDate === null) !== (y.depositDate === null)) return x.depositDate === null ? 1 : -1;
    const dx = x.depositDate ?? "";
    const dy = y.depositDate ?? "";
    if (dx !== dy) return dx < dy ? -1 : 1;
    const tx = x.txnDate ?? "";
    const ty = y.txnDate ?? "";
    if (tx !== ty) return tx < ty ? -1 : 1;
    return x.id - y.id;
  });
}

/** Shares of totalShare per amount (same order), with the rounding on the last one so they add up exactly. */
export function splitProportionally(amounts: readonly number[], totalShare: number): number[] {
  if (amounts.length === 0) return [];
  const base = amounts.reduce((sum, value) => sum + value, 0);
  const shares = amounts.map((value) => proportional(value, totalShare, base));
  const allButLast = shares.slice(0, -1).reduce((sum, value) => sum + value, 0);
  shares[shares.length - 1] = totalShare - allButLast;
  return shares;
}

/** True when this trip uses its payments (see the file comment). */
export function usesPayments(
  trip: StatementTripInput,
  payments: readonly PaymentInput[] | undefined,
  cutover: string = WHEELBASE_PAYMENT_CUTOVER
): boolean {
  return (
    trip.platform === "wheelbase" &&
    trip.countsAsIncome &&
    (payments?.length ?? 0) > 0 &&
    tripStatementDate(trip) >= cutover
  );
}

/** payout - owner income: pass-through tax (and delivery on platforms that have it). */
function passThroughCents(trip: StatementTripInput): number {
  return trip.passThroughCents ?? 0;
}

/**
 * Replace each payment-based Wheelbase trip with one line per month that has money for it (deposits or a
 * fee true-up). Every other trip passes through unchanged. Lines carry statementDate (the month they count
 * in) and feeCentsOverride, so buildStatements, the manager accrual and every other consumer of
 * StatementTripInput attribute them without knowing about payments.
 */
export function expandPaymentTrips(
  trips: readonly StatementTripInput[],
  paymentsByBooking: ReadonlyMap<string, readonly PaymentInput[]>,
  options: { today: string; floor?: string; cutover?: string; promoFirstMonth?: string | null; promoStartDate?: string | null }
): StatementTripInput[] {
  const cutover = options.cutover ?? WHEELBASE_PAYMENT_CUTOVER;
  const floorMonth = monthOf(maxString(cutover, options.floor ?? cutover));
  const promo: PromoOptions = {
    promoFirstMonth: options.promoFirstMonth ?? null,
    promoStartDate: options.promoStartDate ?? null,
  };
  const out: StatementTripInput[] = [];
  for (const raw of trips) {
    const { trip, payments } = withoutReimbursements(raw, paymentsByBooking.get(raw.externalTripId));
    if (!payments || !usesPayments(trip, payments, cutover)) {
      out.push(trip);
      continue;
    }
    out.push(...paymentLines(trip, payments, floorMonth, options.today, promo));
  }
  return out;
}

/**
 * 0034: take reimbursement payments (toll/fuel card charges) out of a Wheelbase trip. Their payout comes off the
 * trip's income (they are inside the trip payout) and moves to reimbursementCents; the payments left are the
 * owner's. Trips without such payments are returned unchanged.
 */
export function withoutReimbursements(
  trip: StatementTripInput,
  payments: readonly PaymentInput[] | undefined
): { trip: StatementTripInput; payments: readonly PaymentInput[] | undefined } {
  if (!payments || trip.platform !== "wheelbase" || !payments.some((p) => p.reimbursement)) return { trip, payments };
  const reimbursed = payments.filter((p) => p.reimbursement).reduce((sum, p) => sum + p.payoutCents, 0);
  return {
    trip: {
      ...trip,
      incomeCents: trip.incomeCents - reimbursed,
      reimbursementCents: (trip.reimbursementCents ?? 0) + reimbursed,
    },
    payments: payments.filter((p) => !p.reimbursement),
  };
}

function paymentLines(
  trip: StatementTripInput,
  stored: readonly PaymentInput[],
  floorMonth: string,
  today: string,
  promoInput: PromoOptions | string | null = null
): PaymentTripLine[] {
  const promoOptions: PromoOptions =
    typeof promoInput === "string" || promoInput === null ? { promoFirstMonth: promoInput } : promoInput;
  const promoFirstMonth = promoOptions.promoFirstMonth ?? null;
  const rolling = promoWindow(promoOptions.promoStartDate) !== null;
  const payments = orderPayments(stored);
  const tripPayoutCents = trip.incomeCents + passThroughCents(trip);
  // Tax is split in proportion to each payment over max(trip payout, stored-payments total). With a partial
  // import (stored payments add up to less than the trip) the missing payments keep their tax share, instead
  // of the first stored payment taking all of it. Rounding goes on the last payment only when the stored
  // payments cover the whole trip, so the shares add up to the tax exactly.
  const amounts = payments.map((p) => p.payoutCents);
  const storedTotal = amounts.reduce((sum, value) => sum + value, 0);
  const taxBase = Math.max(tripPayoutCents, storedTotal);
  const shares =
    taxBase === storedTotal
      ? splitProportionally(amounts, passThroughCents(trip))
      : amounts.map((value) => proportional(value, passThroughCents(trip), taxBase));
  const currentDays = tripLengthDays(trip.startDate, trip.endDate);
  // Extra mileage stays inside owner income. Split it across payments the same way as tax so a
  // payment-month line can show its share, without changing the tax or payment split itself.
  const extraShares = splitProportionally(amounts, extraMileageCentsOf(trip));
  const rows = payments.map((payment, index) => {
    const incomeCents = payment.payoutCents - shares[index];
    const extraMileageCents = extraShares[index] ?? 0;
    const month = payment.depositDate ? maxString(monthOf(payment.depositDate), floorMonth) : null;
    const promo = month !== null && isPromoMonth(month, promoFirstMonth);
    const tierDays = payment.tripDays ?? currentDays;
    // 0046: the rolling window is a property of the trip's days, not the deposit month. Each payment is charged
    // on the trip length known when it was imported, prorated by that length's trip days inside the window.
    const rollingPromo = rolling ? linePromo(trip, tierDays, null, promoOptions) : null;
    const bps = rollingPromo ? rollingPromo.displayBps : feeRateBps(tierDays, promo);
    const statementDate = payment.depositDate
      ? payment.depositDate < (floorMonth + "-01")
        ? floorMonth + "-01"
        : payment.depositDate
      : null;
    const carveOut = statementDate !== null && statementDate >= EXTRA_MILEAGE_CUTOVER;
    const feeBase = carveOut ? Math.max(0, incomeCents - Math.max(0, extraMileageCents)) : incomeCents;
    return {
      payment,
      incomeCents,
      extraMileageCents,
      bps,
      tierDays,
      feeCents: rollingPromo ? rollingPromo.fee(feeBase) : managementFeeCents(feeBase, bps),
      month,
      beforeFloor: payment.depositDate !== null && monthOf(payment.depositDate) < floorMonth,
      carveOut,
      promo,
    };
  });
  const deposited = rows.filter((row) => row.month !== null);
  const ended = trip.endDate !== null && trip.endDate <= today;
  const finalStandardBps = feeRateBps(currentDays, false);
  const finalPromoBps = feeRateBps(currentDays, true);
  let trueUpCents = 0;
  let trueUpMonth: string | null = null;
  const allDepositedPromo = deposited.length > 0 && deposited.every((row) => row.promo);
  if (ended && deposited.length > 0) {
    // True-up preserves each deposited payment's own extra-mileage cutover and promo-month eligibility:
    // payments deposited in the owner's promo month settle at the promo rate for the final trip length,
    // while payments in other months settle at the standard rate for the final trip length.
    const feeBaseOf = (row: (typeof deposited)[number]) =>
      row.carveOut ? Math.max(0, row.incomeCents - Math.max(0, row.extraMileageCents)) : row.incomeCents;
    const promoFeeBase = deposited.filter((row) => row.promo).reduce((sum, row) => sum + feeBaseOf(row), 0);
    const standardFeeBase = deposited.filter((row) => !row.promo).reduce((sum, row) => sum + feeBaseOf(row), 0);
    const charged = deposited.reduce((sum, row) => sum + row.feeCents, 0);
    let finalFeeCents: number;
    if (rolling) {
      // Rolling window: settle at the final trip length's day split. Fee bases are grouped by extra-mileage
      // cutover, and each group is settled group by group so no penny is created or lost: the first group gets
      // its own prorated fee, the last group gets the prorated fee of both groups minus the first group's.
      const finalPromo = linePromo(trip, currentDays, null, promoOptions);
      const groups = new Map<boolean, number>();
      for (const row of deposited) groups.set(row.carveOut, (groups.get(row.carveOut) ?? 0) + feeBaseOf(row));
      const bases = [...groups.values()];
      if (bases.length <= 1) {
        finalFeeCents = finalPromo.fee(bases[0] ?? 0);
      } else {
        const first = finalPromo.fee(bases[0]);
        finalFeeCents = first + (finalPromo.fee(bases[0] + bases[1]) - first);
      }
    } else {
      finalFeeCents =
        managementFeeCents(promoFeeBase, finalPromoBps) + managementFeeCents(standardFeeBase, finalStandardBps);
    }
    trueUpCents = finalFeeCents - charged;
    const lastDeposit = deposited.reduce((m, row) => maxString(m, row.month as string), floorMonth);
    trueUpMonth = maxString(maxString(monthOf(trip.endDate as string), lastDeposit), floorMonth);
  }

  const months = new Map<string, { income: number; extra: number; fee: number; count: number; before: number; lastDate: string; rates: number[] }>();
  for (const row of deposited) {
    const month = row.month as string;
    const entry = months.get(month) ?? { income: 0, extra: 0, fee: 0, count: 0, before: 0, lastDate: month + "-01", rates: [] };
    entry.rates.push(row.bps);
    entry.income += row.incomeCents;
    entry.extra += row.extraMileageCents;
    entry.fee += row.feeCents;
    entry.count += 1;
    if (row.beforeFloor) entry.before += row.incomeCents;
    const date = row.beforeFloor ? month + "-01" : (row.payment.depositDate as string);
    entry.lastDate = maxString(entry.lastDate, date);
    months.set(month, entry);
  }
  if (trueUpMonth !== null && trueUpCents !== 0) {
    const entry = months.get(trueUpMonth) ?? { income: 0, extra: 0, fee: 0, count: 0, before: 0, lastDate: trueUpMonth + "-01", rates: [] };
    entry.fee += trueUpCents;
    if (trip.endDate && monthOf(trip.endDate) === trueUpMonth) entry.lastDate = maxString(entry.lastDate, trip.endDate);
    months.set(trueUpMonth, entry);
  }

  const paymentsTotalCents = payments.reduce((sum, p) => sum + p.payoutCents, 0);
  const depositedCents = deposited.reduce((sum, row) => sum + row.payment.payoutCents, 0);
  // The owner's total for the trip: what the trip row says (payout minus tax), or more if the stored payments
  // add up to more. "Still to come" is this minus what is deposited, so a partial import shows the missing money.
  const tripIncomeTotalCents = Math.max(
    trip.incomeCents,
    rows.reduce((sum, row) => sum + row.incomeCents, 0)
  );
  const pending = rows.filter((row) => row.month === null);
  const finalRolling = rolling ? linePromo(trip, currentDays, null, promoOptions) : null;
  const trueUpDisplayBps = finalRolling
    ? finalRolling.displayBps
    : allDepositedPromo || (trueUpMonth !== null && isPromoMonth(trueUpMonth, promoFirstMonth))
      ? finalPromoBps
      : finalStandardBps;
  const rollingMarks =
    finalRolling && finalRolling.promoDays > 0
      ? { promoDays: finalRolling.promoDays, promoTripDays: currentDays }
      : {};
  const earlierRates = [...new Set(deposited.map((row) => row.bps))].filter((bps) => bps !== trueUpDisplayBps);
  const sortedMonths = [...months.keys()].sort();
  const endMonth = trip.endDate ? monthOf(trip.endDate) : null;
  const countMonth = endMonth !== null && months.has(endMonth) ? endMonth : sortedMonths[sortedMonths.length - 1];
  // Same basis as the columns: owner income (tax excluded). Expected = the trip row's payout minus tax.
  const depositedIncomeCents = deposited.reduce((sum, row) => sum + row.incomeCents, 0);
  const latestMonth = sortedMonths[sortedMonths.length - 1];
  // Each month line gets the status of its own position: payments through the end of that month against the
  // trip total. An earlier line is judged as of the end of its month; the trip's latest line as of today, so a
  // short balance that goes stale later still shows on the latest line. The admin reconciliation page keeps
  // its trip-level status.
  const reconcileForMonth = (month: string, paidThroughCents: number): Reconcile => {
    const asOf = month === latestMonth ? today : minString(today, lastDayOfMonth(month));
    return reconcileTrip(
      {
        endDate: trip.endDate,
        tripPayoutCents: trip.incomeCents,
        depositedCents: paidThroughCents,
        pendingCount: pending.length,
        partlyPaid: trip.partlyPaid === true,
        renterDueCents: trip.partlyPaid === true ? Math.max(0, trip.renterDueCents ?? 0) : 0,
      },
      asOf
    );
  };
  const lines: PaymentTripLine[] = [];
  let paidEarlier = 0;
  for (const month of sortedMonths) {
    const entry = months.get(month)!;
    const isTrueUp = month === trueUpMonth && trueUpCents !== 0;
    lines.push({
      ...trip,
      statementDate: entry.lastDate,
      incomeCents: entry.income,
      extraMileageCents: entry.extra,
      feeCentsOverride: entry.fee,
      // The tier charged on this month's payments; the month with the true-up shows the final tier.
      feeRateBpsOverride: isTrueUp
        ? trueUpDisplayBps
        : entry.rates.length > 0
          ? entry.rates[entry.rates.length - 1]
          : finalRolling
            ? finalRolling.displayBps
            : isPromoMonth(month, promoFirstMonth)
              ? finalPromoBps
              : finalStandardBps,
      ...rollingMarks,
      hasPending: pending.length > 0,
      pendingPayoutCents: pending.reduce((sum, row) => sum + row.payment.payoutCents, 0),
      payment: {
        tripPayoutCents,
        paymentsTotalCents,
        depositedCents,
        tripIncomeTotalCents,
        paidEarlierCents: paidEarlier,
        paidThisMonthCents: entry.income,
        stillToComeCents: tripIncomeTotalCents - paidEarlier - entry.income,
        feeTrueUpCents: isTrueUp ? trueUpCents : 0,
        paidBeforeCutoverCents: entry.before,
        depositCount: entry.count,
        ended,
        previousRateBps: isTrueUp && earlierRates.length > 0 ? earlierRates : null,
        countsAsTrip: month === countMonth,
        reconcile: reconcileForMonth(month, paidEarlier + entry.income),
      },
    });
    paidEarlier += entry.income;
  }
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Month locks
// ---------------------------------------------------------------------------------------------

export type MonthLock = { month: string; lockedCents: number };

export type MonthAdjustment = {
  /** Month the line is posted in. */
  month: string;
  /** Month the adjustment is about. */
  forMonth: string;
  cents: number;
  /** held_at_paid: brings a locked month back to what was paid. adjustment_for: the difference, carried. */
  kind: "held_at_paid" | "adjustment_for";
  label: string;
};

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export function monthName(month: string): string {
  return MONTH_NAMES[Number(month.slice(5, 7)) - 1] ?? month;
}

/**
 * A locked month stays at the amount that was actually paid. If the recomputed amount differs, the month
 * gets a "held at amount paid" line that brings it back, and the next month gets the difference as an
 * "adjustment for <month>" line. Totals across months are unchanged. Chained locks carry forward in order.
 * The computed rows are the per-month amounts (manager share, or a car's income minus fee) before any lock.
 */
export function applyMonthLocks(
  computed: readonly { month: string; cents: number }[],
  locks: readonly MonthLock[]
): MonthAdjustment[] {
  const byMonth = new Map<string, number>();
  for (const row of computed) byMonth.set(row.month, (byMonth.get(row.month) ?? 0) + row.cents);
  const carried = new Map<string, number>();
  const out: MonthAdjustment[] = [];
  for (const lock of [...locks].sort((a, b) => (a.month < b.month ? -1 : a.month > b.month ? 1 : 0))) {
    const effective = (byMonth.get(lock.month) ?? 0) + (carried.get(lock.month) ?? 0);
    const difference = effective - lock.lockedCents;
    if (difference === 0) continue;
    const next = nextMonth(lock.month);
    out.push({
      month: lock.month,
      forMonth: lock.month,
      cents: -difference,
      kind: "held_at_paid",
      label: "Held at amount paid for " + monthName(lock.month),
    });
    out.push({
      month: next,
      forMonth: lock.month,
      cents: difference,
      kind: "adjustment_for",
      label: "Adjustment for " + monthName(lock.month),
    });
    carried.set(next, (carried.get(next) ?? 0) + difference);
  }
  return out;
}
