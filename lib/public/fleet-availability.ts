/**
 * Public fleet availability (Grok decision, 2026-12-16: option 1). Pure date logic plus the two read-only queries
 * behind GET /api/public/fleet-availability.
 *
 * For each public fleet car, the endpoint returns only merged unavailable date ranges (YYYY-MM-DD, inclusive, no
 * times) inside a 90-day window that starts today (America/New_York). Unavailable days come from:
 *   - trips that are not cancelled and touch the window (a trip covers start_date through end_date, inclusive; no end
 *     date means the start day only, the same rule lib/portal/utilization.ts uses);
 *   - open maintenance items with rental impact do_not_rent (not completed, not canceled). Such an item has no end
 *     date, so the car is unavailable for the whole window.
 *   - car_blocks rows (migration 0044): inclusive start_date..end_date downtime. Before 0044 the table is skipped.
 *
 *   - platform booking emails (Turo, Wheelbase) synced into fleet_availability_bookings (migration 0039, see
 *     lib/portal/fleet-availability-sync.ts): rows with status booked, inclusive start_date..end_date. When an email
 *     row and a trip share a platform reservation id, the email row wins (it is newer than the CSV import, so a
 *     cancellation or date change in email overrides a stale trip). Before 0039 is applied the table is skipped.
 *
 * Only the Panamerica cars tracked on /fleet are listed (trackedAvailabilitySlugs(): on /fleet, no partner). Partner
 * (SafeWheels) cars are never listed: the page treats them as unavailable whenever a date filter is set (Chris,
 * 2026-12-16, permanent rule), so they need no availability data.
 *
 * Nothing else leaves: no trip ids, renter data, prices, platform, status or counts. The response is rebuilt field by
 * field from validated values, so a stray column can never pass through.
 */
import type { PortalD1 } from "../portal/d1";
import { tripStatusClass } from "../portal/owner-analytics";
import { PORTAL_CAR_FLEET_SLUGS } from "../portal/portal-fleet-slugs";
import { trackedAvailabilitySlugs } from "./availability-email";

export const AVAILABILITY_WINDOW_DAYS = 90;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

export type DateRange = { start: string; end: string };
export type CarAvailability = { slug: string; unavailable: DateRange[] };
export type FleetAvailabilityResponse = { cars: CarAvailability[] };

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_DATE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function dayNumber(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / DAY_MS);
}

function fromDayNumber(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  return fromDayNumber(dayNumber(date) + days);
}

/** The 90-day window: today through today + 89, inclusive. */
export function availabilityWindow(today: string): DateRange {
  return { start: today, end: addDays(today, AVAILABILITY_WINDOW_DAYS - 1) };
}

/** Clip a range to the window; null when it falls entirely outside or is malformed. */
export function clampRange(range: DateRange, window: DateRange): DateRange | null {
  if (!isIsoDate(range.start) || !isIsoDate(range.end)) return null;
  if (range.end < range.start) return null;
  const start = range.start < window.start ? window.start : range.start;
  const end = range.end > window.end ? window.end : range.end;
  return start <= end ? { start, end } : null;
}

/** Sort, then merge overlapping and adjacent (next starts the day after previous ends) ranges. */
export function mergeRanges(ranges: readonly DateRange[]): DateRange[] {
  const sorted = ranges
    .filter((r) => isIsoDate(r.start) && isIsoDate(r.end) && r.start <= r.end)
    .map((r) => ({ start: r.start, end: r.end }))
    .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : 1));
  const merged: DateRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.start <= addDays(last.end, 1)) {
      if (range.end > last.end) last.end = range.end;
    } else {
      merged.push(range);
    }
  }
  return merged;
}

/** Inclusive overlap of two ranges. */
export function rangesOverlap(a: DateRange, b: DateRange): boolean {
  return a.start <= b.end && b.start <= a.end;
}

/** True when any unavailable range overlaps the selected [start, end] (inclusive). No data = available. */
export function isUnavailableFor(
  unavailable: readonly DateRange[] | undefined,
  selected: DateRange,
): boolean {
  if (!unavailable || unavailable.length === 0) return false;
  return unavailable.some((range) => rangesOverlap(range, selected));
}

export type TripRow = {
  car_id: number;
  start_date: string | null;
  end_date: string | null;
  status: string | null;
  /** Optional: lets an email-synced booking with the same reservation id replace this trip. */
  platform?: string | null;
  external_trip_id?: string | null;
};

/** A fleet_availability_bookings row (only the columns the public build needs). */
export type AvailabilityBookingRow = {
  fleet_slug: string;
  source: string;
  external_id: string;
  start_date: string | null;
  end_date: string | null;
  status: string;
};

