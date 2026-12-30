/**
 * Per-car maintenance page (issue #32): service history, recurring intervals, and downtime.
 *
 *   GET  /api/portal/admin/cars/:id/maintenance-page[?from=&to=]   admin
 *   POST /api/portal/admin/cars/:id/service-logs                   admin (session + CSRF)
 *   PUT  /api/portal/admin/cars/:id/maintenance-intervals/:kind    admin (session + CSRF)
 *   GET  /api/portal/admin/maintenance/upcoming                    admin fleet badges
 *   GET  /api/portal/cars/:id/maintenance-page[?from=&to=]         owner, own car, read-only
 *
 * Downtime writes go through the existing car_blocks routes. Public fleet availability already
 * treats open do_not_rent maintenance items as unavailable; this page writes dated downtime to
 * car_blocks so utilization and availability stay on that same model.
 *
 * Before 0050, GET still returns completed maintenance items, maintenance expenses, and blocks.
 * Service-log and interval writes answer 503 maintenance_schedule_unavailable migration_pending.
 */
import { listCarBlocks, carBlockJson } from "./car-blocks";
import type { PortalD1 } from "./d1";
import { getCarById } from "./db";
import { json, readJson, validationError } from "./http";
import { todayEastern } from "./ledger";
import { OIL_CHANGE_INTERVAL_MI } from "./maintenance";
import { getOwnerVisibleCar } from "./owner-visible-cars";
import { ownerCarWindows } from "./owner-car-windows";
import { isMaintenanceItemVisibleToOwner } from "./maintenance-approval-chain";
import { isMissingSchema } from "./receipts";
import { noteLooksLikePii } from "./team-guard";
import {
  INTERVAL_KINDS,
  SERVICE_TYPE_LABELS,
  SERVICE_TYPES,
  type HistoryEntryJson,
  type IntervalJson,
  type IntervalKind,
  type MaintenancePageJson,
  type ServiceType,
  type UpcomingCarJson,
} from "./car-maintenance-page-shared";

export {
  INTERVAL_KINDS,
  SERVICE_TYPE_LABELS,
  SERVICE_TYPES,
  type HistoryEntryJson,
  type IntervalJson,
  type IntervalKind,
  type MaintenancePageJson,
  type ServiceType,
  type UpcomingCarJson,
};

/** Suggested defaults shown until an admin saves a row. Oil matches the existing +5,000 mi rule. */
export const DEFAULT_INTERVALS: Record<IntervalKind, { intervalMiles: number | null; intervalDays: number | null }> = {
  oil: { intervalMiles: OIL_CHANGE_INTERVAL_MI, intervalDays: null },
  tires: { intervalMiles: 40_000, intervalDays: null },
  brakes: { intervalMiles: 30_000, intervalDays: null },
  inspection: { intervalMiles: null, intervalDays: 365 },
  registration: { intervalMiles: null, intervalDays: 365 },
};

export const UPCOMING_DAYS = 14;
export const UPCOMING_MILES = 500;
export const MAX_SERVICE_COST_CENTS = 5_000_000;
export const MAX_SERVICE_MILES = 2_000_000;
export const MAX_RECEIPT_URL = 500;

export const ADMIN_MAINTENANCE_PAGE_PATH = /^\/api\/portal\/admin\/cars\/([1-9]\d*)\/maintenance-page$/;
export const ADMIN_SERVICE_LOGS_PATH = /^\/api\/portal\/admin\/cars\/([1-9]\d*)\/service-logs$/;
export const ADMIN_INTERVAL_PATH =
  /^\/api\/portal\/admin\/cars\/([1-9]\d*)\/maintenance-intervals\/(oil|tires|brakes|inspection|registration)$/;
export const ADMIN_UPCOMING_PATH = "/api/portal/admin/maintenance/upcoming";
export const OWNER_MAINTENANCE_PAGE_PATH = /^\/api\/portal\/cars\/([1-9]\d*)\/maintenance-page$/;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export type ServiceLogRow = {
  id: number;
  car_id: number;
  service_date: string;
  service_type: ServiceType;
  mileage: number | null;
  cost_cents: number | null;
  vendor: string | null;
  notes: string | null;
  receipt_url: string | null;
  created_at: string;
  created_by: number;
};

