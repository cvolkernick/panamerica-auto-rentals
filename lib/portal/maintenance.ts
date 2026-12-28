/**
 * Maintenance backlog: enums, validation, lifecycle, assignment, link checks, summary math,
 * triage order, and the one event builder every writer uses (slice S1).
 *
 * Routes, the portal UI, and the team connector call this module. They must call buildMaintenanceEvent
 * and insert that event in the same D1 batch as the change. This module never writes an expense,
 * request, reimbursement, payout, statement, or ledger row. Linking records a pointer only.
 *
 * The acting user id is owners.id (there is no users table). Connector writers pass teamActorId()
 * plus the X-Agent-Name and token scope; this module does not invent an account.
 *
 * Categories stay the 13 spec defaults (Helm S0, issue 1462, 2026-12-14). Priority wording and the
 * suggested due dates are Helm's: p0 today, p1 today+3, p2 today+14, p3 none. Enums stay fixed.
 */
import type { D1Prepared, PortalD1 } from "./d1";
import { json } from "./http";
import { todayEastern } from "./ledger";
import { normalizePlateKey } from "./car-path";
import { dateInWindows, managerCarWindows, writableWindow } from "./party-windows";
import { noteLooksLikePii } from "./team-guard";
import { MAX_ENTRY_CENTS } from "./team-store";
import type { FieldErrors, ParseResult } from "./validate";

export const MAINTENANCE_MIGRATION = "0036_maintenance.sql";

export const MAINTENANCE_CATEGORIES = [
  "tires",
  "brakes",
  "battery",
  "oil_fluids",
  "ac_climate",
  "engine_drivetrain",
  "ev_hv",
  "electrical",
  "body_glass",
  "safety_recall",
  "inspection_registration",
  "cleaning_detail",
  "other",
] as const;
export type MaintenanceCategory = (typeof MAINTENANCE_CATEGORIES)[number];

export const MAINTENANCE_PRIORITIES = ["p0", "p1", "p2", "p3"] as const;
export type MaintenancePriority = (typeof MAINTENANCE_PRIORITIES)[number];

export const MAINTENANCE_IMPACTS = ["none", "rent_with_caution", "do_not_rent"] as const;
export type MaintenanceImpact = (typeof MAINTENANCE_IMPACTS)[number];

export const MAINTENANCE_STATUSES = [
  "reported",
  "assigned",
  "quoted",
  "in_progress",
  "completed",
  "blocked",
  "canceled",
] as const;
export type MaintenanceStatus = (typeof MAINTENANCE_STATUSES)[number];

/** reported / assigned / quoted / in_progress: the four stages a writer may move among. */
export const PROGRESS_MAINTENANCE_STATUSES = ["reported", "assigned", "quoted", "in_progress"] as const;

/** Open backlog: the four progress stages plus blocked. completed and canceled are never open. */
export const OPEN_MAINTENANCE_STATUSES = [
  "reported",
  "assigned",
  "quoted",
  "in_progress",
  "blocked",
] as const;

export const MAINTENANCE_ACTIONS = [
  "create",
  "update",
  "status",
  "assign",
  "note",
  "link",
  "unlink",
  "reopen",
] as const;
export type MaintenanceAction = (typeof MAINTENANCE_ACTIONS)[number];

export const MAINTENANCE_LINK_TYPES = ["expense", "expense_request_entry", "manager_reimbursement"] as const;
export type MaintenanceLinkType = (typeof MAINTENANCE_LINK_TYPES)[number];

export const MAINTENANCE_DOCUMENT_KINDS = ["quote", "invoice", "receipt", "other"] as const;
export type MaintenanceDocumentKind = (typeof MAINTENANCE_DOCUMENT_KINDS)[number];

export const MAINTENANCE_SOURCES = ["admin", "manager", "connector"] as const;
export type MaintenanceSource = (typeof MAINTENANCE_SOURCES)[number];

export const MAINTENANCE_ACTOR_TYPES = ["admin", "manager", "connector"] as const;
export type MaintenanceActorType = (typeof MAINTENANCE_ACTOR_TYPES)[number];

/** Helm S0 wording (2026-12-14). The p0–p3 enums stay fixed. */
export const PRIORITY_DEFINITIONS: Record<MaintenancePriority, string> = {
  p0: "Safety problem, or the car can't be rented. Pull it now; rental impact is do_not_rent.",
  p1: "Fix before the next trip or within 72 hours. May rent only with caution.",
  p2: "Schedule within about 2 weeks.",
  p3: "Nice to have, cosmetic, or just watching.",
};

/** Days added to today (Eastern) for the form's suggested due date. P3 has no suggestion. Helm S0. */
export const SUGGESTED_DUE_DAYS: Record<MaintenancePriority, number | null> = {
  p0: 0,
  p1: 3,
  p2: 14,
  p3: null,
};

export const MAINTENANCE_LIST_CAP = 500;
export const ODOMETER_MAX = 2_000_000;

export const MAINTENANCE_GUARD_CODES = ["history_is_permanent", "link_car_mismatch"] as const;
export type MaintenanceGuardCode = (typeof MAINTENANCE_GUARD_CODES)[number];

const DATE_YEAR_MIN = 2000;
const DATE_YEAR_MAX = 2100;
const TITLE_MAX = 120;
const DESCRIPTION_MAX = 1000;
const VENDOR_MAX = 120;
const BLOCKED_REASON_MAX = 200;
const RESOLUTION_NOTE_MAX = 500;
const NOTE_MAX = 1000;
const AGENT_NAME_MAX = 80;
const CHANGES_MAX = 16000;

const PII_MESSAGE = "Leave out emails and phone numbers.";

export type MaintenanceActor =
  | { type: "admin"; userId: number }
  | { type: "manager"; userId: number; managerId: number }
  | { type: "connector"; userId: number; agentName: string; tokenScope: "full" };

export type MaintenanceDraft = {
  title: string;
  description: string | null;
  category: MaintenanceCategory;
  priority: MaintenancePriority;
  rentalImpact: MaintenanceImpact;
  status: MaintenanceStatus;
  assignedManagerId: number | null;
  blockedReason: string | null;
  dueDate: string | null;
  scheduledDate: string | null;
  vendor: string | null;
  estimateCents: number | null;
  actualCents: number | null;
  odometerMi: number | null;
  completedDate: string | null;
  resolutionNote: string | null;
  source: MaintenanceSource;
  agentName: string | null;
};

