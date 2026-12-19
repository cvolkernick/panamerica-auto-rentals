import { normalizePlateKey } from "../car-path";
import { missingHeaders, parseCsv, rowRecord } from "./csv";
import { parseTuroStamp } from "./dates";
import { parseMoneyToCents } from "./money";
import { TURO_EXTRAS_HEADER, TURO_REIMBURSEMENT_HEADERS } from "../reimbursements";
import type { MappedTrip, MapperInput, PlatformMapper, ReviewItem } from "./types";

/** Confirmed 47-column Turo trip earnings export, in file order. */
export const TURO_HEADERS = [
  "Reservation ID",
  "Guest",
  "Vehicle",
  "Vehicle name",
  "Vehicle id",
  "VIN",
  "Trip start",
  "Trip end",
  "Pickup location",
  "Return location",
  "Trip status",
  "Check-in odometer",
  "Check-out odometer",
  "Distance traveled",
  "Trip days",
  "Trip price",
  "Boost price",
  "3-day discount",
  "1-week discount",
  "2-week discount",
  "3-week discount",
  "1-month discount",
  "2-month discount",
  "3-month discount",
  "Non-refundable discount",
  "Early bird discount",
  "Host promotional credit",
  "Delivery",
  "Excess distance",
  "Extras",
  "Cancellation fee",
  "Additional usage",
  "Late fee",
  "Improper return fee",
  "Airport operations fee",
  "Airport parking credit",
  "Tolls & tickets",
  "On-trip EV charging",
  "Post-trip EV charging",
  "Smoking",
  "Cleaning",
  "Fines (paid to host)",
  "Gas reimbursement",
  "Gas fee",
  "Other fees",
  "Sales tax",
  "Total earnings",
] as const;

export const TURO_REQUIRED_HEADERS = [
  "Reservation ID",
  "VIN",
  "Vehicle",
  "Vehicle id",
  "Trip start",
  "Trip end",
  "Trip status",
  "Trip price",
  "Total earnings",
] as const;

/**
 * Headers of Turo's 8-column earnings activity export (`earnings_export_*.csv`).
 * It lists payouts and per-trip earning lines, but has no VIN, trip dates,
 * trip status or trip price, so it cannot be the trip import. See spec §2.2.
 */
export const TURO_ACTIVITY_HEADERS = [
  "Type",
  "Reservation URL",
  "Vehicle",
  "Vehicle ID",
  "Date",
  "Earnings",
  "Payment",
  "Failed payment",
] as const;

export const TURO_ACTIVITY_REPORT_ERROR =
  "This is Turo's earnings activity export (earnings_export_….csv). It lists payouts, not trips, " +
  "and has no VIN, trip dates, trip status or trip price, so nothing was imported. " +
  "In Turo on the web, open Business › Earnings, choose the Trip earnings view, set the date range " +
  "(all time for the first import) and export that CSV instead. It is usually named trip_earnings_export_….csv.";

/** A trip-earnings-shaped file that still lacks the Delivery column. */
export const TURO_MISSING_DELIVERY_ERROR =
  "This Turo file is missing the Delivery column, so nothing was imported. " +
  "Use Turo's trip earnings export (usually trip_earnings_export_….csv), " +
  "not the 8-column earnings activity export.";

/**
 * True when the headers already match a Turo trip file (the columns used for
 * auto-detect) but Delivery is absent. Delivery is required to import, and is
 * checked separately so a file missing only that column gets this specific
 * error instead of "These headers do not match Turo or Wheelbase."
 */
export function isTuroTripFileMissingDelivery(headers: readonly string[]): boolean {
  return missingHeaders(headers, TURO_REQUIRED_HEADERS).length === 0
    && missingHeaders(headers, ["Delivery"]).length > 0;
}

/** True when the headers look like the earnings activity export rather than the trip earnings export. */
export function isTuroActivityExport(headers: readonly string[]): boolean {
  const present = new Set(headers.map((header) => header.trim().toLowerCase()));
  if (present.has("reservation id") || present.has("trip start")) return false;
  return ["type", "reservation url", "earnings", "payment"].every((name) => present.has(name));
}

export function normalizeVin(value: string | null | undefined): string | null {
  if (!value) return null;
  const vin = value.toUpperCase().replace(/[\s-]/g, "");
  return vin.length > 0 ? vin : null;
}

/** Last parenthetical group on the Vehicle listing, normalized like a plate key. */
export function plateFromVehicle(vehicle: string): string | null {
  const matches = vehicle.match(/\(([^)]*)\)/g);
  if (!matches || matches.length === 0) return null;
  const last = matches[matches.length - 1];
  const inner = last.slice(1, -1).trim();
  const plate = normalizePlateKey(inner);
  return plate || null;
}

export function turoCountsAsIncome(status: string, payoutCents: number): boolean {
  if (status === "Completed") return true;
  // A cancelled trip is income only when it kept money (a positive payout). Zero or negative is not.
  if (status === "Guest cancellation" || status === "Host cancellation") return payoutCents > 0;
  return false;
}

function clip(value: string, max: number): string {
  const text = value.trim().replace(/\s+/g, " ");
  return text.length <= max ? text : text.slice(0, max);
}

/** Remove guest and location cells before any other field is read. */
export function dropGuestFields(record: Record<string, string>): void {
  delete record.Guest;
  delete record["Pickup location"];
  delete record["Return location"];
}

/**
 * Tolls & tickets + Gas reimbursement + Gas fee + On-trip EV charging + Post-trip EV charging, in cents (Chris,
 * 2026-12-12). Like Delivery they are already inside Total earnings. A blank or missing cell is 0; a negative
 * cell (a Turo correction) nets against the others and the total never goes below 0. Any unreadable cell makes
 * the total null (unknown), so a re-import keeps the stored value instead of guessing.
 */