export type IntervalRow = {
  id: number;
  car_id: number;
  kind: IntervalKind;
  interval_miles: number | null;
  interval_days: number | null;
  last_service_date: string | null;
  last_service_miles: number | null;
  next_due_date: string | null;
  next_due_miles: number | null;
  updated_at: string;
  updated_by: number;
};

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

function schedulePending(): Response {
  return json({ error: "maintenance_schedule_unavailable", reason: "migration_pending" }, 503);
}

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = DATE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 2000 || y > 2100) return false;
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

export function addDays(iso: string, days: number): string {
  const date = new Date(Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function isServiceType(value: unknown): value is ServiceType {
  return typeof value === "string" && (SERVICE_TYPES as readonly string[]).includes(value);
}

export function isIntervalKind(value: unknown): value is IntervalKind {
  return typeof value === "string" && (INTERVAL_KINDS as readonly string[]).includes(value);
}

function cleanText(value: unknown, max: number, field: string, fields: Record<string, string>): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    fields[field] = "Use text.";
    return undefined;
  }
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return null;
  if (text.length > max) {
    fields[field] = "Use at most " + max + " characters.";
    return undefined;
  }
  if (noteLooksLikePii(text)) {
    fields[field] = "Leave out email addresses and phone numbers.";
    return undefined;
  }
  return text;
}

function parseOptionalInt(
  value: unknown,
  field: string,
  fields: Record<string, string>,
  min: number,
  max: number
): number | null | undefined {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "string" && /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) {
    fields[field] = "Enter a whole number from " + min + " to " + max + ".";
    return undefined;
  }
  return n;
}

function parseReceiptUrl(value: unknown, fields: Record<string, string>): string | null | undefined {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") {
    fields.receiptUrl = "Use a receipt link.";
    return undefined;
  }
  const text = value.trim();
  if (!text) return null;
  if (text.length > MAX_RECEIPT_URL) {
    fields.receiptUrl = "Use at most " + MAX_RECEIPT_URL + " characters.";
    return undefined;
  }
  if (!/^https?:\/\/[^\s]+$/i.test(text)) {
    fields.receiptUrl = "Use an http or https link.";
    return undefined;
  }
  return text;
}

export type ServiceLogInput = {
  serviceDate: string;
  serviceType: ServiceType;
  mileage: number | null;
  costCents: number | null;
  vendor: string | null;
  notes: string | null;
  receiptUrl: string | null;
};

export function parseServiceLogInput(body: unknown): { ok: true; value: ServiceLogInput } | { ok: false; fields: Record<string, string> } {
  const fields: Record<string, string> = {};
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, fields: { body: "Send a JSON object." } };
  const b = body as Record<string, unknown>;
  const pick = (camel: string, snake: string) => (b[camel] !== undefined ? b[camel] : b[snake]);
  const serviceDate = pick("serviceDate", "service_date") ?? pick("date", "entry_date");
  const serviceType = pick("serviceType", "service_type") ?? pick("type", "kind");
  if (!isIsoDate(serviceDate)) fields.serviceDate = "Use a real date as YYYY-MM-DD.";
  if (!isServiceType(serviceType)) fields.serviceType = "Choose oil, tires, brakes, inspection, registration, or other.";
  const mileage = parseOptionalInt(pick("mileage", "odometer_mi"), "mileage", fields, 0, MAX_SERVICE_MILES);
  const costCents = parseOptionalInt(pick("costCents", "cost_cents"), "costCents", fields, 0, MAX_SERVICE_COST_CENTS);
  const vendor = cleanText(b.vendor, 120, "vendor", fields);
  const notes = cleanText(b.notes ?? b.note, 500, "notes", fields);
  const receiptUrl = parseReceiptUrl(pick("receiptUrl", "receipt_url"), fields);
  if (Object.keys(fields).length > 0) return { ok: false, fields };
  return {
    ok: true,
    value: {
      serviceDate: serviceDate as string,
      serviceType: serviceType as ServiceType,
      mileage: mileage ?? null,
      costCents: costCents ?? null,
      vendor: vendor ?? null,
      notes: notes ?? null,
      receiptUrl: receiptUrl ?? null,
    },
  };
}

export type IntervalInput = {
  intervalMiles: number | null;
  intervalDays: number | null;
  lastServiceDate: string | null;
  lastServiceMiles: number | null;
  nextDueDate: string | null;
  nextDueMiles: number | null;
};

