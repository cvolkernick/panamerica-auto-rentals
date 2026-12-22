/**
 * Owner-facing views of money reports, statements, and the fleet summary.
 *
 * Admin and owner routes share the same builders, which carry fields that only the company
 * needs. Owner routes pass their payload through these allowlists so the owner never receives:
 *   - who or when an expense or payout was entered (createdBy, createdAt, updatedAt)
 *   - Turo delivery amounts (company and manager money, not owner income)
 *   - trip clock times (startAt, endAt); dates stay
 *   - platform fees (income is already net of them)
 *   - pending deposits
 *   - the fee-tier table (feeTiers). A statement trip's own rate (feeRateBps) is shown again from 12/9 (Chris).
 *   - raw platform keys: Wheelbase is "Direct", manual/other income is "Other", Turo stays "Turo"
 *   - payout method (there is no method field; payouts expose Paid records only)
 *
 * Admin and manager responses are unchanged. The allowlists are explicit so a new builder field
 * cannot leak to owners by accident.
 */
import { platformGroup } from "./owner-analytics";
import type { carMoneyReport } from "./money-store";
import type { carStatement, fleetStatement } from "./statement-store";

type Report = Awaited<ReturnType<typeof carMoneyReport>>;
type Statement = Awaited<ReturnType<typeof carStatement>>;
type Fleet = Awaited<ReturnType<typeof fleetStatement>>;

function omit<T extends object, K extends string>(value: T, keys: readonly K[]): Omit<T, K> {
  const copy = { ...value } as Record<string, unknown>;
  for (const key of keys) delete copy[key];
  return copy as Omit<T, K>;
}

type ExpenseLike = { createdBy?: unknown; createdAt?: unknown; updatedAt?: unknown };

export function ownerExpenseView<T extends ExpenseLike>(expense: T) {
  return omit(expense, ["createdBy", "createdAt", "updatedAt"] as const);
}

function ownerPlatformLabel(platform: string): string {
  return platformGroup(platform).label;
}

function ownerTotals(totals: Report["monthTotals"]) {
  return {
    payoutCents: totals.payoutCents,
    taxCents: totals.taxCents,
    incomeCents: totals.incomeCents,
    expenseCents: totals.expenseCents,
    netCents: totals.netCents,
    grossCents: totals.grossCents,
  };
}

function ownerPlatforms(rows: Report["platforms"]) {
  const groups = new Map<
    string,
    { platform: string; payoutCents: number; taxCents: number | null; incomeCents: number }
  >();
  const order = ["turo", "direct", "other"] as const;
  for (const row of rows) {
    const { key, label } = platformGroup(row.platform);
    const current = groups.get(key) ?? { platform: label, payoutCents: 0, taxCents: null, incomeCents: 0 };
    current.payoutCents += row.payoutCents;
    current.incomeCents += row.incomeCents;
    if (row.taxCents !== null) current.taxCents = (current.taxCents ?? 0) + row.taxCents;
    groups.set(key, current);
  }
  return order.flatMap((key) => {
    const row = groups.get(key);
    return row ? [row] : [];
  });
}

function ownerReportTrip(trip: Report["trips"][number]) {
  return {
    id: trip.id,
    platform: ownerPlatformLabel(trip.platform),
    externalTripId: trip.externalTripId,
    startDate: trip.startDate,
    endDate: trip.endDate,
    status: trip.status,
    countsAsIncome: trip.countsAsIncome,
    grossCents: trip.grossCents,
    payoutCents: trip.payoutCents,
    taxCents: trip.taxCents,
    extraMileageCents: trip.extraMileageCents ?? 0,
  };
}

export function ownerReportView(report: Report) {
  return {
    month: report.month,
    attribution: report.attribution,
    ledgerStartDate: report.ledgerStartDate,
    monthTotals: ownerTotals(report.monthTotals),
    toDate: ownerTotals(report.toDate),
    allTime: ownerTotals(report.allTime),
    platforms: ownerPlatforms(report.platforms),
    trips: report.trips.map(ownerReportTrip),
    expenses: report.expenses.map(ownerExpenseView),
  };
}