/** "turo" | "wheelbase" | null for a trips.platform value. */
export function platformSource(platform: string | null | undefined): "turo" | "wheelbase" | null {
  const p = (platform ?? "").toLowerCase();
  if (p.includes("turo")) return "turo";
  if (p.includes("wheelbase") || p.includes("outdoorsy") || p.includes("ride")) return "wheelbase";
  return null;
}

function bookingKey(source: string, externalId: string): string {
  return source + ":" + externalId.trim();
}

/** Unavailable range for one trip inside the window, or null (cancelled, outside, malformed). */
export function tripUnavailableRange(trip: TripRow, window: DateRange): DateRange | null {
  if (tripStatusClass(trip.status) === "cancelled") return null;
  if (!isIsoDate(trip.start_date)) return null;
  const end =
    trip.end_date && isIsoDate(trip.end_date) && trip.end_date >= trip.start_date
      ? trip.end_date
      : trip.start_date;
  return clampRange({ start: trip.start_date, end }, window);
}

/**
 * Build the public body. Every tracked slug is listed (empty unavailable when nothing blocks it). Partner and hidden
 * cars are never listed.
 */
export function buildFleetAvailability(input: {
  today: string;
  trips: readonly TripRow[];
  doNotRentCarIds: readonly number[];
  bookings?: readonly AvailabilityBookingRow[];
  blocks?: readonly { car_id: number; start_date: string; end_date: string }[];
  slugByCarId?: Readonly<Record<number, string>>;
  publicSlugs?: readonly string[];
}): FleetAvailabilityResponse {
  const window = availabilityWindow(input.today);
  const slugByCarId = input.slugByCarId ?? PORTAL_CAR_FLEET_SLUGS;
  const publicSlugs = input.publicSlugs ?? trackedAvailabilitySlugs();
  const allowed = new Set(publicSlugs);
  const bySlug = new Map<string, DateRange[]>();
  for (const slug of publicSlugs) bySlug.set(slug, []);

  const bookings = input.bookings ?? [];
  const emailKeys = new Set(bookings.map((b) => bookingKey(b.source, b.external_id)));
  for (const booking of bookings) {
    if (booking.status !== "booked" || !allowed.has(booking.fleet_slug)) continue;
    if (!isIsoDate(booking.start_date) || !isIsoDate(booking.end_date)) continue;
    const range = clampRange({ start: booking.start_date, end: booking.end_date }, window);
    if (range) bySlug.get(booking.fleet_slug)!.push(range);
  }

  for (const trip of input.trips) {
    const source = platformSource(trip.platform);
    if (source && trip.external_trip_id && emailKeys.has(bookingKey(source, trip.external_trip_id))) continue;
    const slug = slugByCarId[Number(trip.car_id)];
    if (!slug || !allowed.has(slug)) continue;
    const range = tripUnavailableRange(trip, window);
    if (range) bySlug.get(slug)!.push(range);
  }
  for (const carId of input.doNotRentCarIds) {
    const slug = slugByCarId[Number(carId)];
    if (!slug || !allowed.has(slug)) continue;
    bySlug.get(slug)!.push({ start: window.start, end: window.end });
  }
  for (const block of input.blocks ?? []) {
    const slug = slugByCarId[Number(block.car_id)];
    if (!slug || !allowed.has(slug)) continue;
    const range = clampRange({ start: block.start_date, end: block.end_date }, window);
    if (range) bySlug.get(slug)!.push(range);
  }

  return {
    cars: publicSlugs.map((slug) => ({
      slug,
      unavailable: mergeRanges(bySlug.get(slug) ?? []).map((r) => ({ start: r.start, end: r.end })),
    })),
  };
}

async function tableExists(db: PortalD1, name: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?")
    .bind(name)
    .first<{ n: number }>();
  return Number(row?.n ?? 0) > 0;
}

/** Read-only load. Selects only car id, dates, status and reservation key; cancelled trips are dropped in code. */
export async function loadFleetAvailability(
  db: PortalD1,
  today: string,
): Promise<FleetAvailabilityResponse> {
  const window = availabilityWindow(today);
  const tripRows = await db
    .prepare(
      `SELECT car_id, start_date, end_date, status, platform, external_trip_id FROM trips
       WHERE start_date <= ? AND COALESCE(end_date, start_date) >= ?`,
    )
    .bind(window.end, window.start)
    .all<TripRow>();

  let doNotRentCarIds: number[] = [];
  if (await tableExists(db, "maintenance_items")) {
    const rows = await db
      .prepare(
        `SELECT DISTINCT car_id FROM maintenance_items
         WHERE rental_impact = 'do_not_rent' AND status NOT IN ('completed', 'canceled')`,
      )
      .all<{ car_id: number }>();
    doNotRentCarIds = rows.results.map((r) => Number(r.car_id));
  }

  // Email-synced bookings (migration 0039), all rows: a cancelled or moved booking overrides a stale trip with the same
  // reservation id even when its own dates are outside the window. The table holds one small row per reservation.
  let bookings: AvailabilityBookingRow[] = [];
  if (await tableExists(db, "fleet_availability_bookings")) {
    const rows = await db
      .prepare(
        `SELECT fleet_slug, source, external_id, start_date, end_date, status FROM fleet_availability_bookings`,
      )
      .all<AvailabilityBookingRow>();
    bookings = rows.results;
  }

  let blocks: { car_id: number; start_date: string; end_date: string }[] = [];
  if (await tableExists(db, "car_blocks")) {
    const rows = await db
      .prepare(
        `SELECT car_id, start_date, end_date FROM car_blocks
         WHERE start_date <= ? AND end_date >= ?`,
      )
      .bind(window.end, window.start)
      .all<{ car_id: number; start_date: string; end_date: string }>();
    blocks = rows.results;
  }

  return buildFleetAvailability({ today, trips: tripRows.results, doNotRentCarIds, bookings, blocks });
}