export function parseIntervalInput(body: unknown): { ok: true; value: IntervalInput } | { ok: false; fields: Record<string, string> } {
  const fields: Record<string, string> = {};
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, fields: { body: "Send a JSON object." } };
  const b = body as Record<string, unknown>;
  const pick = (camel: string, snake: string) => (b[camel] !== undefined ? b[camel] : b[snake]);
  const intervalMiles = parseOptionalInt(pick("intervalMiles", "interval_miles"), "intervalMiles", fields, 1, 200_000);
  const intervalDays = parseOptionalInt(pick("intervalDays", "interval_days"), "intervalDays", fields, 1, 3650);
  if (intervalMiles === null && intervalDays === null) {
    fields.intervalMiles = "Set an interval in miles, days, or both.";
  }
  const lastServiceDateRaw = pick("lastServiceDate", "last_service_date");
  let lastServiceDate: string | null = null;
  if (lastServiceDateRaw !== undefined && lastServiceDateRaw !== null && lastServiceDateRaw !== "") {
    if (!isIsoDate(lastServiceDateRaw)) fields.lastServiceDate = "Use a real date as YYYY-MM-DD.";
    else lastServiceDate = lastServiceDateRaw;
  }
  const nextDueDateRaw = pick("nextDueDate", "next_due_date");
  let nextDueDate: string | null = null;
  if (nextDueDateRaw !== undefined && nextDueDateRaw !== null && nextDueDateRaw !== "") {
    if (!isIsoDate(nextDueDateRaw)) fields.nextDueDate = "Use a real date as YYYY-MM-DD.";
    else nextDueDate = nextDueDateRaw;
  }
  const lastServiceMiles = parseOptionalInt(pick("lastServiceMiles", "last_service_miles"), "lastServiceMiles", fields, 0, MAX_SERVICE_MILES);
  const nextDueMiles = parseOptionalInt(pick("nextDueMiles", "next_due_miles"), "nextDueMiles", fields, 0, MAX_SERVICE_MILES);
  if (Object.keys(fields).length > 0) return { ok: false, fields };
  return {
    ok: true,
    value: {
      intervalMiles: intervalMiles ?? null,
      intervalDays: intervalDays ?? null,
      lastServiceDate,
      lastServiceMiles: lastServiceMiles ?? null,
      nextDueDate,
      nextDueMiles: nextDueMiles ?? null,
    },
  };
}

export function computeNextDue(input: {
  intervalMiles: number | null;
  intervalDays: number | null;
  lastServiceDate: string | null;
  lastServiceMiles: number | null;
  nextDueDate: string | null;
  nextDueMiles: number | null;
}): { nextDueDate: string | null; nextDueMiles: number | null } {
  const nextDueDate =
    input.nextDueDate ??
    (input.intervalDays !== null && input.lastServiceDate ? addDays(input.lastServiceDate, input.intervalDays) : null);
  const nextDueMiles =
    input.nextDueMiles ??
    (input.intervalMiles !== null && input.lastServiceMiles !== null ? input.lastServiceMiles + input.intervalMiles : null);
  return { nextDueDate, nextDueMiles };
}

export function intervalStatus(
  interval: { nextDueDate: string | null; nextDueMiles: number | null },
  today: string,
  currentMiles: number | null
): IntervalJson["status"] {
  if (interval.nextDueDate === null && interval.nextDueMiles === null) return "unset";
  const dateOverdue = interval.nextDueDate !== null && interval.nextDueDate < today;
  const milesOverdue = interval.nextDueMiles !== null && currentMiles !== null && currentMiles >= interval.nextDueMiles;
  if (dateOverdue || milesOverdue) return "overdue";
  const dateSoon = interval.nextDueDate !== null && interval.nextDueDate <= addDays(today, UPCOMING_DAYS);
  const milesSoon =
    interval.nextDueMiles !== null && currentMiles !== null && interval.nextDueMiles - currentMiles <= UPCOMING_MILES;
  if (dateSoon || milesSoon) return "upcoming";
  return "ok";
}