export function turoReimbursementCents(record: Record<string, string>): number | null {
  let total = 0;
  for (const header of TURO_REIMBURSEMENT_HEADERS) {
    const text = (record[header] ?? "").trim();
    if (text === "") continue;
    const value = parseMoneyToCents(text);
    if (value === null) return null;
    total += value;
  }
  return Math.max(0, total);
}

/**
 * Turo "Extras" in cents (0035): kept 100% by Panamerica, not owner income. Blank or missing = 0; negative = 0;
 * unreadable = null so a re-import keeps the stored value.
 */
export function turoExtrasCents(record: Record<string, string>): number | null {
  const text = (record[TURO_EXTRAS_HEADER] ?? "").trim();
  if (text === "") return 0;
  const value = parseMoneyToCents(text);
  return value === null ? null : Math.max(0, value);
}

/** Turo trip earnings column for extra mileage, already inside Total earnings (0041). */
export const TURO_EXTRA_MILEAGE_HEADER = "Excess distance";

/**
 * Turo "Excess distance" in cents (0041): 100% owner income from 2027-01-01, excluded only from the
 * management-fee base. Blank or missing = 0; negative = 0; unreadable = null so a re-import keeps the stored value.
 */
export function turoExtraMileageCents(record: Record<string, string>): number | null {
  const text = (record[TURO_EXTRA_MILEAGE_HEADER] ?? "").trim();
  if (text === "") return 0;
  const value = parseMoneyToCents(text);
  return value === null ? null : Math.max(0, value);
}

function mapRow(record: Record<string, string>, rowNumber: number): MappedTrip {
  dropGuestFields(record);

  const externalTripId = clip(record["Reservation ID"] ?? "", 64);
  const vehicleId = clip(record["Vehicle id"] ?? "", 64);
  const vin = normalizeVin(record.VIN);
  const plate = plateFromVehicle(record.Vehicle ?? "");
  const status = clip(record["Trip status"] ?? "", 80);
  const start = parseTuroStamp(record["Trip start"] ?? "");
  const end = parseTuroStamp(record["Trip end"] ?? "");
  const gross = parseMoneyToCents(record["Trip price"] ?? "");
  const payout = parseMoneyToCents(record["Total earnings"] ?? "");
  // Delivery is already inside Total earnings. A blank cell means no delivery, stored as 0;
  // an unreadable value is stored as null (unknown) rather than guessed.
  const deliveryText = (record.Delivery ?? "").trim();
  const delivery = deliveryText === "" ? 0 : parseMoneyToCents(deliveryText);
  const reimbursement = turoReimbursementCents(record);

  let error: string | null = null;
  if (!externalTripId) error = "missing_trip_id";
  else if (!status) error = "missing_status";
  else if (!start || !end) error = "bad_date";
  else if (gross === null || payout === null) error = "bad_money";

  return {
    rowNumber,
    externalTripId: externalTripId || null,
    externalVehicleId: vehicleId || null,
    vin,
    plate,
    plateCandidates: plate ? [plate] : [],
    startAt: start?.text ?? null,
    endAt: end?.text ?? null,
    startDate: start?.date ?? null,
    endDate: end?.date ?? null,
    status: status || null,
    grossCents: gross,
    platformFeesCents: null,
    payoutCents: payout,
    taxCents: null,
    deliveryCents: delivery,
    reimbursementCents: reimbursement,
    extrasCents: turoExtrasCents(record),
    extraMileageCents: turoExtraMileageCents(record),
    pendingPayoutCents: 0,
    hasPending: false,
    countsAsIncome: error === null && payout !== null && status ? turoCountsAsIncome(status, payout) : false,
    error,
  };
}

function parseTuro(input: MapperInput): { ok: true; value: { trips: MappedTrip[]; reviewItems: ReviewItem[] } } | { ok: false; error: string } {
  if (!input.file) return { ok: false, error: "Turo needs the trip earnings CSV." };
  if (input.reservations || input.transactions) {
    return { ok: false, error: "Turo takes one trip earnings file." };
  }
  const parsed = parseCsv(input.file.text);
  if (!parsed.ok) return parsed;
  const missing = missingHeaders(parsed.table.headers, TURO_REQUIRED_HEADERS);
  if (missing.length > 0) {
    if (isTuroActivityExport(parsed.table.headers)) return { ok: false, error: TURO_ACTIVITY_REPORT_ERROR };
    return {
      ok: false,
      error: `This Turo file is missing required columns: ${missing.join(", ")}.`,
    };
  }
  if (isTuroTripFileMissingDelivery(parsed.table.headers)) {
    return { ok: false, error: TURO_MISSING_DELIVERY_ERROR };
  }
  const seen = new Set<string>();
  const trips = parsed.table.rows.map((cells, index) => {
    const trip = mapRow(rowRecord(parsed.table.headers, cells), index + 2);
    if (trip.externalTripId) {
      const key = trip.externalTripId.toLowerCase();
      if (seen.has(key)) trip.error = "duplicate_trip_id";
      else seen.add(key);
    }
    if (trip.error) trip.countsAsIncome = false;
    return trip;
  });
  return { ok: true, value: { trips, reviewItems: [] } };
}

export const turoMapper: PlatformMapper = {
  platform: "turo",
  label: "Turo",
  canParse(kind, headers) {
    return kind === "single" && missingHeaders(headers, TURO_REQUIRED_HEADERS).length === 0;
  },
  parse: parseTuro,
};