function ownerStatementTrip(trip: Statement["statement"]["trips"][number]) {
  return {
    id: trip.id,
    platform: ownerPlatformLabel(trip.platform),
    externalTripId: trip.externalTripId,
    startDate: trip.startDate,
    endDate: trip.endDate,
    status: trip.status,
    countsAsIncome: trip.countsAsIncome,
    incomeCents: trip.incomeCents,
    extraMileageCents: trip.extraMileageCents ?? 0,
    days: trip.days,
    feeCents: trip.feeCents,
    // Chris 12/9: owners see the tier each trip was charged at (the Rate column), but not the tier table.
    feeRateBps: trip.feeRateBps,
    ...(trip.promoDays !== undefined ? { promoDays: trip.promoDays, promoTripDays: trip.promoTripDays } : {}),
    ...(trip.payment
      ? {
          payment: {
            tripIncomeTotalCents: trip.payment.tripIncomeTotalCents,
            paidEarlierCents: trip.payment.paidEarlierCents,
            paidThisMonthCents: trip.payment.paidThisMonthCents,
            stillToComeCents: trip.payment.stillToComeCents,
            feeTrueUpCents: trip.payment.feeTrueUpCents,
            previousRateBps: trip.payment.previousRateBps,
            paidBeforeCutoverCents: trip.payment.paidBeforeCutoverCents,
            reconcile: { status: trip.payment.reconcile.status, reason: trip.payment.reconcile.reason },
          },
        }
      : {}),
  };
}

function ownerMonthStatement(statement: Statement["statement"]) {
  return {
    month: statement.month,
    openingBalanceCents: statement.openingBalanceCents,
    incomeCents: statement.incomeCents,
    extraMileageCents: statement.extraMileageCents ?? 0,
    expenseCents: statement.expenseCents,
    managementFeeCents: statement.managementFeeCents,
    closingBalanceCents: statement.closingBalanceCents,
    open: statement.open,
    trips: statement.trips.map(ownerStatementTrip),
    expenses: statement.expenses,
    adjustments: (statement.adjustments ?? []).map((line) => ({ month: line.month, forMonth: line.forMonth, cents: line.cents, kind: line.kind, label: line.label })),
  };
}

export function ownerStatementView(data: Statement) {
  return {
    car: data.car,
    month: data.month,
    currentMonth: data.currentMonth,
    ledgerStartDate: data.ledgerStartDate,
    promoFirstMonth: data.promoFirstMonth,
    promoApplied: data.promoApplied,
    promoStartDate: data.promoStartDate,
    promoWindow: data.promoWindow,
    utilization: data.utilization,
    rules: {
      attribution: data.rules.attribution,
      fee: data.rules.fee,
      start: data.rules.start,
      carry: data.rules.carry,
    },
    statement: ownerMonthStatement(data.statement),
    history: data.history.map((row) => ({
      month: row.month,
      openingBalanceCents: row.openingBalanceCents,
      incomeCents: row.incomeCents,
      extraMileageCents: row.extraMileageCents ?? 0,
      expenseCents: row.expenseCents,
      managementFeeCents: row.managementFeeCents,
      closingBalanceCents: row.closingBalanceCents,
      open: row.open,
    })),
  };
}

function ownerPayoutView(payout: { id: number; periodMonth: string; paidDate: string; amountCents: number; note: string | null }) {
  return {
    id: payout.id,
    periodMonth: payout.periodMonth,
    paidDate: payout.paidDate,
    amountCents: payout.amountCents,
    note: payout.note,
  };
}

export function ownerFleetStatementView(data: Fleet) {
  return {
    month: data.month,
    open: data.open,
    currentMonth: data.currentMonth,
    promoFirstMonth: data.promoFirstMonth,
    promoApplied: data.promoApplied,
    promoStartDate: data.promoStartDate,
    promoWindow: data.promoWindow,
    cars: data.cars.map((row) => ({
      carId: row.carId,
      year: row.year,
      make: row.make,
      model: row.model,
      licensePlate: row.licensePlate,
      grossCents: row.grossCents,
      extraMileageCents: row.extraMileageCents ?? 0,
      expenseCents: row.expenseCents,
      panamericaShareCents: row.panamericaShareCents,
      ownerNetCents: row.ownerNetCents,
      netToDateCents: row.netToDateCents,
      utilization: row.utilization,
    })),
    totals: data.totals,
    payouts: {
      thisMonth: data.payouts.thisMonth.map(ownerPayoutView),
      thisMonthCents: data.payouts.thisMonthCents,
      throughMonthCents: data.payouts.throughMonthCents,
      all: data.payouts.all.map(ownerPayoutView),
    },
    // Owner repayments (car history A2): the owner's own entries, allowlisted field by field.
    ...(data.repayments
      ? {
          repayments: {
            thisMonthCents: data.repayments.thisMonthCents,
            throughMonthCents: data.repayments.throughMonthCents,
            all: ("all" in data.repayments ? data.repayments.all : []).map((line) => ({
              id: line.id,
              kind: line.kind,
              receivedDate: line.receivedDate,
              amountCents: line.amountCents,
              methodNote: line.methodNote,
              reversesId: line.reversesId,
              reversed: line.reversed,
              hasReceipt: line.hasReceipt,
            })),
          },
        }
      : {}),
    balanceCents: data.balanceCents,
    amountDueCents: data.amountDueCents,
    utilization: data.utilization,
  };
}