export type MaintenancePatch = Partial<
  Pick<
    MaintenanceDraft,
    | "title"
    | "description"
    | "category"
    | "priority"
    | "rentalImpact"
    | "status"
    | "assignedManagerId"
    | "blockedReason"
    | "dueDate"
    | "scheduledDate"
    | "vendor"
    | "estimateCents"
    | "actualCents"
    | "odometerMi"
    | "completedDate"
    | "resolutionNote"
  >
>;

type JsonScalar = string | number | boolean | null;

export function isMaintenanceCategory(value: string): value is MaintenanceCategory {
  return (MAINTENANCE_CATEGORIES as readonly string[]).includes(value);
}

export function isMaintenanceStatus(value: string): value is MaintenanceStatus {
  return (MAINTENANCE_STATUSES as readonly string[]).includes(value);
}

export function isOpenStatus(status: MaintenanceStatus): boolean {
  return (OPEN_MAINTENANCE_STATUSES as readonly string[]).includes(status);
}

export function isProgressStatus(status: MaintenanceStatus): boolean {
  return (PROGRESS_MAINTENANCE_STATUSES as readonly string[]).includes(status);
}

/** Open and due_date strictly before today (Eastern). Never stored. */
export function isOverdue(item: { status: MaintenanceStatus; dueDate: string | null }, today: string): boolean {
  return isOpenStatus(item.status) && item.dueDate !== null && item.dueDate < today;
}

/**
 * Completed, a positive estimate or actual, and no active link. A soft-unlinked row does not count
 * as a record. Zero is not a cost.
 */
export function needsRecord(item: {
  status: MaintenanceStatus;
  estimateCents: number | null;
  actualCents: number | null;
  activeLinkCount: number;
}): boolean {
  const cost = (item.actualCents ?? 0) > 0 || (item.estimateCents ?? 0) > 0;
  return item.status === "completed" && cost && item.activeLinkCount === 0;
}

export function hasMaintenanceCost(estimateCents: number | null, actualCents: number | null): boolean {
  return (actualCents ?? 0) > 0 || (estimateCents ?? 0) > 0;
}

export function addIsoDays(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + days));
  return next.toISOString().slice(0, 10);
}

export function suggestedDueDate(priority: MaintenancePriority, today = todayEastern()): string | null {
  const offset = SUGGESTED_DUE_DAYS[priority];
  if (offset === null) return null;
  return addIsoDays(today, offset);
}

export function maintenanceCarLabel(car: {
  year: number;
  make: string;
  model: string;
  licensePlate: string;
}): string {
  const name = `${car.year} ${car.make} ${car.model}`.replace(/\s+/g, " ").trim();
  const plate = car.licensePlate.trim();
  return plate ? `${name} (${plate})` : name;
}

/** "Admin", the manager's name, or "connector: <agent>". Never an owner name or email. */
export function maintenanceActorLabel(actor: {
  actorType: MaintenanceActorType;
  agentName: string | null;
  managerName: string | null;
}): string {
  if (actor.actorType === "admin") return "Admin";
  if (actor.actorType === "connector") return `connector: ${actor.agentName ?? ""}`.trim();
  const name = actor.managerName?.trim();
  return name ? name : "Manager";
}

export function maintenanceConflictCode(error: unknown): MaintenanceGuardCode | null {
  const message = error instanceof Error ? error.message : String(error);
  for (const code of MAINTENANCE_GUARD_CODES) {
    if (new RegExp(`(^|[^a-z_])${code}([^a-z_]|$)`).test(message)) return code;
  }
  return null;
}

export function isMissingMaintenanceSchema(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:?\s*(main\.)?maintenance_(items|item_events|links)\b/i.test(message);
}