function rangeFromQuery(request: Request): { ok: true; from: string | null; to: string | null } | { ok: false; response: Response } {
  const params = new URL(request.url).searchParams;
  const fields: Record<string, string> = {};
  const from = params.get("from");
  const to = params.get("to");
  if (from !== null && from !== "" && !isIsoDate(from)) fields.from = "Use a real date as YYYY-MM-DD.";
  if (to !== null && to !== "" && !isIsoDate(to)) fields.to = "Use a real date as YYYY-MM-DD.";
  if (from && to && from > to) fields.to = "The end date cannot be before the start date.";
  if (Object.keys(fields).length > 0) return { ok: false, response: validationError(fields) };
  return { ok: true, from: from || null, to: to || null };
}

function inRange(date: string, from: string | null, to: string | null): boolean {
  if (from && date < from) return false;
  if (to && date > to) return false;
  return true;
}

function categoryToType(category: string, title: string): { type: string; typeLabel: string } {
  const hay = (category + " " + title).toLowerCase();
  if (/\boil\b/.test(hay)) return { type: "oil", typeLabel: "Oil" };
  if (/\btire/.test(hay) || category === "tires") return { type: "tires", typeLabel: "Tires" };
  if (/\bbrake/.test(hay) || category === "brakes") return { type: "brakes", typeLabel: "Brakes" };
  if (category === "inspection_registration" || /\binspection\b/.test(hay)) return { type: "inspection", typeLabel: "Inspection" };
  if (/\bregistration\b/.test(hay)) return { type: "registration", typeLabel: "Registration" };
  return { type: category || "other", typeLabel: title || "Maintenance" };
}

async function listServiceLogs(db: PortalD1, carId: number): Promise<ServiceLogRow[] | null> {
  try {
    return (
      await db
        .prepare(
          `SELECT id, car_id, service_date, service_type, mileage, cost_cents, vendor, notes, receipt_url, created_at, created_by
           FROM car_service_logs WHERE car_id = ? ORDER BY service_date DESC, id DESC`
        )
        .bind(carId)
        .all<ServiceLogRow>()
    ).results;
  } catch (error) {
    if (isMissingSchema(error)) return null;
    throw error;
  }
}

async function listIntervals(db: PortalD1, carId: number): Promise<IntervalRow[] | null> {
  try {
    return (
      await db
        .prepare(
          `SELECT id, car_id, kind, interval_miles, interval_days, last_service_date, last_service_miles,
                  next_due_date, next_due_miles, updated_at, updated_by
           FROM car_maintenance_intervals WHERE car_id = ? ORDER BY kind`
        )
        .bind(carId)
        .all<IntervalRow>()
    ).results;
  } catch (error) {
    if (isMissingSchema(error)) return null;
    throw error;
  }
}

type CompletedItemRow = {
  id: number;
  title: string;
  category: string;
  completed_date: string | null;
  odometer_mi: number | null;
  actual_cents: number | null;
  estimate_cents: number | null;
  vendor: string | null;
  description: string | null;
  resolution_note: string | null;
};

async function listCompletedItems(db: PortalD1, carId: number): Promise<CompletedItemRow[]> {
  try {
    return (
      await db
        .prepare(
          `SELECT id, title, category, completed_date, odometer_mi, actual_cents, estimate_cents, vendor, description, resolution_note
           FROM maintenance_items WHERE car_id = ? AND status = 'completed' AND completed_date IS NOT NULL
           ORDER BY completed_date DESC, id DESC`
        )
        .bind(carId)
        .all<CompletedItemRow>()
    ).results;
  } catch (error) {
    if (isMissingSchema(error)) return [];
    throw error;
  }
}

type ExpenseRow = {
  id: number;
  entry_date: string;
  amount_cents: number;
  note: string | null;
};

async function listMaintenanceExpenses(db: PortalD1, carId: number): Promise<ExpenseRow[]> {
  try {
    return (
      await db
        .prepare(
          `SELECT id, entry_date, amount_cents, note FROM expenses
           WHERE car_id = ? AND category = 'maintenance' ORDER BY entry_date DESC, id DESC`
        )
        .bind(carId)
        .all<ExpenseRow>()
    ).results;
  } catch (error) {
    if (isMissingSchema(error)) return [];
    throw error;
  }
}

