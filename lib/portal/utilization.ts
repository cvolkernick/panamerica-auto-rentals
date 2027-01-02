/**
 * Utilization: booked days divided by available days in a window.
 *
 * Booked day: a rented night (America/New_York dates, stored as YYYY-MM-DD) on which the car
 * had a counted trip. A trip covers every night from its start date up to, but not including,
 * its checkout (end) date, matching average daily rate. A same-day trip or a trip with no
 * usable end date counts as 1. Days are a set per car, so overlapping trips count a night
 * once. Turo "Trip days" and the fee-tier trip length are not used.
 *
 * Windows never reach before the car's ledger start (same start as ROI) and never past today,
 * so future days are neither booked nor available.
 *
 * Fleet average is pooled: total booked car-days over total available car-days. It is not the
 * mean of each car's percentage.
 */
import { formatUsdFromCents } from "./ledger";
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

/** Distinct booked nights inside the window, counting only booked statuses. */
export function bookedDayCount(trips: readonly UtilizationTrip[], window: UtilizationWindow): number {
  return bookedDaySet(trips, window).size;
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

// ---------------------------------------------------------------------------------------------
// Admin car detail slice (calendar states, service days, ADR). Utilization booked days use the
// same rented-night rule as ADR; service and blocked days stay inclusive of both ends.
// ---------------------------------------------------------------------------------------------

/** A hold on the car that is not a rental. Both kinds render as the calendar's service state. */
export type UtilizationBlockKind = "service" | "blocked";

/**
 * Inclusive YYYY-MM-DD range. Loaded from car_blocks (migration 0044) by the admin and owner views;
 * before that migration, or when no blocks exist, callers pass none (service days 0).
 */
export type UtilizationBlock = { startDate: string; endDate: string; kind: UtilizationBlockKind };

/** A trip with the money fields ADR needs. `taxCents` and `deliveryCents` are pass-through, not owner income. */
export type IncomeTrip = UtilizationTrip & {
  countsAsIncome: boolean;
  payoutCents: number;
  taxCents?: number | null;
  deliveryCents?: number | null;
  /** Tolls, gas and EV charging reimbursements (pass-through, not owner income). */
  reimbursementCents?: number | null;
  /**
   * Booking subtotal and platform, used only to spot a Wheelbase booking whose payout is partial
   * (payout below the subtotal, for example scheduled charges that failed). Missing = full tax.
   */
  grossCents?: number | null;
  platform?: string | null;
};

/**
 * "reserved" is only produced by withReservedDays (an upcoming reservation on a day after today).
 * carUtilizationDetail never emits it, so existing callers keep their outputs.
 * "blocked" (FE-156) is a calendar block of kind "blocked"; it is only emitted when such a block exists.
 */
export type CalendarDayState = "booked" | "service" | "blocked" | "available" | "future" | "reserved" | "out_of_window";
export type CalendarDay = { date: string; state: CalendarDayState };

function isoFromDayNumber(day: number): string {
  return new Date(day * 86_400_000).toISOString().slice(0, 10);
}

/** First and last day numbers of a trip, inclusive. No usable end date means the start day only. */
function dayRange(startDate: string, endDate: string | null): { first: number; last: number } {
  const first = dayNumber(startDate);
  const last = endDate && endDate >= startDate ? dayNumber(endDate) : first;
  return { first, last };
}

/**
 * Pass-through tax inside the payout.
 *
 * Wheelbase payout is the transaction credit minus debit, and that credit includes the tax the guest
 * actually paid. On a fully paid booking the payout is at least the booking subtotal (gross), so the
 * stored tax is subtracted in full. When the payout is below the subtotal, part of the booking was
 * never collected (booking 17348337: $413.75 paid of $791.76, $378.01 still due), yet tax_cents is the
 * tax on the whole booking, including the unpaid part. Only the collected share is in the payout, so
 * the tax comes off in proportion: tax x payout / gross. Other platforms store no tax.
 */
export function passThroughTaxCents(
  trip: Pick<IncomeTrip, "payoutCents" | "taxCents"> & Pick<Partial<IncomeTrip>, "grossCents" | "platform">
): number {
  const tax = trip.taxCents ?? 0;
  const gross = trip.grossCents ?? null;
  const wheelbase = (trip.platform ?? "").trim().toLowerCase() === "wheelbase";
  if (!wheelbase || tax <= 0 || gross === null || gross <= 0 || trip.payoutCents <= 0 || trip.payoutCents >= gross) {
    return tax;
  }
  return Math.min(tax, Math.round((tax * trip.payoutCents) / gross));
}

/** Owner counted income: payout minus pass-through tax minus delivery. Same figure as statements. */
export function tripIncomeCents(
  trip: Pick<IncomeTrip, "payoutCents" | "taxCents" | "deliveryCents"> &
    Pick<Partial<IncomeTrip>, "reimbursementCents" | "grossCents" | "platform">
): number {
  return (
    trip.payoutCents -
    passThroughTaxCents(trip) -
    (trip.deliveryCents ?? 0) -
    Math.max(0, trip.reimbursementCents ?? 0)
  );
}

/**
 * Rental days of a trip: the nights from start to end (end - start), which is what Wheelbase "Nights"
 * and the rental price are based on. The checkout day is not a rental day. A same-day trip (or a trip
 * with no usable end date) counts as 1. Utilization, the calendar, and ADR all use these nights.
 */
export function rentalDayRange(startDate: string, endDate: string | null): { first: number; last: number } {
  const first = dayNumber(startDate);
  const end = endDate && endDate > startDate ? dayNumber(endDate) : first + 1;
  return { first, last: Math.max(first, end - 1) };
}

/**
 * Nights of a trip that fall in the window: the intersection of [trip start, checkout) and
 * [window.start, window.end + 1). Built on rentalDayRange. Same-day trips and trips with no
 * usable end date contribute the start day when it falls in the window.
 */
export function clippedTripNights(
  startDate: string,
  endDate: string | null,
  window: UtilizationWindow
): string[] {
  if (windowDays(window) === 0) return [];
  const range = rentalDayRange(startDate, endDate);
  const first = Math.max(range.first, dayNumber(window.start));
  const last = Math.min(range.last, dayNumber(window.end));
  const nights: string[] = [];
  for (let day = first; day <= last; day += 1) nights.push(isoFromDayNumber(day));
  return nights;
}

/** Distinct rental day numbers of finished, income-counted trips inside the window (the ADR denominator). */
export function rentalDaySet(trips: readonly UtilizationTrip[], window: UtilizationWindow): Set<number> {
  const days = new Set<number>();
  if (windowDays(window) === 0) return days;
  const first = dayNumber(window.start);
  const last = dayNumber(window.end);
  for (const trip of trips) {
    const range = rentalDayRange(trip.startDate, trip.endDate);
    for (let day = Math.max(range.first, first); day <= Math.min(range.last, last); day += 1) days.add(day);
  }
  return days;
}

/**
 * ADR only uses finished trips. Counted-booked statuses minus the in-progress ones
 * (Turo In-progress, Wheelbase On Vacation): their money is not settled yet.
 */
function countsForAdrStatus(status: string | null | undefined): boolean {
  const normalized = (status ?? "").trim().toLowerCase().replace(/[\s_-]+/g, " ");
  return normalized === "completed" || normalized === "complete" || normalized === "returned";
}

/** Distinct booked night numbers inside the window (the set behind bookedDayCount). */
export function bookedDaySet(trips: readonly UtilizationTrip[], window: UtilizationWindow): Set<number> {
  const days = new Set<number>();
  if (windowDays(window) === 0) return days;
  for (const trip of trips) {
    if (!countsAsBookedStatus(trip.status)) continue;
    for (const night of clippedTripNights(trip.startDate, trip.endDate, window)) days.add(dayNumber(night));
  }
  return days;
}

/**
 * Block day numbers for the calendar, split by kind, over the whole displayed month (days after today
 * included, so an upcoming service day shows). Booked days are removed (a booked day always wins); a day
 * covered by both a service and a blocked block shows as service. Days before the ledger start are removed.
 */
export function calendarBlockDaySets(
  blocks: readonly UtilizationBlock[],
  month: string,
  ledgerStart: string,
  booked: ReadonlySet<number>
): { service: Set<number>; blocked: Set<number> } {
  const service = new Set<number>();
  const blocked = new Set<number>();
  const first = Math.max(dayNumber(month + "-01"), dayNumber(ledgerStart));
  const last = dayNumber(lastDayOfMonth(month));
  for (const block of blocks) {
    const range = dayRange(block.startDate, block.endDate);
    for (let day = Math.max(range.first, first); day <= Math.min(range.last, last); day += 1) {
      if (booked.has(day)) continue;
      (block.kind === "blocked" ? blocked : service).add(day);
    }
  }
  for (const day of service) blocked.delete(day);
  return { service, blocked };
}

/** Distinct block day numbers inside the window, minus booked days (a booked day always wins). */
export function serviceDaySet(
  blocks: readonly UtilizationBlock[],
  window: UtilizationWindow,
  booked: ReadonlySet<number>
): Set<number> {
  const days = new Set<number>();
  if (windowDays(window) === 0) return days;
  const first = dayNumber(window.start);
  const last = dayNumber(window.end);
  for (const block of blocks) {
    const range = dayRange(block.startDate, block.endDate);
    for (let day = Math.max(range.first, first); day <= Math.min(range.last, last); day += 1) {
      if (!booked.has(day)) days.add(day);
    }
  }
  return days;
}

/**
 * The part of a trip's counted income that falls in the window, by rental days (checkout day
 * excluded, so a trip ending on the 1st puts nothing in the new month):
 * income x (rental days in window) / (rental days in the whole trip). Allocated as a running floor,
 * so the pieces of one trip across adjacent windows always sum to exactly its income (no lost cents).
 */
export function proratedIncomeCents(trip: IncomeTrip, window: UtilizationWindow): number {
  if (windowDays(window) === 0) return 0;
  const range = rentalDayRange(trip.startDate, trip.endDate);
  const lo = Math.max(range.first, dayNumber(window.start));
  const hi = Math.min(range.last, dayNumber(window.end));
  if (lo > hi) return 0;
  const income = tripIncomeCents(trip);
  const total = range.last - range.first + 1;
  const through = Math.floor((income * (hi - range.first + 1)) / total);
  const before = Math.floor((income * (lo - range.first)) / total);
  return through - before || 0;
}

export type AverageDailyRate = {
  /** Rounded half away from zero to whole cents, or null when no day counts. */
  cents: number | null;
  /** "$86.00", or "—" when no day counts. */
  label: string;
  /** Distinct rental days in the window from the trips that earned the income (checkout days excluded). */
  bookedDays: number;
  /** Prorated counted income in the window, in cents. */
  incomeCents: number;
};

/**
 * ADR = prorated counted income / rental days of those same trips, in the window.
 * Only finished trips with counts_as_income = 1 take part. In-progress trips (Turo In-progress,
 * Wheelbase On Vacation) are booked days for utilization but are left out here, and cancellations
 * (including paid ones) are not counted.
 */
export function averageDailyRate(trips: readonly IncomeTrip[], window: UtilizationWindow): AverageDailyRate {
  const earning = trips.filter((trip) => trip.countsAsIncome && countsForAdrStatus(trip.status));
  const days = rentalDaySet(earning, window).size;
  const incomeCents = earning.reduce((sum, trip) => sum + proratedIncomeCents(trip, window), 0);
  if (days === 0) return { cents: null, label: UTILIZATION_EMPTY_LABEL, bookedDays: 0, incomeCents };
  const magnitude = Math.floor((Math.abs(incomeCents) * 2 + days) / (2 * days));
  const cents = incomeCents < 0 ? -magnitude : magnitude;
  return { cents, label: formatUsdFromCents(cents), bookedDays: days, incomeCents };
}

/** Number of empty cells before day 1 in a week grid. weekStart 0 = Sunday, 1 = Monday. */
export function calendarLeadingPad(month: string, weekStart: 0 | 1 = 0): number {
  const weekday = new Date(`${month}-01T00:00:00Z`).getUTCDay();
  return (weekday - weekStart + 7) % 7;
}

/** One entry per civil day of the month. Windows decide which days are in the denominator. */
export function calendarDays(
  month: string,
  input: {
    ledgerStart: string;
    today: string;
    booked: ReadonlySet<number>;
    service: ReadonlySet<number>;
    /** FE-156: days held by a block of kind "blocked". Optional; absent means none. */
    blocked?: ReadonlySet<number>;
    /**
     * FE-156: block days over the whole month, days after today included. A future day in one of these
     * sets shows as service / blocked instead of "future" or "reserved". Absent: old behavior.
     */
    futureService?: ReadonlySet<number>;
    futureBlocked?: ReadonlySet<number>;
  }
): CalendarDay[] {
  const first = dayNumber(`${month}-01`);
  const last = dayNumber(lastDayOfMonth(month));
  const days: CalendarDay[] = [];
  for (let day = first; day <= last; day += 1) {
    const date = isoFromDayNumber(day);
    let state: CalendarDayState;
    if (date < input.ledgerStart) state = "out_of_window";
    else if (date > input.today) {
      state = input.futureService?.has(day) ? "service" : input.futureBlocked?.has(day) ? "blocked" : "future";
    } else if (input.booked.has(day)) state = "booked";
    else if (input.service.has(day)) state = "service";
    else if (input.blocked?.has(day)) state = "blocked";
    else state = "available";
    days.push({ date, state });
  }
  return days;
}

export type CarUtilizationDetail = {
  month: string;
  windowStart: string;
  windowEnd: string;
  today: string;
  /** Same object shape and values carUtilization(...).month returns. Blocks never change it. */
  utilization: Utilization;
  /** In the window, not booked, not service. */
  idleDays: number;
  /** Block days in the window that are not booked (both kinds). 0 when no blocks are passed. */
  serviceDays: number;
  /** Of serviceDays, days held by a block of kind "service". */
  serviceKindDays: number;
  /** Of serviceDays, days held only by a block of kind "blocked". */
  blockedKindDays: number;
  /** True when any block touches a day of the displayed month (days after today included). */
  hasBlocksInMonth: boolean;
  adrCents: number | null;
  adrLabel: string;
  adrBookedDays: number;
  adrIncomeCents: number;
  days: CalendarDay[];
};

/** Everything the admin car page (and later the owner views) shows for one car and month. */
export function carUtilizationDetail(
  trips: readonly IncomeTrip[],
  blocks: readonly UtilizationBlock[],
  input: { ledgerStart: string; month: string; today: string }
): CarUtilizationDetail {
  const window = monthWindow(input.month, input.ledgerStart, input.today);
  const booked = bookedDaySet(trips, window);
  const service = serviceDaySet(blocks, window, booked);
  const utilization = makeUtilization(booked.size, window);
  const adr = averageDailyRate(trips, window);
  // FE-156: split the counted block days by kind, and find block days over the whole month for the calendar.
  const kindSets = calendarBlockDaySets(blocks, input.month, input.ledgerStart, booked);
  const windowFirst = dayNumber(window.start);
  const windowLast = dayNumber(window.end);
  const inWindow = (day: number) => windowDays(window) > 0 && day >= windowFirst && day <= windowLast;
  const blockedKindDays = [...kindSets.blocked].filter((day) => inWindow(day) && service.has(day)).length;
  const serviceKindDays = service.size - blockedKindDays;
  const monthSets = calendarBlockDaySets(
    blocks,
    input.month,
    input.ledgerStart,
    bookedDaySet(trips, { start: input.month + "-01", end: lastDayOfMonth(input.month) })
  );
  return {
    month: input.month,
    windowStart: window.start,
    windowEnd: window.end,
    today: input.today,
    utilization,
    idleDays: utilization.availableDays - booked.size - service.size,
    serviceDays: service.size,
    serviceKindDays,
    blockedKindDays,
    hasBlocksInMonth: monthSets.service.size + monthSets.blocked.size > 0,
    adrCents: adr.cents,
    adrLabel: adr.label,
    adrBookedDays: adr.bookedDays,
    adrIncomeCents: adr.incomeCents,
    days: calendarDays(input.month, {
      ledgerStart: input.ledgerStart,
      today: input.today,
      booked,
      service: new Set([...service].filter((day) => !kindSets.blocked.has(day))),
      blocked: kindSets.blocked,
      futureService: monthSets.service,
      futureBlocked: monthSets.blocked,
    }),
  };
}

/**
 * Statuses that mean a guest holds the car on a future day: Turo "Booked", the same wording some
 * platforms use ("Reserved", "Confirmed", "Upcoming"), and any counted-booked status (an in-progress
 * trip that runs past today). Cancellations never reserve a day.
 */
export function countsAsReservedStatus(status: string | null | undefined): boolean {
  const normalized = (status ?? "").trim().toLowerCase().replace(/[\s_-]+/g, " ");
  if (!normalized || normalized.includes("cancel")) return false;
  return (
    normalized === "booked" ||
    normalized === "reserved" ||
    normalized === "confirmed" ||
    normalized === "upcoming" ||
    countsAsBookedStatus(status)
  );
}

export type CarUtilizationCalendar = CarUtilizationDetail & {
  /** Nights after today in the month that an upcoming reservation holds (checkout excluded). */
  reservedDays: number;
};

/**
 * Marks the future nights of a month that an upcoming reservation covers as "reserved". Checkout
 * is excluded, matching booked nights. Only days the detail already calls "future" change;
 * utilization, idle, service and ADR figures are untouched, so reserved days are never counted
 * as booked or available.
 */
export function withReservedDays(
  detail: CarUtilizationDetail,
  trips: readonly UtilizationTrip[]
): CarUtilizationCalendar {
  const ranges = trips
    .filter((trip) => countsAsReservedStatus(trip.status))
    .map((trip) => rentalDayRange(trip.startDate, trip.endDate));
  let reservedDays = 0;
  const days = detail.days.map((day): CalendarDay => {
    if (day.state !== "future") return day;
    const n = dayNumber(day.date);
    if (!ranges.some((range) => range.first <= n && n <= range.last)) return day;
    reservedDays += 1;
    return { date: day.date, state: "reserved" };
  });
  return { ...detail, days, reservedDays };
}