export async function maintenanceSchemaReady(db: PortalD1): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM sqlite_master
       WHERE type = 'table'
         AND name IN ('maintenance_items', 'maintenance_item_events', 'maintenance_links')`
    )
    .first<{ n: number }>();
  return Number(row?.n) === 3;
}

/** 409 the maintenance routes return when 0036 is not applied. Same shape as purchase-price. */
export function maintenanceMigrationPending(): Response {
  return json({ error: "conflict", reason: "migration_pending" }, 409);
}

/**
 * Every ordered pair. Same status is bad_transition. Admin reopen is completed|canceled → reported
 * and is logged as reopen, not status. Managers and the connector cannot reopen. From blocked,
 * completed is refused. From the four progress statuses, any other status is allowed.
 */
export function classifyTransition(
  from: MaintenanceStatus,
  to: MaintenanceStatus,
  actor: MaintenanceActorType
): { ok: true; action: "status" | "reopen" } | { ok: false; reason: "bad_transition" } {
  if (from === to) return { ok: false, reason: "bad_transition" };
  if (isProgressStatus(from)) {
    if (isProgressStatus(to) || to === "completed" || to === "blocked" || to === "canceled") {
      return { ok: true, action: "status" };
    }
    return { ok: false, reason: "bad_transition" };
  }
  if (from === "blocked") {
    if (isProgressStatus(to) || to === "canceled") return { ok: true, action: "status" };
    return { ok: false, reason: "bad_transition" };
  }
  if (actor === "admin" && to === "reported") return { ok: true, action: "reopen" };
  return { ok: false, reason: "bad_transition" };
}

export type SummaryItem = {
  status: MaintenanceStatus;
  priority: MaintenancePriority;
  rentalImpact: MaintenanceImpact;
  dueDate: string | null;
  estimateCents: number | null;
  actualCents: number | null;
  activeLinkCount: number;
};

export type MaintenanceSummary = {
  open: number;
  p0: number;
  p1: number;
  p2: number;
  p3: number;
  doNotRent: number;
  overdue: number;
  dueIn7Days: number;
  blocked: number;
  quoted: number;
  needsRecord: number;
};

/**
 * Counts the rows it is given. Priority, do-not-rent, blocked, quoted, overdue, and due-in-7
 * counts include open items only. quoted means status quoted (a quote exists, work not started).
 * dueIn7Days is an open item whose due date is today through today+7, inclusive. needsRecord
 * counts completed items. List routes should pass the actor's in-scope rows before filters;
 * filters narrow the item list, not these tiles.
 */
export function maintenanceSummary(items: readonly SummaryItem[], today: string): MaintenanceSummary {
  const dueLimit = addIsoDays(today, 7);
  const summary: MaintenanceSummary = {
    open: 0,
    p0: 0,
    p1: 0,
    p2: 0,
    p3: 0,
    doNotRent: 0,
    overdue: 0,
    dueIn7Days: 0,
    blocked: 0,
    quoted: 0,
    needsRecord: 0,
  };
  for (const item of items) {
    if (needsRecord(item)) summary.needsRecord += 1;
    if (!isOpenStatus(item.status)) continue;
    summary.open += 1;
    summary[item.priority] += 1;
    if (item.rentalImpact === "do_not_rent") summary.doNotRent += 1;
    if (item.status === "blocked") summary.blocked += 1;
    if (item.status === "quoted") summary.quoted += 1;
    if (isOverdue(item, today)) summary.overdue += 1;
    if (item.dueDate !== null && item.dueDate >= today && item.dueDate <= dueLimit) summary.dueIn7Days += 1;
  }
  return summary;
}

export type TriageItem = {
  id: number;
  rentalImpact: MaintenanceImpact;
  priority: MaintenancePriority;
  status: MaintenanceStatus;
  dueDate: string | null;
  createdAt: string;
};

const PRIORITY_RANK: Record<MaintenancePriority, number> = { p0: 0, p1: 1, p2: 2, p3: 3 };

/**
 * do_not_rent, then p0→p3, then overdue, then due_date ascending (null last), then oldest
 * created_at, then id. id is the stable tiebreaker when timestamps match.
 */
export function compareMaintenanceTriage(a: TriageItem, b: TriageItem, today: string): number {
  const impact = (a.rentalImpact === "do_not_rent" ? 0 : 1) - (b.rentalImpact === "do_not_rent" ? 0 : 1);
  if (impact !== 0) return impact;
  const priority = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
  if (priority !== 0) return priority;
  const overdue = (isOverdue(a, today) ? 0 : 1) - (isOverdue(b, today) ? 0 : 1);
  if (overdue !== 0) return overdue;
  const due = dueRank(a.dueDate) - dueRank(b.dueDate) || (a.dueDate ?? "").localeCompare(b.dueDate ?? "");
  if (due !== 0) return due;
  const created = a.createdAt.localeCompare(b.createdAt);
  if (created !== 0) return created;
  return a.id - b.id;
}

function dueRank(dueDate: string | null): number {
  return dueDate === null ? 1 : 0;
}

export function triageSort<T extends TriageItem>(items: readonly T[], today: string): T[] {
  return [...items].sort((a, b) => compareMaintenanceTriage(a, b, today));
}

/**
 * One placeholder: today (YYYY-MM-DD, Eastern). Same order as compareMaintenanceTriage.
 * Overdue uses the open-status list so a completed item with an old due date is not overdue.
 */
export const MAINTENANCE_TRIAGE_ORDER_SQL = `CASE WHEN rental_impact = 'do_not_rent' THEN 0 ELSE 1 END,
  CASE priority WHEN 'p0' THEN 0 WHEN 'p1' THEN 1 WHEN 'p2' THEN 2 WHEN 'p3' THEN 3 ELSE 4 END,
  CASE
    WHEN status IN ('reported', 'assigned', 'quoted', 'in_progress', 'blocked')
     AND due_date IS NOT NULL AND due_date < ? THEN 0
    ELSE 1
  END,
  CASE WHEN due_date IS NULL THEN 1 ELSE 0 END,
  due_date ASC,
  created_at ASC,
  id ASC`;

export function capMaintenanceList<T>(items: readonly T[]): { items: T[]; truncated: boolean } {
  if (items.length <= MAINTENANCE_LIST_CAP) return { items: [...items], truncated: false };
  return { items: items.slice(0, MAINTENANCE_LIST_CAP), truncated: true };
}

export type LinkedAmount = {
  linkType: MaintenanceLinkType;
  active: boolean;
  missing: boolean;
  amountCents: number | null;
  /** Set for expense_request_entry. Only decision "approved" is added. */
  decision?: string | null;
};

/** Live expenses plus approved request lines. Reimbursements, missing targets, and unlinked rows are omitted. */
export function linkedTotalCents(links: readonly LinkedAmount[]): number {
  let total = 0;
  for (const link of links) {
    if (!link.active || link.missing || link.amountCents === null) continue;
    if (link.linkType === "expense") total += link.amountCents;
    else if (link.linkType === "expense_request_entry" && link.decision === "approved") total += link.amountCents;
  }
  return total;
}

/**
 * True when the item still names a manager who is not the car's current open assignee.
 * At most one assignment is open per car, so any other id (or none) is drift.
 */
export function assigneeNoLongerManages(assignedManagerId: number | null, openManagerId: number | null): boolean {
  return assignedManagerId !== null && assignedManagerId !== openManagerId;
}

/** The manager has an open, writable assignment on this car today. */
export async function assigneeManagesCar(db: PortalD1, managerId: number, carId: number): Promise<boolean> {
  const windows = (await managerCarWindows(db, managerId)).filter((carWindow) => carWindow.carId === carId);
  return writableWindow(windows) !== null;
}

export async function openManagerId(db: PortalD1, carId: number): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT manager_id FROM car_manager_assignments
       WHERE car_id = ? AND end_date IS NULL
       ORDER BY id DESC LIMIT 1`
    )
    .bind(carId)
    .first<{ manager_id: number }>();
  return row ? Number(row.manager_id) : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMaintenanceDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  if (year < DATE_YEAR_MIN || year > DATE_YEAR_MAX) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function cleanRequiredText(value: unknown, field: string, max: number, fields: FieldErrors): string | undefined {
  if (typeof value !== "string") {
    fields[field] = "Enter text.";
    return;
  }
  const text = value.trim().replace(/\s+/g, " ");
  if (/[\u0000-\u001F]/.test(text) || text.length < 1 || text.length > max) {
    fields[field] = `Use 1 to ${max} characters.`;
    return;
  }
  if (noteLooksLikePii(text)) {
    fields[field] = PII_MESSAGE;
    return;
  }
  return text;
}