function historyFromSources(
  logs: ServiceLogRow[] | null,
  items: CompletedItemRow[],
  expenses: ExpenseRow[],
  from: string | null,
  to: string | null
): HistoryEntryJson[] {
  const rows: HistoryEntryJson[] = [];
  for (const log of logs ?? []) {
    if (!inRange(log.service_date, from, to)) continue;
    rows.push({
      key: "log-" + log.id,
      source: "service_log",
      date: log.service_date,
      type: log.service_type,
      typeLabel: SERVICE_TYPE_LABELS[log.service_type],
      mileage: log.mileage === null || log.mileage === undefined ? null : Number(log.mileage),
      costCents: log.cost_cents === null || log.cost_cents === undefined ? null : Number(log.cost_cents),
      vendor: log.vendor ?? null,
      notes: log.notes ?? null,
      receiptUrl: log.receipt_url ?? null,
    });
  }
  for (const item of items) {
    const date = item.completed_date;
    if (!date || !inRange(date, from, to)) continue;
    const mapped = categoryToType(item.category, item.title);
    rows.push({
      key: "item-" + item.id,
      source: "maintenance_item",
      date,
      type: mapped.type,
      typeLabel: mapped.typeLabel,
      mileage: item.odometer_mi === null || item.odometer_mi === undefined ? null : Number(item.odometer_mi),
      costCents:
        item.actual_cents !== null && item.actual_cents !== undefined
          ? Number(item.actual_cents)
          : item.estimate_cents !== null && item.estimate_cents !== undefined
            ? Number(item.estimate_cents)
            : null,
      vendor: item.vendor ?? null,
      notes: item.resolution_note || item.description || item.title,
      receiptUrl: null,
    });
  }
  for (const expense of expenses) {
    if (!inRange(expense.entry_date, from, to)) continue;
    rows.push({
      key: "expense-" + expense.id,
      source: "expense",
      date: expense.entry_date,
      type: "maintenance",
      typeLabel: "Maintenance expense",
      mileage: null,
      costCents: Number(expense.amount_cents),
      vendor: null,
      notes: expense.note ?? null,
      receiptUrl: null,
    });
  }
  rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.key < b.key ? 1 : -1));
  return rows;
}

function monthTotals(history: HistoryEntryJson[]): { month: string; totalCents: number }[] {
  const map = new Map<string, number>();
  for (const row of history) {
    if (row.costCents === null) continue;
    const month = row.date.slice(0, 7);
    map.set(month, (map.get(month) ?? 0) + row.costCents);
  }
  return [...map.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .map(([month, totalCents]) => ({ month, totalCents }));
}

function currentMilesFrom(history: HistoryEntryJson[], intervals: IntervalRow[] | null): number | null {
  let best: number | null = null;
  for (const row of history) {
    if (row.mileage === null) continue;
    if (best === null || row.mileage > best) best = row.mileage;
  }
  for (const row of intervals ?? []) {
    if (row.last_service_miles === null || row.last_service_miles === undefined) continue;
    const miles = Number(row.last_service_miles);
    if (best === null || miles > best) best = miles;
  }
  return best;
}

function intervalsJson(rows: IntervalRow[] | null, today: string, currentMiles: number | null): IntervalJson[] {
  const byKind = new Map((rows ?? []).map((row) => [row.kind, row]));
  return INTERVAL_KINDS.map((kind) => {
    const saved = byKind.get(kind);
    const defaults = DEFAULT_INTERVALS[kind];
    const nextDueDate = saved?.next_due_date ?? null;
    const nextDueMiles = saved?.next_due_miles === null || saved?.next_due_miles === undefined ? null : Number(saved.next_due_miles);
    const status = saved ? intervalStatus({ nextDueDate, nextDueMiles }, today, currentMiles) : "unset";
    return {
      kind,
      label: SERVICE_TYPE_LABELS[kind],
      intervalMiles: saved ? (saved.interval_miles === null ? null : Number(saved.interval_miles)) : defaults.intervalMiles,
      intervalDays: saved ? (saved.interval_days === null ? null : Number(saved.interval_days)) : defaults.intervalDays,
      lastServiceDate: saved?.last_service_date ?? null,
      lastServiceMiles: saved?.last_service_miles === null || saved?.last_service_miles === undefined ? null : Number(saved.last_service_miles),
      nextDueDate,
      nextDueMiles,
      saved: Boolean(saved),
      status,
    };
  });
}

async function loadLinkedExpenseStatusMap(db: PortalD1, carId: number): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  try {
    const viaLinks = (
      await db
        .prepare(
          `SELECT l.target_id AS expense_id, i.status
             FROM maintenance_links l
             JOIN maintenance_items i ON i.id = l.item_id
            WHERE l.car_id = ? AND l.link_type = 'expense' AND l.unlinked_at IS NULL`
        )
        .bind(carId)
        .all<{ expense_id: number; status: string }>()
    ).results;
    for (const r of viaLinks) map.set(Number(r.expense_id), r.status);
  } catch (error) {
    if (!isMissingSchema(error)) throw error;
  }
  try {
    const viaEntries = (
      await db
        .prepare(
          `SELECT e.expense_id, i.status
             FROM expense_request_entries e
             JOIN maintenance_items i ON i.id = e.maintenance_item_id
            WHERE e.car_id = ? AND e.expense_id IS NOT NULL AND e.maintenance_item_id IS NOT NULL`
        )
        .bind(carId)
        .all<{ expense_id: number; status: string }>()
    ).results;
    for (const r of viaEntries) map.set(Number(r.expense_id), r.status);
  } catch (error) {
    if (!isMissingSchema(error)) throw error;
  }
  return map;
}