/** Strict client-side parse: returns null unless the body is exactly { cars: [{ slug, unavailable: [{start,end}] }] }. */
export function parseFleetAvailability(body: unknown): CarAvailability[] | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const keys = Object.keys(body as object);
  if (keys.length !== 1 || keys[0] !== "cars") return null;
  const cars = (body as { cars: unknown }).cars;
  if (!Array.isArray(cars)) return null;
  const out: CarAvailability[] = [];
  for (const car of cars) {
    if (!car || typeof car !== "object") return null;
    const c = car as Record<string, unknown>;
    const ck = Object.keys(c).sort();
    if (ck.length !== 2 || ck[0] !== "slug" || ck[1] !== "unavailable") return null;
    if (typeof c.slug !== "string" || !Array.isArray(c.unavailable)) return null;
    const ranges: DateRange[] = [];
    for (const r of c.unavailable) {
      if (!r || typeof r !== "object") return null;
      const rr = r as Record<string, unknown>;
      const rk = Object.keys(rr).sort();
      if (rk.length !== 2 || rk[0] !== "end" || rk[1] !== "start") return null;
      if (!isIsoDate(rr.start) || !isIsoDate(rr.end) || rr.end < rr.start) return null;
      ranges.push({ start: rr.start, end: rr.end });
    }
    out.push({ slug: c.slug, unavailable: ranges });
  }
  return out;
}

/**
 * Permanent /fleet date-filter rule (Chris, 2026-12-16 11:22 PM ET): whenever a date filter is set, a fleet car whose
 * availability is not tracked is always unavailable (hidden, like a booked car). No label is shown for it.
 * A car is tracked when it is linked to a portal car (PORTAL_CAR_FLEET_SLUGS) AND listed in the availability response,
 * so this also holds if the endpoint later lists only the tracked cars. With no date filter, every car shows.
 */
export const TRACKED_FLEET_SLUGS: ReadonlySet<string> = new Set(Object.values(PORTAL_CAR_FLEET_SLUGS));

export function isTrackedForFilter(slug: string, returnedSlugs: ReadonlySet<string>): boolean {
  return TRACKED_FLEET_SLUGS.has(slug) && returnedSlugs.has(slug);
}

/**
 * Slugs to show while a valid date filter is active and availability loaded. Tracked cars are hidden only when one of
 * their unavailable ranges overlaps the selected dates; untracked (partner) cars are always hidden.
 */
export function visibleSlugsForFilter(
  pageSlugs: readonly string[],
  availability: readonly CarAvailability[],
  selected: DateRange,
): string[] {
  const returned = new Set(availability.map((c) => c.slug));
  const unavailableBySlug = new Map(availability.map((c) => [c.slug, c.unavailable] as const));
  return pageSlugs.filter(
    (slug) => isTrackedForFilter(slug, returned) && !isUnavailableFor(unavailableBySlug.get(slug), selected),
  );
}

export type RangeCheck =
  | { kind: "none" }
  | { kind: "partial" }
  | { kind: "invalid"; message: string }
  | { kind: "ok"; range: DateRange };

/** Validate the picker's two inputs against today (YYYY-MM-DD, Eastern). */
export function checkSelectedRange(start: string, end: string, today: string): RangeCheck {
  if (!start && !end) return { kind: "none" };
  if (!start || !end) return { kind: "partial" };
  if (!isIsoDate(start) || !isIsoDate(end)) return { kind: "invalid", message: "Enter valid dates." };
  if (start < today) return { kind: "invalid", message: "Pick-up can't be in the past." };
  if (end < start) return { kind: "invalid", message: "Drop-off must be on or after pick-up." };
  if (start > addDays(today, AVAILABILITY_WINDOW_DAYS - 1))
    return {
      kind: "invalid",
      message: "Availability is only shown for the next 90 days. Showing all cars.",
    };
  return { kind: "ok", range: { start, end: end > availabilityWindow(today).end ? availabilityWindow(today).end : end } };
}