function cleanOptionalText(value: unknown, field: string, max: number, fields: FieldErrors): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    fields[field] = "Enter text.";
    return;
  }
  const text = value.trim().replace(/\s+/g, " ");
  if (!text) return null;
  if (/[\u0000-\u001F]/.test(text) || text.length > max) {
    fields[field] = `Use 1 to ${max} characters.`;
    return;
  }
  if (noteLooksLikePii(text)) {
    fields[field] = PII_MESSAGE;
    return;
  }
  return text;
}

function parseCents(value: unknown, field: string, fields: FieldErrors): number | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_ENTRY_CENTS) {
    fields[field] = `Enter a whole number of cents from 0 to ${MAX_ENTRY_CENTS}.`;
    return;
  }
  return value;
}

function parseOdometer(value: unknown, fields: FieldErrors): number | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > ODOMETER_MAX) {
    fields.odometerMi = `Enter a whole number of miles from 0 to ${ODOMETER_MAX}.`;
    return;
  }
  return value;
}

function parseDateField(value: unknown, field: string, fields: FieldErrors): string | null | undefined {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !isMaintenanceDate(value)) {
    fields[field] = "Enter a date (YYYY-MM-DD).";
    return;
  }
  return value;
}

function parseId(value: unknown, field: string, fields: FieldErrors): number | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    fields[field] = "Choose a valid id.";
    return;
  }
  return value;
}

function parseEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
  label: string,
  fields: FieldErrors
): T | undefined {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    fields[field] = `Choose a ${label}.`;
    return;
  }
  return value as T;
}

/** Cross-field rules on a fully filled draft. Shape checks belong to the parsers. */
export function validateMaintenanceItem(item: MaintenanceDraft, today: string): FieldErrors | null {
  const fields: FieldErrors = {};
  if (item.priority === "p0" && item.rentalImpact !== "do_not_rent") {
    fields.rentalImpact = "P0 requires do not rent.";
  }
  if (item.status === "assigned" && item.assignedManagerId === null) {
    fields.assignedManagerId = "Choose the manager this is assigned to.";
  }
  if (item.status === "quoted" && item.estimateCents === null) {
    fields.estimateCents = "Enter the quote amount.";
  }
  if (item.status === "blocked" && item.blockedReason === null) {
    fields.blockedReason = "Enter why this is blocked.";
  }
  if (item.status === "completed" && item.completedDate === null) {
    fields.completedDate = "Enter the completed date.";
  }
  if (item.status === "canceled" && item.resolutionNote === null) {
    fields.resolutionNote = "Enter why this was canceled.";
  }
  if (item.completedDate !== null && item.completedDate > today) {
    fields.completedDate = "Completed date cannot be after today.";
  }
  return Object.keys(fields).length > 0 ? fields : null;
}

function readDraftFields(
  body: Record<string, unknown>,
  fields: FieldErrors,
  mode: "create" | "patch"
): MaintenancePatch | null {
  const patch: MaintenancePatch = {};
  if ("title" in body || mode === "create") {
    const title = cleanRequiredText(body.title, "title", TITLE_MAX, fields);
    if (title !== undefined) patch.title = title;
  }
  if ("description" in body) {
    const description = cleanOptionalText(body.description, "description", DESCRIPTION_MAX, fields);
    if (description !== undefined) patch.description = description;
  }
  if ("category" in body || mode === "create") {
    const category = parseEnum(body.category, MAINTENANCE_CATEGORIES, "category", "category", fields);
    if (category !== undefined) patch.category = category;
  }
  if ("priority" in body) {
    const priority = parseEnum(body.priority, MAINTENANCE_PRIORITIES, "priority", "priority", fields);
    if (priority !== undefined) patch.priority = priority;
  }
  if ("rentalImpact" in body) {
    const rentalImpact = parseEnum(body.rentalImpact, MAINTENANCE_IMPACTS, "rentalImpact", "rental impact", fields);
    if (rentalImpact !== undefined) patch.rentalImpact = rentalImpact;
  }
  if ("status" in body) {
    const status = parseEnum(body.status, MAINTENANCE_STATUSES, "status", "status", fields);
    if (status !== undefined) patch.status = status;
  }
  if ("assignedManagerId" in body) {
    const assignedManagerId = parseId(body.assignedManagerId, "assignedManagerId", fields);
    if (assignedManagerId !== undefined) patch.assignedManagerId = assignedManagerId;
  }
  if ("blockedReason" in body) {
    const blockedReason = cleanOptionalText(body.blockedReason, "blockedReason", BLOCKED_REASON_MAX, fields);
    if (blockedReason !== undefined) patch.blockedReason = blockedReason;
  }
  if ("dueDate" in body) {
    const dueDate = parseDateField(body.dueDate, "dueDate", fields);
    if (dueDate !== undefined) patch.dueDate = dueDate;
  }
  if ("scheduledDate" in body) {
    const scheduledDate = parseDateField(body.scheduledDate, "scheduledDate", fields);
    if (scheduledDate !== undefined) patch.scheduledDate = scheduledDate;
  }
  if ("vendor" in body) {
    const vendor = cleanOptionalText(body.vendor, "vendor", VENDOR_MAX, fields);
    if (vendor !== undefined) patch.vendor = vendor;
  }
  if ("estimateCents" in body) {
    const estimateCents = parseCents(body.estimateCents, "estimateCents", fields);
    if (estimateCents !== undefined) patch.estimateCents = estimateCents;
  }
  if ("actualCents" in body) {
    const actualCents = parseCents(body.actualCents, "actualCents", fields);
    if (actualCents !== undefined) patch.actualCents = actualCents;
  }
  if ("odometerMi" in body) {
    const odometerMi = parseOdometer(body.odometerMi, fields);
    if (odometerMi !== undefined) patch.odometerMi = odometerMi;
  }
  if ("completedDate" in body) {
    const completedDate = parseDateField(body.completedDate, "completedDate", fields);
    if (completedDate !== undefined) patch.completedDate = completedDate;
  }
  if ("resolutionNote" in body) {
    const resolutionNote = cleanOptionalText(body.resolutionNote, "resolutionNote", RESOLUTION_NOTE_MAX, fields);
    if (resolutionNote !== undefined) patch.resolutionNote = resolutionNote;
  }
  if (Object.keys(fields).length > 0) return null;
  return patch;
}