export async function bumpIntervalFromCompletedItem(
  db: PortalD1,
  carId: number,
  input: { category: string; title: string; completedDate: string; odometerMi: number | null },
  actorId: number
): Promise<void> {
  const mapped = categoryToType(input.category, input.title);
  if (!isIntervalKind(mapped.type)) return;
  try {
    await bumpIntervalFromLog(
      db,
      carId,
      {
        serviceDate: input.completedDate,
        serviceType: mapped.type,
        mileage: input.odometerMi,
        costCents: null,
        vendor: null,
        notes: null,
        receiptUrl: null,
      },
      actorId
    );
  } catch (error) {
    if (!isMissingSchema(error)) throw error;
  }
}

export async function loadMaintenancePage(
  db: PortalD1,
  carId: number,
  range: { from: string | null; to: string | null },
  readOnly: boolean,
  ownerId?: number
): Promise<MaintenancePageJson> {
  const today = todayEastern();
  const [logs, intervalRows, rawItems, rawExpenses, rawBlocks, linkedExpenseStatus] = await Promise.all([
    listServiceLogs(db, carId),
    listIntervals(db, carId),
    listCompletedItems(db, carId),
    listMaintenanceExpenses(db, carId),
    listCarBlocks(db, carId),
    loadLinkedExpenseStatusMap(db, carId),
  ]);

  let items = rawItems;
  let expenses = rawExpenses;
  if (readOnly && ownerId !== undefined) {
    const windows = (await ownerCarWindows(db, ownerId)).filter((w) => w.carId === carId);
    const inOwnerWindow = (date: string | null): boolean =>
      Boolean(date && windows.some((w) => date >= w.start && (w.end === null || date < w.end)));
    items = rawItems.filter((item) => inOwnerWindow(item.completed_date));
    // Hold expenses linked to open maintenance items, and merge expenses linked to completed items into the item entry.
    expenses = rawExpenses.filter((exp) => {
      if (!inOwnerWindow(exp.entry_date)) return false;
      const linkedStatus = linkedExpenseStatus.get(Number(exp.id));
      if (linkedStatus !== undefined) return false;
      return true;
    });
  } else {
    // Even for admin, avoid double-counting expenses already linked to a completed maintenance item.
    expenses = rawExpenses.filter((exp) => linkedExpenseStatus.get(Number(exp.id)) !== "completed");
  }

  let mappedBlocks = (rawBlocks ?? []).map(carBlockJson);
  if (readOnly && ownerId !== undefined && rawBlocks) {
    mappedBlocks = await Promise.all(
      rawBlocks.map(async (block) => {
        const b = carBlockJson(block);
        if (b.maintenanceItemId === null) return b;
        const visible = await isMaintenanceItemVisibleToOwner(db, b.maintenanceItemId, ownerId);
        if (visible) return b;
        return { ...b, reason: null, note: null, maintenanceItemId: null };
      })
    );
  }

  const history = historyFromSources(logs, items, expenses, range.from, range.to);
  const currentMiles = currentMilesFrom(historyFromSources(logs, items, expenses, null, null), intervalRows);
  const intervals = intervalsJson(intervalRows, today, currentMiles);
  const upcoming = intervals.some((row) => row.status === "upcoming" || row.status === "overdue");
  return {
    carId,
    today,
    from: range.from,
    to: range.to,
    history,
    historyTotalCents: history.reduce((sum, row) => sum + (row.costCents ?? 0), 0),
    monthTotals: monthTotals(history),
    intervals,
    intervalsAvailable: intervalRows !== null,
    logsAvailable: logs !== null,
    blocks: mappedBlocks,
    blocksAvailable: rawBlocks !== null,
    currentMiles,
    upcoming,
    readOnly,
  };
}

