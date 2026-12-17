/**
 * Parse Turo and Wheelbase (Outdoorsy / ride.auto) host notification emails into availability events for the public
 * /fleet date filter. Pure: no I/O. The ingest route (lib/portal/fleet-availability-sync.ts) stores the result in
 * fleet_availability_bookings (migration 0039), separate from trips and money.
 *
 * Formats (read from the panamerica.cars inbox, 2026-12-16):
 *   Turo, from noreply@mail.turo.com (also "(Mike's vehicle) - " co-host copies of the same email):
 *     booked     "<Name>'s trip with your Toyota Corolla is booked!"
 *     changed    "<Name> has changed their trip with your Tesla Model 3 (<reservation id>)"
 *     cancelled  "<Name> has canceled their trip with your Kia Soul" / "Turo has canceled <Name>'s trip with your ..."
 *     body lines "Toyota Corolla 2024", "Trip start: 12/17/26 4:00 pm", "Trip end: 12/20/26 6:00 pm",
 *                "Reservation ID #<reservation id>". A changed email repeats the block with the new dates.
 *   Wheelbase, from <booking id>-...-bookings@reply.outdoorsy.co (Outdoorsy runs Wheelbase/ride.auto mail):
 *     booked     "<Name> has completed their reservation" (body: "<Name> has reserved your vehicle")
 *     request    "<Name> wants to rent 2016 Kia Rio" (a request, not a booking: ignored)
 *     body       "Your Booking: #<booking id>", "Vehicle Info 2016 Kia Rio", "Pickup at 12:00 PM on Friday, December 11,
 *                2026", "Return at 12:00 PM on Monday, December 14, 2026".
 *     No Wheelbase change or cancellation email exists in the inbox yet; they are recognised by subject/body wording
 *     ("canceled"/"cancelled", "changed"/"modified"/"updated" + reservation/booking/trip/dates) with the same body
 *     block. A cancellation with no dates or vehicle still cancels an already-stored reservation by id.
 *
 * Dates are the calendar days in the email, inclusive (a 12/17 to 12/20 trip blocks 17, 18, 19 and 20). Renter names,
 * phone numbers, prices and message text are never returned.
 *
 * Vehicle matching: the catalog in data/fleet.ts. A year + make + model (either order) must match exactly one car;
 * without a year, make + model must be unique in the catalog (so "Toyota Corolla" alone is ambiguous between 2022
 * and 2024 and is refused). Only the Panamerica cars tracked on /fleet (no partner, not hidden) produce events; a
 * partner (SafeWheels) or unknown car is ignored, never an error. Partner cars are always unavailable on /fleet when
 * a date filter is set (Chris, 2026-12-16), so they need no sync.
 */
import { fleetPageVehicles, fleetVehicles, type FleetVehicle } from "../../data/fleet";

export type AvailabilitySource = "turo" | "wheelbase";
export type AvailabilityStatus = "booked" | "cancelled";

export type RawAvailabilityEmail = {
  messageId: string;
  receivedAt: string;
  from: string;
  subject: string;
  body: string;
};

export type AvailabilityEvent = {
  source: AvailabilitySource;
  externalId: string;
  status: AvailabilityStatus;
  /** null only for a cancellation whose vehicle could not be read (it can still cancel a stored row by id). */
  fleetSlug: string | null;
  startDate: string | null;
  endDate: string | null;
  messageId: string;
  receivedAt: string;
};

export type IgnoreReason =
  | "unknown_sender"
  | "not_a_booking_change"
  | "untracked_vehicle"
  | "unmatched_vehicle"
  | "ambiguous_vehicle"
  | "missing_reservation_id"
  | "missing_dates"
  | "invalid_message";

export type ParseResult =
  | { kind: "event"; event: AvailabilityEvent }
  | { kind: "ignored"; reason: IgnoreReason; source?: AvailabilitySource };

/** The Panamerica cars the date filter tracks: on /fleet and not a partner car. */
export function trackedAvailabilitySlugs(vehicles: readonly FleetVehicle[] = fleetVehicles): string[] {
  return fleetPageVehicles(vehicles)
    .filter((v) => !v.partner)
    .map((v) => v.slug);
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

function pad(n: number): string {
  return n < 10 ? "0" + n : String(n);
}

function validDate(y: number, m: number, d: number): string | null {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  if (y < 2020 || y > 2100) return null;
  return y + "-" + pad(m) + "-" + pad(d);
}

/** "12/17/26" or "12/17/2026" -> "2026-12-17". */
export function parseSlashDate(value: string): string | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(value.trim());
  if (!m) return null;
  const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  return validDate(year, Number(m[1]), Number(m[2]));
}

