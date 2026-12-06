/**
 * Owner-facing views of the money report and expense list.
 *
 * The admin and owner routes share the same builders, which carry fields that only the company
 * needs. The owner routes pass their payload through these functions so the owner never receives:
 *   - who or when an expense was entered (createdBy, createdAt, updatedAt)
 *   - Turo delivery amounts (company and manager money, not owner income)
 *   - trip clock times (startAt, endAt); dates stay
 *
 * Admin responses are unchanged. Everything else in the payload is kept exactly as it was.
 */
import type { carMoneyReport } from "./money-store";

type Report = Awaited<ReturnType<typeof carMoneyReport>>;

function omit<T extends object, K extends string>(value: T, keys: readonly K[]): Omit<T, K> {
  const copy = { ...value } as Record<string, unknown>;
  for (const key of keys) delete copy[key];
  return copy as Omit<T, K>;
}

type ExpenseLike = { createdBy?: unknown; createdAt?: unknown; updatedAt?: unknown };

export function ownerExpenseView<T extends ExpenseLike>(expense: T) {
  return omit(expense, ["createdBy", "createdAt", "updatedAt"] as const);
}

export function ownerReportView(report: Report) {
  const totals = <T extends { deliveryCents: number }>(value: T) => omit(value, ["deliveryCents"] as const);
  return {
    ...report,
    monthTotals: totals(report.monthTotals),
    toDate: totals(report.toDate),
    allTime: totals(report.allTime),
    platforms: report.platforms.map((platform) => omit(platform, ["deliveryCents"] as const)),
    trips: report.trips.map((trip) => omit(trip, ["deliveryCents", "startAt", "endAt"] as const)),
    expenses: report.expenses.map(ownerExpenseView),
  };
}