async function bumpIntervalFromLog(db: PortalD1, carId: number, input: ServiceLogInput, actorId: number): Promise<void> {
  if (!isIntervalKind(input.serviceType)) return;
  const existing = await db
    .prepare(
      `SELECT interval_miles, interval_days, last_service_date, last_service_miles, next_due_date, next_due_miles
       FROM car_maintenance_intervals WHERE car_id = ? AND kind = ?`
    )
    .bind(carId, input.serviceType)
    .first<{
      interval_miles: number | null;
      interval_days: number | null;
      last_service_date: string | null;
      last_service_miles: number | null;
      next_due_date: string | null;
      next_due_miles: number | null;
    }>();
  const defaults = DEFAULT_INTERVALS[input.serviceType];
  const intervalMiles = existing?.interval_miles ?? defaults.intervalMiles;
  const intervalDays = existing?.interval_days ?? defaults.intervalDays;
  if (intervalMiles === null && intervalDays === null) return;
  const next = computeNextDue({
    intervalMiles: intervalMiles === null || intervalMiles === undefined ? null : Number(intervalMiles),
    intervalDays: intervalDays === null || intervalDays === undefined ? null : Number(intervalDays),
    lastServiceDate: input.serviceDate,
    lastServiceMiles: input.mileage,
    nextDueDate: null,
    nextDueMiles: null,
  });
  await db
    .prepare(
      `INSERT INTO car_maintenance_intervals (
         car_id, kind, interval_miles, interval_days, last_service_date, last_service_miles,
         next_due_date, next_due_miles, updated_at, updated_by
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?)
       ON CONFLICT(car_id, kind) DO UPDATE SET
         last_service_date = excluded.last_service_date,
         last_service_miles = excluded.last_service_miles,
         next_due_date = excluded.next_due_date,
         next_due_miles = excluded.next_due_miles,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`
    )
    .bind(
      carId,
      input.serviceType,
      intervalMiles,
      intervalDays,
      input.serviceDate,
      input.mileage,
      next.nextDueDate,
      next.nextDueMiles,
      actorId
    )
    .run();
}

async function pageResponse(
  request: Request,
  db: PortalD1,
  carId: number,
  readOnly: boolean,
  ownerId?: number
): Promise<Response> {
  const range = rangeFromQuery(request);
  if (!range.ok) return range.response;
  return json(await loadMaintenancePage(db, carId, { from: range.from, to: range.to }, readOnly, ownerId));
}