export function applyMaintenancePatch(draft: MaintenanceDraft, patch: MaintenancePatch): MaintenanceDraft {
  return { ...draft, ...patch, source: draft.source, agentName: draft.agentName };
}

/**
 * Create body. source is the actor, never the client. status defaults to reported, priority to p2,
 * rental impact to none. A client timestamp is not a field.
 */
export function parseMaintenanceCreate(
  value: unknown,
  source: MaintenanceSource,
  today: string,
  agentName: string | null = null
): ParseResult<MaintenanceDraft> {
  if (!isRecord(value)) return { ok: false, fields: { body: "Enter the item." } };
  const fields: FieldErrors = {};
  const patch = readDraftFields(value, fields, "create");
  if (!patch || !patch.title || !patch.category) {
    return { ok: false, fields };
  }
  const draft: MaintenanceDraft = {
    title: patch.title,
    description: patch.description ?? null,
    category: patch.category,
    priority: patch.priority ?? "p2",
    rentalImpact: patch.rentalImpact ?? "none",
    status: patch.status ?? "reported",
    assignedManagerId: patch.assignedManagerId ?? null,
    blockedReason: patch.blockedReason ?? null,
    dueDate: patch.dueDate ?? null,
    scheduledDate: patch.scheduledDate ?? null,
    vendor: patch.vendor ?? null,
    estimateCents: patch.estimateCents ?? null,
    actualCents: patch.actualCents ?? null,
    odometerMi: patch.odometerMi ?? null,
    completedDate: patch.completedDate ?? null,
    resolutionNote: patch.resolutionNote ?? null,
    source,
    agentName: source === "connector" ? agentName : null,
  };
  if (source === "connector") {
    const name = agentName?.trim() ?? "";
    if (name.length < 1 || name.length > 80 || /[\u0000-\u001F]/.test(name) || noteLooksLikePii(name)) {
      return { ok: false, fields: { agentName: "Enter the connector agent name." } };
    }
    draft.agentName = name;
  }
  const state = validateMaintenanceItem(draft, today);
  if (state) return { ok: false, fields: state };
  return { ok: true, value: draft };
}

/** Field shapes only. The route merges onto the stored row and calls validateMaintenanceItem. */
export function parseMaintenancePatch(value: unknown): ParseResult<MaintenancePatch> {
  if (!isRecord(value)) return { ok: false, fields: { body: "Enter the changes." } };
  const fields: FieldErrors = {};
  const patch = readDraftFields(value, fields, "patch");
  if (!patch) return { ok: false, fields };
  return { ok: true, value: patch };
}

/** Optimistic concurrency. Absent or malformed is null so the route can 400 it. */
export function parseExpectedVersion(value: unknown): number | null {
  if (!isRecord(value)) return null;
  const version = value.expectedVersion;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return null;
  return version;
}

export type LinkActor =
  | { kind: "admin" }
  | { kind: "manager"; managerId: number; accountId: number }
  | { kind: "connector" };

export type LinkRequest = {
  linkType?: unknown;
  documentKind?: unknown;
  targetId?: unknown;
  requestId?: unknown;
  position?: unknown;
};

export type ResolvedMaintenanceLink = {
  itemId: number;
  carId: number;
  linkType: MaintenanceLinkType;
  targetId: number;
  documentKind: MaintenanceDocumentKind;
  snapshotCents: number;
  snapshotDate: string;
};

export type LinkConflictReason =
  | "not_found"
  | "wrong_car"
  | "plate_required"
  | "not_visible"
  | "not_own"
  | "not_writable"
  | "connector_reimbursement"
  | "duplicate"
  | "migration_pending";

export type LinkValidation =
  | { ok: true; link: ResolvedMaintenanceLink; error?: undefined; reason?: undefined }
  | { ok: false; error: "validation"; fields: FieldErrors; reason?: undefined }
  | { ok: false; error: "conflict"; reason: LinkConflictReason };

type ExpenseTarget = { id: number; car_id: number; entry_date: string; amount_cents: number };
type EntryTarget = ExpenseTarget & {
  source: string;
  submitted_by_account_id: number | null;
};
type ReimbursementTarget = {
  id: number;
  manager_id: number;
  plate: string | null;
  date: string;
  amount_cents: number;
};

function conflict(reason: LinkConflictReason): LinkValidation {
  return { ok: false, error: "conflict", reason };
}

/**
 * Read-only. Confirms the target exists, belongs to this car, and this actor may point at it.
 * Does not insert the link or the event. snapshot_* is the target's amount and date at check time.
 * Connector reimbursement links are refused before the reimbursement row is read.
 */
export async function validateMaintenanceLink(
  db: PortalD1,
  input: { itemId: number; carId: number; actor: LinkActor; request: LinkRequest }
): Promise<LinkValidation> {
  const shaped = shapeLinkRequest(input.request);
  if (!shaped.ok) return shaped;
  if (input.actor.kind === "connector" && shaped.linkType === "manager_reimbursement") {
    return conflict("connector_reimbursement");
  }
  try {
    const item = await db
      .prepare(`SELECT car_id FROM maintenance_items WHERE id = ?`)
      .bind(input.itemId)
      .first<{ car_id: number }>();
    if (!item) return conflict("not_found");
    if (Number(item.car_id) !== input.carId) return conflict("wrong_car");

    const target = await resolveLinkTarget(db, input.carId, shaped);
    if (!target.ok) return target.failure;

    if (shaped.linkType === "manager_reimbursement" && input.actor.kind !== "manager") {
      const plate = await reimbursementPlate(db, input.carId, (target.row as ReimbursementTarget).plate);
      if (plate) return plate;
    }
    if (input.actor.kind === "manager") {
      const scope = await managerLinkScope(db, input.actor, input.carId, shaped.linkType, target.row);
      if (scope) return scope;
    }

    const duplicate = await db
      .prepare(
        `SELECT id FROM maintenance_links
         WHERE item_id = ? AND link_type = ? AND target_id = ? AND unlinked_at IS NULL`
      )
      .bind(input.itemId, shaped.linkType, target.targetId)
      .first<{ id: number }>();
    if (duplicate) return conflict("duplicate");

    return {
      ok: true,
      link: {
        itemId: input.itemId,
        carId: input.carId,
        linkType: shaped.linkType,
        targetId: target.targetId,
        documentKind: shaped.documentKind,
        snapshotCents: target.snapshotCents,
        snapshotDate: target.snapshotDate,
      },
    };
  } catch (error) {
    if (isMissingMaintenanceSchema(error)) return conflict("migration_pending");
    throw error;
  }
}

