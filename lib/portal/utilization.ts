/**
 * Utilization: booked days divided by available days in a window.
 *
 * Booked day: a calendar day (America/New_York dates, stored as YYYY-MM-DD) on which the car
 * had a counted trip. A trip covers every day from its start date through its end date,
 * inclusive (no end date means the start day only). Days are a set per car, so a trip that
 * ends the day another starts counts that day once. Turo "Trip days" and the fee-tier trip
 * length are not used.
 *
 * Windows never reach before the car's ledger start (same start as ROI) and never past today,
 * so future days are neither booked nor available.
 *
 * Fleet average is pooled: total booked car-days over total available car-days. It is not the
 * mean of each car's percentage.
 */
import { DEFAULT_LEDGER_START_DATE } from "./ledger-start";

export const UTILIZATION_EMPTY_LABEL = "—";

/**
 * Statuses that mean the car was out on a trip, case-insensitive.
 *   Turo: Completed, In-progress.
 *   Wheelbase: Returned, Complete(d), and On Vacation (in progress: the guest has the car,
 *   per docs/portal-money-mvp-spec.md).
 * Everything else is not booked: cancellations (any status containing "cancel"), Turo
 * "Booked" (an upcoming reservation), and statuses we do not recognize.
 */
export function countsAsBookedStatus(status: string | null | undefined): boolean {
  const normalized = (status ?? "").trim().toLowerCase().replace(/[\s_-]+/g, " ");
  if (!normalized || normalized.includes("cancel")) return false;
  return (
    normalized === "completed" ||
    normalized === "complete" ||
    normalized === "returned" ||
    normalized === "in progress" ||
    normalized === "on vacation"
  );
}

export type UtilizationTrip = {
  startDate: string;
  endDate: string | null;
  status: string | null;
};

export type UtilizationWindow = { start: string; end: string };

/** Inclusive day numbers since the epoch for a YYYY-MM-DD string. */
function dayNumber(iso: string): number {
  const [year, month, day] = iso.split("-").map(Number);
  return Math.round(Date.UTC(year, month - 1, day) / 86_400_000);
}

/** Days in an inclusive window; zero when empty or inverted. */
export function windowDays(window: UtilizationWindow): number {
  return Math.max(0, dayNumber(window.end) - dayNumber(window.start) + 1);
}

function lastDayOfMonth(month: string): string {
  const year = Number(month.slice(0, 4));
  const monthIndex = Number(month.slice(5, 7));
  const last = new Date(Date.UTC(year, monthIndex, 0)).getUTCDate();
  return `${month}-${String(last).padStart(2, "0")}`;
}

/** Ledger start through today, inclusive. Empty when the ledger starts after today. */
export function lifetimeWindow(ledgerStart: string | null | undefined, today: string): UtilizationWindow {
  return { start: ledgerStart || DEFAULT_LEDGER_START_DATE, end: today };
}

/**
 * The month, clipped to start no earlier than the ledger start and end no later than today.
 * The current month therefore runs through today, a past month whole, a future month empty,
 * and a month wholly before the ledger start empty.
 */
export function monthWindow(
  month: string,
  ledgerStart: string | null | undefined,
  today: string
): UtilizationWindow {
  const ledger = ledgerStart || DEFAULT_LEDGER_START_DATE;
  const monthStart = `${month}-01`;
  const monthEnd = lastDayOfMonth(month);
  return {
    start: monthStart > ledger ? monthStart : ledger,
    end: monthEnd < today ? monthEnd : today,
  };
}

export type Utilization = {
  bookedDays: number;
  availableDays: number;
  /** bookedDays / availableDays, or null when no day is available. */
  ratio: number | null;
  /** One decimal ("42.9%"), or "—" when no day is available. */
  percentLabel: string;
  windowStart: string;
  windowEnd: string;
};

export function percentLabel(bookedDays: number, availableDays: number): string {
  if (availableDays <= 0) return UTILIZATION_EMPTY_LABEL;
  // Integer tenths, half up. Booked is never negative.
  const tenths = Math.floor((bookedDays * 2000 + availableDays) / (2 * availableDays));
  return `${Math.floor(tenths / 10)}.${tenths % 10}%`;
}

function makeUtilization(bookedDays: number, window: UtilizationWindow): Utilization {
  const availableDays = windowDays(window);
  return {
    bookedDays,
    availableDays,
    ratio: availableDays > 0 ? bookedDays / availableDays : null,
    percentLabel: percentLabel(bookedDays, availableDays),
    windowStart: window.start,
    windowEnd: window.end,
  };
}

/** Distinct booked days inside the window, counting only booked statuses. */
export function bookedDayCount(trips: readonly UtilizationTrip[], window: UtilizationWindow): number {
  if (windowDays(window) === 0) return 0;
  const first = dayNumber(window.start);
  const last = dayNumber(window.end);
  const days = new Set<number>();
  for (const trip of trips) {
    if (!countsAsBookedStatus(trip.status)) continue;
    const tripStart = dayNumber(trip.startDate);
    const tripEnd = trip.endDate && trip.endDate >= trip.startDate ? dayNumber(trip.endDate) : tripStart;
    for (let day = Math.max(tripStart, first); day <= Math.min(tripEnd, last); day += 1) days.add(day);
  }
  return days.size;
}

export function computeUtilization(trips: readonly UtilizationTrip[], window: UtilizationWindow): Utilization {
  return makeUtilization(bookedDayCount(trips, window), window);
}

export type CarUtilization = { lifetime: Utilization; month: Utilization };

export function carUtilization(
  trips: readonly UtilizationTrip[],
  input: { ledgerStart: string; month: string; today: string }
): CarUtilization {
  return {
    lifetime: computeUtilization(trips, lifetimeWindow(input.ledgerStart, input.today)),
    month: computeUtilization(trips, monthWindow(input.month, input.ledgerStart, input.today)),
  };
}

/** Pooled: sum of booked over sum of available. Each car already carries its own window. */
export function pooledUtilization(parts: readonly Pick<Utilization, "bookedDays" | "availableDays">[]): {
  bookedDays: number;
  availableDays: number;
  ratio: number | null;
  percentLabel: string;
} {
  const bookedDays = parts.reduce((sum, part) => sum + part.bookedDays, 0);
  const availableDays = parts.reduce((sum, part) => sum + part.availableDays, 0);
  return {
    bookedDays,
    availableDays,
    ratio: availableDays > 0 ? bookedDays / availableDays : null,
    percentLabel: percentLabel(bookedDays, availableDays),
  };
}

/** "12 of 28 days booked", or an explanation when the window has no available days. */
export function utilizationDetail(item: Pick<Utilization, "bookedDays" | "availableDays">): string {
  if (item.availableDays <= 0) return "No available days in this window yet";
  const noun = item.availableDays === 1 ? "day" : "days";
  return `${item.bookedDays} of ${item.availableDays} ${noun} booked`;
}