async function createLogResponse(request: Request, db: PortalD1, carId: number, actorId: number): Promise<Response> {
  const car = await getCarById(db, carId);
  if (!car) return json({ error: "car_not_found" }, 404);
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const parsed = parseServiceLogInput(body.value);
  if (!parsed.ok) return validationError(parsed.fields);
  const today = todayEastern();
  if (parsed.value.serviceDate > today) return validationError({ serviceDate: "The service date cannot be after today." });
  try {
    const result = await db
      .prepare(
        `INSERT INTO car_service_logs (car_id, service_date, service_type, mileage, cost_cents, vendor, notes, receipt_url, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        carId,
        parsed.value.serviceDate,
        parsed.value.serviceType,
        parsed.value.mileage,
        parsed.value.costCents,
        parsed.value.vendor,
        parsed.value.notes,
        parsed.value.receiptUrl,
        actorId
      )
      .run();
    const id = Number((result as { meta?: { last_row_id?: number } }).meta?.last_row_id ?? 0);
    await bumpIntervalFromLog(db, carId, parsed.value, actorId);
    const page = await loadMaintenancePage(db, carId, { from: null, to: null }, false);
    return json({ id, page }, 201);
  } catch (error) {
    if (isMissingSchema(error)) return schedulePending();
    throw error;
  }
}

async function saveIntervalResponse(
  request: Request,
  db: PortalD1,
  carId: number,
  kind: IntervalKind,
  actorId: number
): Promise<Response> {
  const car = await getCarById(db, carId);
  if (!car) return json({ error: "car_not_found" }, 404);
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const parsed = parseIntervalInput(body.value);
  if (!parsed.ok) return validationError(parsed.fields);
  const next = computeNextDue(parsed.value);
  try {
    await db
      .prepare(
        `INSERT INTO car_maintenance_intervals (
           car_id, kind, interval_miles, interval_days, last_service_date, last_service_miles,
           next_due_date, next_due_miles, updated_at, updated_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?)
         ON CONFLICT(car_id, kind) DO UPDATE SET
           interval_miles = excluded.interval_miles,
           interval_days = excluded.interval_days,
           last_service_date = excluded.last_service_date,
           last_service_miles = excluded.last_service_miles,
           next_due_date = excluded.next_due_date,
           next_due_miles = excluded.next_due_miles,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`
      )
      .bind(
        carId,
        kind,
        parsed.value.intervalMiles,
        parsed.value.intervalDays,
        parsed.value.lastServiceDate,
        parsed.value.lastServiceMiles,
        next.nextDueDate,
        next.nextDueMiles,
        actorId
      )
      .run();
    return json(await loadMaintenancePage(db, carId, { from: null, to: null }, false));
  } catch (error) {
    if (isMissingSchema(error)) return schedulePending();
    throw error;
  }
}

export async function listUpcomingMaintenance(db: PortalD1): Promise<UpcomingCarJson[]> {
  const cars = (await db.prepare(`SELECT id FROM cars ORDER BY id`).all<{ id: number }>()).results;
  const today = todayEastern();
  const out: UpcomingCarJson[] = [];
  for (const car of cars) {
    const carId = Number(car.id);
    const page = await loadMaintenancePage(db, carId, { from: null, to: null }, true);
    const reasons: string[] = [];
    let overdue = false;
    for (const interval of page.intervals) {
      if (interval.status === "overdue") {
        overdue = true;
        reasons.push(interval.label + " overdue");
      } else if (interval.status === "upcoming") {
        reasons.push(interval.label + " due soon");
      }
    }
    const openDowntime = page.blocks.some((block) => block.startDate <= today && block.endDate >= today);
    if (openDowntime) reasons.push("Downtime");
    try {
      const hold = await db
        .prepare(
          `SELECT COUNT(*) AS n FROM maintenance_items
           WHERE car_id = ? AND rental_impact = 'do_not_rent' AND status NOT IN ('completed', 'canceled')`
        )
        .bind(carId)
        .first<{ n: number }>();
      if (Number(hold?.n ?? 0) > 0) reasons.push("Do not rent");
    } catch (error) {
      if (!isMissingSchema(error)) throw error;
    }
    out.push({ carId, upcoming: reasons.length > 0, overdue, reasons });
  }
  return out;
}

export async function routeAdminMaintenancePage(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  actorId: number
): Promise<Response | null> {
  if (path === ADMIN_UPCOMING_PATH) {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET");
    return json({ cars: await listUpcomingMaintenance(db) });
  }
  const page = ADMIN_MAINTENANCE_PAGE_PATH.exec(path);
  if (page) {
    const carId = Number(page[1]);
    const car = await getCarById(db, carId);
    if (!car) return json({ error: "car_not_found" }, 404);
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET");
    return pageResponse(request, db, carId, false);
  }
  const logs = ADMIN_SERVICE_LOGS_PATH.exec(path);
  if (logs) {
    if (method !== "POST") return methodNotAllowed("POST");
    return createLogResponse(request, db, Number(logs[1]), actorId);
  }
  const interval = ADMIN_INTERVAL_PATH.exec(path);
  if (interval) {
    if (method !== "PUT") return methodNotAllowed("PUT");
    return saveIntervalResponse(request, db, Number(interval[1]), interval[2] as IntervalKind, actorId);
  }
  return null;
}

export async function routeOwnerMaintenancePage(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  ownerId: number
): Promise<Response | null> {
  const match = OWNER_MAINTENANCE_PAGE_PATH.exec(path);
  if (!match) return null;
  if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET");
  const carId = Number(match[1]);
  const car = await getOwnerVisibleCar(db, carId, ownerId);
  if (!car) return json({ error: "not_found" }, 404);
  return pageResponse(request, db, carId, true, ownerId);
}