type ShapedLink =
  | { ok: false; error: "validation"; fields: FieldErrors }
  | {
      ok: true;
      linkType: MaintenanceLinkType;
      documentKind: MaintenanceDocumentKind;
      targetId: number | null;
      requestId: number | null;
      position: number | null;
    };

function shapeLinkRequest(request: LinkRequest): ShapedLink {
  const fields: FieldErrors = {};
  const linkType = parseEnum(request.linkType, MAINTENANCE_LINK_TYPES, "linkType", "link type", fields);
  let documentKind: MaintenanceDocumentKind = "other";
  if (request.documentKind !== undefined) {
    const parsed = parseEnum(
      request.documentKind,
      MAINTENANCE_DOCUMENT_KINDS,
      "documentKind",
      "document kind",
      fields
    );
    if (parsed) documentKind = parsed;
  }
  const targetId = request.targetId === undefined ? null : parseId(request.targetId, "targetId", fields);
  const requestId = request.requestId === undefined ? null : parseId(request.requestId, "requestId", fields);
  const position = request.position === undefined ? null : parseId(request.position, "position", fields);
  if (linkType && linkType !== "expense_request_entry" && (requestId !== null || position !== null)) {
    fields.requestId = "Use targetId for this link type.";
  }
  if (linkType === "expense_request_entry") {
    const hasPair = requestId !== null || position !== null;
    if (hasPair && (requestId === null || position === null)) {
      fields.position = "Enter both requestId and position.";
    }
    if (!hasPair && targetId === null) fields.targetId = "Enter the entry id, or requestId and position.";
  } else if (linkType && targetId === null && !fields.targetId) {
    fields.targetId = "Enter the record id.";
  }
  if (Object.keys(fields).length > 0 || !linkType) return { ok: false, error: "validation", fields };
  return {
    ok: true,
    linkType,
    documentKind,
    targetId: targetId ?? null,
    requestId: requestId ?? null,
    position: position ?? null,
  };
}

type ResolvedTarget =
  | { ok: true; targetId: number; snapshotCents: number; snapshotDate: string; row: ExpenseTarget | EntryTarget | ReimbursementTarget }
  | { ok: false; failure: LinkValidation };

async function resolveLinkTarget(db: PortalD1, carId: number, shaped: Extract<ShapedLink, { ok: true }>): Promise<ResolvedTarget> {
  if (shaped.linkType === "expense") {
    const row = await db
      .prepare(`SELECT id, car_id, entry_date, amount_cents FROM expenses WHERE id = ?`)
      .bind(shaped.targetId)
      .first<ExpenseTarget>();
    if (!row) return { ok: false, failure: conflict("not_found") };
    if (Number(row.car_id) !== carId) return { ok: false, failure: conflict("wrong_car") };
    return {
      ok: true,
      targetId: Number(row.id),
      snapshotCents: Number(row.amount_cents),
      snapshotDate: row.entry_date,
      row,
    };
  }
  if (shaped.linkType === "expense_request_entry") {
    let targetId = shaped.targetId;
    if (shaped.requestId !== null && shaped.position !== null) {
      const found = await db
        .prepare(`SELECT id FROM expense_request_entries WHERE request_id = ? AND position = ?`)
        .bind(shaped.requestId, shaped.position)
        .first<{ id: number }>();
      if (!found) return { ok: false, failure: conflict("not_found") };
      if (targetId !== null && Number(found.id) !== targetId) {
        return { ok: false, failure: { ok: false, error: "validation", fields: { targetId: "Does not match requestId and position." } } };
      }
      targetId = Number(found.id);
    }
    const row = await db
      .prepare(
        `SELECT e.id, e.car_id, e.entry_date, e.amount_cents, r.source, r.submitted_by_account_id
         FROM expense_request_entries e
         JOIN expense_requests r ON r.id = e.request_id
         WHERE e.id = ?`
      )
      .bind(targetId)
      .first<EntryTarget>();
    if (!row) return { ok: false, failure: conflict("not_found") };
    if (Number(row.car_id) !== carId) return { ok: false, failure: conflict("wrong_car") };
    return {
      ok: true,
      targetId: Number(row.id),
      snapshotCents: Number(row.amount_cents),
      snapshotDate: row.entry_date,
      row,
    };
  }
  const row = await db
    .prepare(`SELECT id, manager_id, plate, date, amount_cents FROM manager_reimbursements WHERE id = ?`)
    .bind(shaped.targetId)
    .first<ReimbursementTarget>();
  if (!row) return { ok: false, failure: conflict("not_found") };
  return {
    ok: true,
    targetId: Number(row.id),
    snapshotCents: Number(row.amount_cents),
    snapshotDate: row.date,
    row,
  };
}

async function managerLinkScope(
  db: PortalD1,
  actor: Extract<LinkActor, { kind: "manager" }>,
  carId: number,
  linkType: MaintenanceLinkType,
  row: ExpenseTarget | EntryTarget | ReimbursementTarget
): Promise<LinkValidation | null> {
  const windows = (await managerCarWindows(db, actor.managerId)).filter((carWindow) => carWindow.carId === carId);
  if (!writableWindow(windows)) return conflict("not_writable");
  if (linkType === "manager_reimbursement") {
    const reimbursement = row as ReimbursementTarget;
    if (Number(reimbursement.manager_id) !== actor.managerId) return conflict("not_own");
    return reimbursementPlate(db, carId, reimbursement.plate);
  }
  if (linkType === "expense_request_entry") {
    const entry = row as EntryTarget;
    if (entry.source !== "manager" || Number(entry.submitted_by_account_id) !== actor.accountId) {
      return conflict("not_own");
    }
    return null;
  }
  const expense = row as ExpenseTarget;
  if (!dateInWindows(windows, expense.entry_date)) return conflict("not_visible");
  return null;
}