/** "December 11, 2026" / "Dec 11, 2026" (weekday optional) -> "2026-12-11". */
export function parseLongDate(value: string): string | null {
  const m = /(?:[A-Za-z]+,\s*)?([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/.exec(value.trim());
  if (!m) return null;
  const month = MONTHS[m[1].toLowerCase().slice(0, m[1].toLowerCase() === "sept" ? 4 : 3)];
  if (!month) return null;
  return validDate(Number(m[3]), month, Number(m[2]));
}

/** Collapse whitespace (plain text, stripped HTML and tabs all read the same). */
export function normalizeText(value: string): string {
  return value
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&").replace(/\s+/g, "\\s+");
}

export type VehicleMatch =
  | { kind: "tracked"; slug: string }
  | { kind: "untracked"; slug: string }
  | { kind: "unmatched" }
  | { kind: "ambiguous" };

/**
 * Find the one catalog car named in the text. Year + make + model in either order first; otherwise make + model
 * only when unique in the whole catalog. More than one distinct car named, or a year-less name shared by two cars,
 * is ambiguous.
 */
export function matchFleetVehicle(
  text: string,
  options: { vehicles?: readonly FleetVehicle[]; tracked?: readonly string[] } = {},
): VehicleMatch {
  const vehicles = options.vehicles ?? fleetVehicles;
  const tracked = new Set(options.tracked ?? trackedAvailabilitySlugs(vehicles));
  const t = normalizeText(text);
  const withYear = new Set<string>();
  for (const v of vehicles) {
    const mm = escapeRegex(v.make) + "\\s+" + escapeRegex(v.model);
    const re = new RegExp("(?:\\b" + v.year + "\\s+" + mm + "\\b|\\b" + mm + "\\s+" + v.year + "\\b)", "i");
    if (re.test(t)) withYear.add(v.slug);
  }
  let slug: string | null = null;
  if (withYear.size > 1) return { kind: "ambiguous" };
  if (withYear.size === 1) {
    slug = [...withYear][0];
  } else {
    const named = new Set<string>();
    const models = new Map<string, string[]>();
    for (const v of vehicles) {
      const key = (v.make + " " + v.model).toLowerCase();
      models.set(key, [...(models.get(key) ?? []), v.slug]);
    }
    for (const [key, slugs] of models) {
      if (new RegExp("\\b" + escapeRegex(key) + "\\b", "i").test(t)) {
        if (slugs.length > 1) return { kind: "ambiguous" };
        named.add(slugs[0]);
      }
    }
    if (named.size > 1) return { kind: "ambiguous" };
    if (named.size === 0) return { kind: "unmatched" };
    slug = [...named][0];
  }
  return tracked.has(slug) ? { kind: "tracked", slug } : { kind: "untracked", slug };
}

export function emailSource(from: string): AvailabilitySource | null {
  const f = from.toLowerCase();
  const domain = /@([a-z0-9.-]+)>?\s*$/.exec(f.trim())?.[1] ?? "";
  if (domain === "turo.com" || domain.endsWith(".turo.com")) return "turo";
  if (
    domain === "outdoorsy.co" ||
    domain.endsWith(".outdoorsy.co") ||
    domain === "wheelbasepro.com" ||
    domain.endsWith(".wheelbasepro.com") ||
    domain === "ride.auto" ||
    domain.endsWith(".ride.auto")
  )
    return "wheelbase";
  return null;
}

type Kind = "booked" | "changed" | "cancelled" | null;

function turoKind(subject: string, body: string): Kind {
  const s = subject.toLowerCase();
  if (/\bcancel(?:l)?ed\b/.test(s)) return "cancelled";
  if (/\b(?:changed|modified|updated|extended)\b/.test(s) && /\btrip\b/.test(s)) return "changed";
  if (/\bis booked\b|\bnew booking\b|\bbooked!/.test(s)) return "booked";
  if (/\btrip is booked\b/i.test(body) && !/\brequest/i.test(s)) return "booked";
  return null;
}

function wheelbaseKind(subject: string, body: string): Kind {
  const s = subject.toLowerCase();
  const b = body.toLowerCase();
  if (/\bcancel(?:l)?ed\b|\bcancellation\b/.test(s)) return "cancelled";
  if (/\bwants to rent\b|\breservation request\b|\bdocuments signed\b|\binsurance\b|\bpayment\b|\bmessage\b/.test(s))
    return null;
  if (/\b(?:changed|modified|updated)\b/.test(s) && /\b(?:reservation|booking|trip|dates?)\b/.test(s)) return "changed";
  if (/\bcompleted their reservation\b|\bbooking (?:is )?confirmed\b|\breservation (?:is )?confirmed\b/.test(s))
    return "booked";
  if (/\bhas reserved your vehicle\b/.test(b)) return "booked";
  return null;
}

function turoReservationId(subject: string, body: string): string | null {
  return (
    /Reservation ID\s*#?\s*(\d{5,12})\b/i.exec(body)?.[1] ??
    /turo\.com\/(?:[a-z]{2}\/[a-z]{2}\/)?reservation\/(\d{5,12})\b/i.exec(body)?.[1] ??
    /\((\d{6,12})\)\s*$/.exec(subject.trim())?.[1] ??
    null
  );
}

function wheelbaseReservationId(from: string, body: string): string | null {
  return (
    /Your Booking:?\s*#\s*(\d{5,12})\b/i.exec(body)?.[1] ??
    /Reservation\s*#\s*(\d{5,12})\b/i.exec(body)?.[1] ??
    /(?:^|[<\s"])(\d{5,12})-[a-z0-9]+-bookings@reply\.outdoorsy\.co/i.exec(from)?.[1] ??
    null
  );
}

function turoDates(body: string): { start: string | null; end: string | null } {
  const start = /Trip start:?\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i.exec(body)?.[1];
  const end = /Trip end:?\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i.exec(body)?.[1];
  return { start: start ? parseSlashDate(start) : null, end: end ? parseSlashDate(end) : null };
}

const LONG_DATE = "((?:[A-Za-z]+,\\s*)?[A-Za-z]{3,9}\\.?\\s+\\d{1,2},?\\s+\\d{4})";

function wheelbaseDates(body: string): { start: string | null; end: string | null } {
  const start = new RegExp("Pick-?up(?: at [^.]{0,20}?)? on\\s+" + LONG_DATE, "i").exec(body)?.[1];
  const end = new RegExp("(?:Return|Drop-?off)(?: at [^.]{0,20}?)? on\\s+" + LONG_DATE, "i").exec(body)?.[1];
  return { start: start ? parseLongDate(start) : null, end: end ? parseLongDate(end) : null };
}

/** The part of a body that names the booked car (Turo: the block after the headline; Wheelbase: Vehicle Info). */
function vehicleText(source: AvailabilitySource, body: string): string {
  if (source === "wheelbase") {
    const m = /Vehicle Info\s+(.{0,80}?)(?:\s+(?:Car|Van|SUV|Truck|RV)\b|\s+Total\b|$)/i.exec(body);
    if (m) return m[1];
    return body;
  }
  // Turo: "Toyota Corolla 2024 booked by ..." / "requested by ..." block; else the whole body.
  const m = /([A-Za-z][A-Za-z0-9 -]{2,60}?\s+\d{4})\s+(?:booked|requested) by\b/i.exec(body);
  return m ? m[1] : body;
}

/** Parse one email. Never throws. */
export function parseAvailabilityEmail(email: RawAvailabilityEmail): ParseResult {
  if (
    !email ||
    typeof email.messageId !== "string" ||
    typeof email.receivedAt !== "string" ||
    typeof email.from !== "string" ||
    typeof email.subject !== "string" ||
    typeof email.body !== "string"
  ) {
    return { kind: "ignored", reason: "invalid_message" };
  }
  const source = emailSource(email.from);
  if (!source) return { kind: "ignored", reason: "unknown_sender" };
  const subject = normalizeText(email.subject);
  const body = normalizeText(email.body);
  const kind = source === "turo" ? turoKind(subject, body) : wheelbaseKind(subject, body);
  if (!kind) return { kind: "ignored", reason: "not_a_booking_change", source };

  const externalId =
    source === "turo" ? turoReservationId(subject, body) : wheelbaseReservationId(email.from, body);
  if (!externalId) return { kind: "ignored", reason: "missing_reservation_id", source };

  const vehicle = matchFleetVehicle(vehicleText(source, body));
  if (vehicle.kind === "untracked") return { kind: "ignored", reason: "untracked_vehicle", source };
  const dates = source === "turo" ? turoDates(body) : wheelbaseDates(body);
  const datesOk = !!dates.start && !!dates.end && dates.end >= dates.start;
  const base = { source, externalId, messageId: email.messageId, receivedAt: email.receivedAt };

  if (kind === "cancelled") {
    // A cancellation of a car we can't name still cancels a stored row by id; it never creates one for a partner car.
    if (vehicle.kind === "ambiguous") {
      return { kind: "event", event: { ...base, status: "cancelled", fleetSlug: null, startDate: null, endDate: null } };
    }
    return {
      kind: "event",
      event: {
        ...base,
        status: "cancelled",
        fleetSlug: vehicle.kind === "tracked" ? vehicle.slug : null,
        startDate: datesOk ? dates.start : null,
        endDate: datesOk ? dates.end : null,
      },
    };
  }
  if (vehicle.kind === "ambiguous") return { kind: "ignored", reason: "ambiguous_vehicle", source };
  if (vehicle.kind === "unmatched") return { kind: "ignored", reason: "unmatched_vehicle", source };
  if (!datesOk) return { kind: "ignored", reason: "missing_dates", source };
  return {
    kind: "event",
    event: { ...base, status: "booked", fleetSlug: vehicle.slug, startDate: dates.start, endDate: dates.end },
  };
}
