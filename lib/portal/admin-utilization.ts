/**
 * Admin car detail: utilization tiles and month calendar (admin slice B).
 *
 *   GET /api/portal/admin/cars/:id/utilization?month=YYYY-MM
 *
 * The response is built field by field from the helper's result (an allowlist, never a spread of
 * the helper object or a database row), so a new column or helper field cannot reach the page
 * by accident. It carries no guest names, trip ids, reservation codes, dates of individual trips,
 * money other than the ADR the tile shows, or owner data. The route runs behind the admin gate in
 * routeAdmin, so the caller is already a signed-in admin.
 */
import type { PortalD1 } from "./d1";
import { getCarById } from "./db";
import { json, validationError } from "./http";
import { currentMonthEastern, todayEastern } from "./ledger";
import { carUtilizationCalendarFor } from "./statement-store";
import { calendarLeadingPad, type CalendarDayState, type CarUtilizationCalendar } from "./utilization";
import { parseLedgerMonth } from "./validate";

export type AdminUtilizationJson = {
  carId: number;
  month: string;
  today: string;
  windowStart: string;
  windowEnd: string;
  utilization: {
    bookedDays: number;
    availableDays: number;
    ratio: number | null;
    label: string;
  };
  idleDays: number;
  serviceDays: number;
  /** FE-156: counted block days split by kind (serviceKindDays + blockedKindDays = serviceDays). */
  serviceKindDays: number;
  blockedKindDays: number;
  /** FE-156: any block touches the displayed month, days after today included. */
  hasBlocksInMonth: boolean;
  reservedDays: number;
  adr: { cents: number | null; label: string; bookedDays: number };
  calendar: {
    weekStart: 0;
    leadingPad: number;
    days: { date: string; state: CalendarDayState }[];
  };
};

/** The explicit allowlist. Add a field here on purpose or it does not ship. */
export function adminUtilizationJson(carId: number, detail: CarUtilizationCalendar): AdminUtilizationJson {
  return {
    carId,
    month: detail.month,
    today: detail.today,
    windowStart: detail.windowStart,
    windowEnd: detail.windowEnd,
    utilization: {
      bookedDays: detail.utilization.bookedDays,
      availableDays: detail.utilization.availableDays,
      ratio: detail.utilization.ratio,
      label: detail.utilization.percentLabel,
    },
    idleDays: detail.idleDays,
    serviceDays: detail.serviceDays,
    serviceKindDays: detail.serviceKindDays,
    blockedKindDays: detail.blockedKindDays,
    hasBlocksInMonth: detail.hasBlocksInMonth,
    reservedDays: detail.reservedDays,
    adr: { cents: detail.adrCents, label: detail.adrLabel, bookedDays: detail.adrBookedDays },
    calendar: {
      weekStart: 0,
      leadingPad: calendarLeadingPad(detail.month, 0),
      days: detail.days.map((day) => ({ date: day.date, state: day.state })),
    },
  };
}

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

function notFound(): Response {
  return json({ error: "not_found" }, 404);
}

export type AdminUtilizationDeps = { today?: string };

/** Returns null when the path is not this route. The caller must already have checked is_admin. */
export async function routeAdminUtilization(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  deps: AdminUtilizationDeps = {}
): Promise<Response | null> {
  const match = path.match(/^\/api\/portal\/admin\/cars\/([1-9]\d*)\/utilization$/);
  if (!match) return null;
  if (method !== "GET") return methodNotAllowed("GET");
  const carId = Number(match[1]);
  if (!Number.isSafeInteger(carId)) return notFound();
  const parsed = parseLedgerMonth(new URL(request.url).searchParams.get("month"));
  if (!parsed.ok) return validationError(parsed.fields);
  const today = deps.today ?? todayEastern();
  const month = parsed.value ?? (deps.today ? deps.today.slice(0, 7) : currentMonthEastern());
  const car = await getCarById(db, carId);
  if (!car) return notFound();
  const detail = await carUtilizationCalendarFor(db, carId, month, today);
  return json(adminUtilizationJson(carId, detail));
}