async function reimbursementPlate(db: PortalD1, carId: number, plate: string | null): Promise<LinkValidation | null> {
  if (plate === null || plate.trim() === "") return conflict("plate_required");
  const car = await db.prepare(`SELECT license_plate FROM cars WHERE id = ?`).bind(carId).first<{ license_plate: string }>();
  if (!car || normalizePlateKey(plate) !== normalizePlateKey(car.license_plate)) return conflict("wrong_car");
  return null;
}

const BUILT_KIND = "built-maintenance-event";

export type BuiltMaintenanceEvent = {
  kind: typeof BUILT_KIND;
  itemId: number;
  carId: number;
  at: string;
  actorType: MaintenanceActorType;
  actorUserId: number;
  actorManagerId: number | null;
  agentName: string | null;
  tokenScope: string | null;
  action: MaintenanceAction;
  fromStatus: MaintenanceStatus | null;
  toStatus: MaintenanceStatus | null;
  changesJson: string | null;
  noteText: string | null;
  linkId: number | null;
  stamp: { at: string; actorUserId: number; version: number };
};

export type EventBuildFailure = {
  ok: false;
  reason: "bad_action" | "bad_actor" | "bad_status" | "bad_changes" | "bad_note" | "bad_link" | "bad_version" | "pii";
};

/**
 * The only way to describe an audit row. `at` is the server clock (`now`, defaulting to the current
 * time). There is no client timestamp argument. Writers bind stamp.at, stamp.actorUserId, and
 * stamp.version onto the item in the same D1 batch as maintenanceEventInsert.
 */
export function buildMaintenanceEvent(input: {
  itemId: number;
  carId: number;
  action: MaintenanceAction;
  actor: MaintenanceActor;
  currentVersion: number;
  fromStatus?: MaintenanceStatus | null;
  toStatus?: MaintenanceStatus | null;
  changes?: Record<string, [JsonScalar, JsonScalar]> | null;
  noteText?: string | null;
  linkId?: number | null;
  now?: Date;
}): { ok: true; event: BuiltMaintenanceEvent; reason?: undefined } | EventBuildFailure {
  if (!(MAINTENANCE_ACTIONS as readonly string[]).includes(input.action)) return { ok: false, reason: "bad_action" };
  if (input.action === "reopen" && input.actor.type !== "admin") return { ok: false, reason: "bad_action" };
  const actor = readActor(input.actor);
  if (!actor) return { ok: false, reason: "bad_actor" };
  const version = nextVersion(input.action, input.currentVersion);
  if (version === null) return { ok: false, reason: "bad_version" };
  const fromStatus = input.fromStatus ?? null;
  const toStatus = input.toStatus ?? null;
  if (!statusesForAction(input.action, fromStatus, toStatus)) return { ok: false, reason: "bad_status" };
  const changes = normalizeChanges(input.action, input.changes ?? null);
  if (changes === "bad") return { ok: false, reason: "bad_changes" };
  if (changes === "pii") return { ok: false, reason: "pii" };
  const note = normalizeNote(input.action, input.noteText ?? null);
  if (note === "bad") return { ok: false, reason: "bad_note" };
  if (note === "pii") return { ok: false, reason: "pii" };
  const linkId = normalizeLinkId(input.action, input.linkId ?? null);
  if (linkId === "bad") return { ok: false, reason: "bad_link" };
  const at = (input.now ?? new Date()).toISOString();
  return {
    ok: true,
    event: {
      kind: BUILT_KIND,
      itemId: input.itemId,
      carId: input.carId,
      at,
      actorType: actor.actorType,
      actorUserId: actor.userId,
      actorManagerId: actor.managerId,
      agentName: actor.agentName,
      tokenScope: actor.tokenScope,
      action: input.action,
      fromStatus,
      toStatus,
      changesJson: changes,
      noteText: note,
      linkId,
      stamp: { at, actorUserId: actor.userId, version },
    },
  };
}

export function maintenanceEventInsert(db: PortalD1, event: BuiltMaintenanceEvent): D1Prepared {
  if (event.kind !== BUILT_KIND) {
    throw new Error("maintenance events must be built by buildMaintenanceEvent");
  }
  return db
    .prepare(
      `INSERT INTO maintenance_item_events (
         item_id, car_id, at, actor_type, actor_user_id, actor_manager_id, agent_name, token_scope,
         action, from_status, to_status, changes, note_text, link_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      event.itemId,
      event.carId,
      event.at,
      event.actorType,
      event.actorUserId,
      event.actorManagerId,
      event.agentName,
      event.tokenScope,
      event.action,
      event.fromStatus,
      event.toStatus,
      event.changesJson,
      event.noteText,
      event.linkId
    );
}

/** Binds for `updated_at = ?, updated_by = ?, version = ?`. Same values as the event. */
export function maintenanceTouchBinds(event: BuiltMaintenanceEvent): [string, number, number] {
  return [event.stamp.at, event.stamp.actorUserId, event.stamp.version];
}

export function fieldChanges<T extends Record<string, JsonScalar>>(
  before: T,
  after: T,
  keys: readonly (keyof T)[]
): Record<string, [JsonScalar, JsonScalar]> | null {
  const changes: Record<string, [JsonScalar, JsonScalar]> = {};
  for (const key of keys) {
    const left = before[key] ?? null;
    const right = after[key] ?? null;
    if (left !== right) changes[String(key)] = [left, right];
  }
  return Object.keys(changes).length > 0 ? changes : null;
}

function readActor(
  actor: MaintenanceActor
): { actorType: MaintenanceActorType; userId: number; managerId: number | null; agentName: string | null; tokenScope: string | null } | null {
  if (!Number.isInteger(actor.userId) || actor.userId < 1) return null;
  if (actor.type === "admin") {
    return { actorType: "admin", userId: actor.userId, managerId: null, agentName: null, tokenScope: null };
  }
  if (actor.type === "manager") {
    if (!Number.isInteger(actor.managerId) || actor.managerId < 1) return null;
    return { actorType: "manager", userId: actor.userId, managerId: actor.managerId, agentName: null, tokenScope: null };
  }
  const agentName = typeof actor.agentName === "string" ? actor.agentName.trim() : "";
  if (agentName.length < 1 || agentName.length > AGENT_NAME_MAX || /[\u0000-\u001F]/.test(agentName)) return null;
  if (noteLooksLikePii(agentName)) return null;
  if (actor.tokenScope !== "full") return null;
  return { actorType: "connector", userId: actor.userId, managerId: null, agentName, tokenScope: "full" };
}

function nextVersion(action: MaintenanceAction, currentVersion: number): number | null {
  if (!Number.isInteger(currentVersion)) return null;
  if (action === "create") return currentVersion === 0 ? 1 : null;
  if (currentVersion < 1) return null;
  return currentVersion + 1;
}

function statusesForAction(
  action: MaintenanceAction,
  fromStatus: MaintenanceStatus | null,
  toStatus: MaintenanceStatus | null
): boolean {
  const fromOk = fromStatus === null || isMaintenanceStatus(fromStatus);
  const toOk = toStatus === null || isMaintenanceStatus(toStatus);
  if (!fromOk || !toOk) return false;
  if (action === "create") return fromStatus === null && toStatus !== null;
  if (action === "status") return fromStatus !== null && toStatus !== null && fromStatus !== toStatus;
  if (action === "reopen") {
    return (fromStatus === "completed" || fromStatus === "canceled") && toStatus === "reported";
  }
  return fromStatus === null && toStatus === null;
}

function normalizeChanges(
  action: MaintenanceAction,
  changes: Record<string, [JsonScalar, JsonScalar]> | null
): string | null | "bad" | "pii" {
  if (action === "update" || action === "assign") {
    if (!changes || Object.keys(changes).length === 0) return "bad";
  }
  if (action === "assign" && (!changes || !Object.prototype.hasOwnProperty.call(changes, "assignedManagerId"))) {
    return "bad";
  }
  if (!changes) return null;
  if (action === "note" || action === "link" || action === "unlink") return "bad";
  const keys = Object.keys(changes).sort();
  const ordered: Record<string, [JsonScalar, JsonScalar]> = {};
  for (const key of keys) {
    if (!/^[A-Za-z][A-Za-z0-9]{0,40}$/.test(key)) return "bad";
    const pair = changes[key];
    if (!Array.isArray(pair) || pair.length !== 2) return "bad";
    if (!isJsonScalar(pair[0]) || !isJsonScalar(pair[1])) return "bad";
    if (piiScalar(pair[0]) || piiScalar(pair[1])) return "pii";
    ordered[key] = [pair[0], pair[1]];
  }
  const json = JSON.stringify(ordered);
  if (json.length > CHANGES_MAX) return "bad";
  return json;
}

function isJsonScalar(value: unknown): value is JsonScalar {
  if (value === null) return true;
  if (typeof value === "string") return value.length <= DESCRIPTION_MAX && !/[\u0000-\u001F]/.test(value);
  if (typeof value === "boolean") return true;
  return typeof value === "number" && Number.isFinite(value);
}

function piiScalar(value: JsonScalar): boolean {
  return typeof value === "string" && noteLooksLikePii(value);
}

function normalizeNote(action: MaintenanceAction, noteText: string | null): string | null | "bad" | "pii" {
  if (action !== "note") return noteText === null ? null : "bad";
  if (typeof noteText !== "string") return "bad";
  const text = noteText.trim().replace(/\s+/g, " ");
  if (text.length < 1 || text.length > NOTE_MAX || /[\u0000-\u001F]/.test(text)) return "bad";
  if (noteLooksLikePii(text)) return "pii";
  return text;
}

function normalizeLinkId(action: MaintenanceAction, linkId: number | null): number | null | "bad" {
  const needs = action === "link" || action === "unlink";
  if (!needs) return linkId === null ? null : "bad";
  if (typeof linkId !== "number" || !Number.isInteger(linkId) || linkId < 1) return "bad";
  return linkId;
}

export const OIL_CHANGE_INTERVAL_MI = 5_000;

/** Oil change: an oil_fluids item whose title mentions oil, or any item titled "... oil change ...". */
export function isOilChangeItem(item: { category: string; title: string }): boolean {
  return (item.category === "oil_fluids" && /\boil\b/i.test(item.title)) || /\boil\s*change\b/i.test(item.title);
}

/** Mileage for the next oil change (odometer + 5,000), or null when not an oil change or no reading. */
export function nextOilChangeDueMi(item: {
  category: string;
  title: string;
  odometerMi: number | null;
}): number | null {
  if (!isOilChangeItem(item) || item.odometerMi == null) return null;
  return item.odometerMi + OIL_CHANGE_INTERVAL_MI;
}

/** Most recent completed oil change with a saved odometer (completedDate desc, then id desc), or null. */
export function latestCompletedOilChange<
  T extends { id: number; category: string; title: string; status: string; odometerMi: number | null; completedDate: string | null },
>(items: readonly T[]): T | null {
  let best: T | null = null;
  for (const item of items) {
    if (item.status !== "completed" || item.odometerMi == null || !isOilChangeItem(item)) continue;
    if (best === null) {
      best = item;
      continue;
    }
    const a = item.completedDate ?? "";
    const b = best.completedDate ?? "";
    if (a > b || (a === b && item.id > best.id)) best = item;
  }
  return best;
}

/** Parse a dash mileage typed in the UI: "" -> null, whole number 0..2,000,000 -> number, else undefined (invalid). */
export function parseOdometerInput(raw: string): number | null | undefined {
  const text = raw.trim().replace(/,/g, "");
  if (text === "") return null;
  if (!/^\d+$/.test(text)) return undefined;
  const value = Number(text);
  return value <= ODOMETER_MAX ? value : undefined;
}

export const ODOMETER_INPUT_ERROR = "Enter a whole number of miles from 0 to 2,000,000.";
