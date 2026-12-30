/**
 * Display helpers for the maintenance panel. Pure: no database and no money writes.
 * Suggested due dates and priority sentences come from Helm's S0 values in maintenance.ts.
 */
import {
  MAINTENANCE_CATEGORIES,
  MAINTENANCE_DOCUMENT_KINDS,
  MAINTENANCE_LINK_TYPES,
  MAINTENANCE_PRIORITIES,
  MAINTENANCE_STATUSES,
  PRIORITY_DEFINITIONS,
  ODOMETER_INPUT_ERROR,
  classifyTransition,
  parseOdometerInput,
  suggestedDueDate,
  type MaintenanceCategory,
  type MaintenanceDocumentKind,
  type MaintenanceImpact,
  type MaintenanceLinkType,
  type MaintenancePriority,
  type MaintenanceStatus,
} from "./maintenance";
import { centsToDollarInput, dollarsToCents } from "./ledger";
import { carAdminHref } from "./car-path";
import { MAX_ENTRY_CENTS } from "./team-store";
import type { MaintenanceEventJson, MaintenanceItemJson, MaintenanceLinkJson } from "./types";

export { PRIORITY_DEFINITIONS, suggestedDueDate, MAINTENANCE_CATEGORIES, MAINTENANCE_PRIORITIES };

export const STATUS_LABELS: Record<MaintenanceStatus, string> = {
  reported: "Reported",
  assigned: "Assigned",
  quoted: "Quoted",
  in_progress: "In progress",
  completed: "Completed",
  blocked: "Blocked",
  canceled: "Canceled",
};

const REQUIRED_PROMPT: Partial<Record<MaintenanceStatus, string>> = {
  assigned: "Choose the manager this is assigned to.",
  quoted: "Enter the quote amount.",
  blocked: "Enter why this is blocked.",
  completed: "Enter the completed date.",
  canceled: "Enter why this was canceled.",
};

export function categoryLabel(category: string): string {
  return category.replaceAll("_", " ");
}

export function formatEastern(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const text = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
  return `${text} ET`;
}

export function nextStatuses(from: MaintenanceStatus, actor: "admin" | "manager"): MaintenanceStatus[] {
  return MAINTENANCE_STATUSES.filter((to) => classifyTransition(from, to, actor).ok);
}

export function statusPrompt(status: MaintenanceStatus): string | null {
  return REQUIRED_PROMPT[status] ?? null;
}

export function isTerminal(status: MaintenanceStatus): boolean {
  return status === "completed" || status === "canceled";
}

export function showDoNotRent(item: Pick<MaintenanceItemJson, "status" | "rentalImpact">): boolean {
  return item.rentalImpact === "do_not_rent" && !isTerminal(item.status);
}

/** One readable line for the activity timeline. Covers every audit action. */
export function activityLine(event: MaintenanceEventJson): string {
  const parts = [formatEastern(event.at), `${event.actorLabel} #${event.actorUserId}`, event.action];
  if ((event.action === "status" || event.action === "reopen" || event.action === "create") && event.toStatus) {
    parts.push(event.fromStatus ? `status ${event.fromStatus} → ${event.toStatus}` : `status ${event.toStatus}`);
  }
  if (event.action === "note" && event.noteText) parts.push(event.noteText);
  if (event.action === "link" || event.action === "unlink") {
    const linkType = changeValue(event, "linkType") ?? "record";
    const kind = changeValue(event, "documentKind");
    const verb = event.action === "link" ? "linked" : "unlinked";
    parts.push(`${verb} ${linkType} #${event.linkId ?? "?"}${kind ? ` (${kind})` : ""}`);
  }
  if (event.changes) {
    for (const [field, pair] of Object.entries(event.changes)) {
      if (field === "linkType" || field === "documentKind" || !Array.isArray(pair)) continue;
      parts.push(`${field} ${show(pair[0])} → ${show(pair[1])}`);
    }
  }
  return parts.join(" · ");
}

function changeValue(event: MaintenanceEventJson, field: string): string | null {
  const pair = event.changes?.[field];
  if (!pair || pair[1] === null || pair[1] === undefined) return null;
  return String(pair[1]);
}

function show(value: unknown): string {
  if (value === null || value === undefined || value === "") return "none";
  return String(value);
}

export function maintenanceExpensePrefill(item: Pick<MaintenanceItemJson, "title">, today: string) {
  return { entryDate: today, category: "maintenance" as const, note: item.title };
}

/**
 * On. Record expense posts one idempotent route: the expense and its link commit together,
 * and the same idempotency key on a retry with the same payload returns the first expense (a different
 * payload with that key is a 409).
 */
export const MAINTENANCE_RECORD_EXPENSE_ENABLED = true;

export const LINK_FAILED_MESSAGE = "Expense saved and linked. The receipt did not save. Retry to attach it.";

export const KEY_REUSED_MESSAGE =
  "An expense was already saved from this form with a different date, amount or note. Reload the item to see it.";

type Caller = (
  path: string,
  init?: { method?: string; body?: unknown }
) => Promise<{ ok: boolean; status: number; data: { id?: number; expense?: { id: number }; reason?: string } | null }>;

/**
 * One admin route creates the expense and the link. The caller keeps idempotencyKey until
 * this succeeds, so a retry cannot insert a second expense.
 */
export async function recordExpenseThenLink(
  call: Caller,
  input: { carId: number; itemId: number; entryDate: string; amount: string; note: string; idempotencyKey: string }
): Promise<{ ok: true; expenseId: number } | { ok: false; expenseSaved: boolean; message: string }> {
  const amountCents = dollarsToCents(input.amount);
  if (amountCents === null) return { ok: false, expenseSaved: false, message: "Enter an amount greater than zero." };
  const saved = await call(`/api/portal/admin/maintenance/${input.itemId}/record-expense`, {
    method: "POST",
    body: {
      entryDate: input.entryDate,
      amountCents,
      note: input.note,
      idempotencyKey: input.idempotencyKey,
      documentKind: "receipt",
    },
  });
  if (saved.status === 409 && saved.data?.reason === "idempotency_key_reused") {
    return { ok: false, expenseSaved: true, message: KEY_REUSED_MESSAGE };
  }
  const expenseId = saved.data?.expense?.id ?? saved.data?.id;
  if (!saved.ok || !expenseId) return { ok: false, expenseSaved: false, message: "Could not save the expense." };
  return { ok: true, expenseId };
}

export function dueDateForPriority(priority: MaintenancePriority, today: string): string {
  return suggestedDueDate(priority, today) ?? "";
}

export type MaintenanceListFilters = {
  status?: string;
  priority?: string;
  carId?: string;
  managerId?: string;
  assignedManagerId?: string;
  rentalImpact?: string;
  ownerApprovalStatus?: string;
  overdue?: boolean;
  needsRecord?: boolean;
  assignedToMe?: boolean;
};

/** Query string for the maintenance list routes. Empty values are omitted. */
export function maintenanceListQuery(filters: MaintenanceListFilters): string {
  const params = new URLSearchParams();
  for (const key of [
    "status",
    "priority",
    "carId",
    "managerId",
    "assignedManagerId",
    "rentalImpact",
    "ownerApprovalStatus",
  ] as const) {
    const value = filters[key];
    if (value) params.set(key, value);
  }
  if (filters.overdue) params.set("overdue", "1");
  if (filters.needsRecord) params.set("needsRecord", "1");
  if (filters.assignedToMe) params.set("assignedToMe", "1");
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** Cars with an open do-not-rent item, one row per car, first-seen order. */
export function doNotRentCars(items: readonly MaintenanceItemJson[]): { carId: number; carLabel: string; href: string }[] {
  const seen = new Map<number, string>();
  for (const item of items) {
    if (showDoNotRent(item) && !seen.has(item.carId)) seen.set(item.carId, item.carLabel);
  }
  return [...seen].map(([carId, carLabel]) => ({ carId, carLabel, href: carHrefFromLabel(carId, carLabel) }));
}

export function carHrefFromLabel(carId: number, carLabel: string): string {
  const match = carLabel.match(/\(([^)]+)\)\s*$/);
  return carAdminHref({ id: carId, licensePlate: match?.[1] ?? "" });
}

export const STALE_ITEM_MESSAGE = "This item was changed by someone else. Reload to see the latest.";

export const BAD_TRANSITION_MESSAGE = "That status change is not allowed.";

export type MaintenanceEditValues = {
  title: string;
  category: MaintenanceCategory | "";
  priority: MaintenancePriority;
  rentalImpact: MaintenanceImpact;
  dueDate: string;
  vendor: string;
  assignedManagerId: string;
  estimate: string;
  /** Dash mileage as typed; "" means not recorded (sent as null). */
  odometer: string;
};

export type AssigneeOption = { id: string; label: string };

export function editValuesFromItem(item: MaintenanceItemJson): MaintenanceEditValues {
  return {
    title: item.title,
    category: item.category,
    priority: item.priority,
    rentalImpact: item.rentalImpact,
    dueDate: item.dueDate ?? "",
    vendor: item.vendor ?? "",
    assignedManagerId: item.assignedManagerId === null ? "" : String(item.assignedManagerId),
    estimate: item.estimateCents === null ? "" : centsToDollarInput(item.estimateCents),
    odometer: item.odometerMi === null || item.odometerMi === undefined ? "" : String(item.odometerMi),
  };
}

/** Current manager, plus a drifted assignee so the form can show the stored value. */
export function assigneeOptions(
  item: Pick<
    MaintenanceItemJson,
    "assignedManagerId" | "assigneeName" | "assigneeDrift" | "currentManagerId" | "currentManagerName"
  >
): AssigneeOption[] {
  const options: AssigneeOption[] = [{ id: "", label: "Unassigned" }];
  if (item.currentManagerId !== null) {
    options.push({
      id: String(item.currentManagerId),
      label: item.currentManagerName ?? `Manager ${item.currentManagerId}`,
    });
  }
  if (item.assignedManagerId !== null && item.assignedManagerId !== item.currentManagerId) {
    const drift = item.assigneeDrift ? " (no longer manages this car)" : "";
    options.push({
      id: String(item.assignedManagerId),
      label: `${item.assigneeName ?? `Manager ${item.assignedManagerId}`}${drift}`,
    });
  }
  return options;
}

/** Blank estimate clears the quote. 0 is allowed. */
export function parseEstimateInput(raw: string): { ok: true; cents: number | null } | { ok: false } {
  const text = raw.trim().replace(/[$,\s]/g, "");
  if (!text) return { ok: true, cents: null };
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return { ok: false };
  const [whole, fraction = ""] = text.split(".");
  if (whole.length > 13) return { ok: false };
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > MAX_ENTRY_CENTS) return { ok: false };
  return { ok: true, cents };
}

export function maintenanceEditPatch(
  version: number,
  values: MaintenanceEditValues
): { ok: true; body: Record<string, unknown> } | { ok: false; fields: Record<string, string> } {
  const fields: Record<string, string> = {};
  const title = values.title.trim().replace(/\s+/g, " ");
  if (title.length < 1 || title.length > 120) fields.title = "Use 1 to 120 characters.";
  if (!values.category) fields.category = "Choose a category.";
  const estimate = parseEstimateInput(values.estimate);
  if (!estimate.ok) fields.estimateCents = "Enter a dollar amount, or leave it blank.";
  const odometerMi = parseOdometerInput(values.odometer ?? "");
  if (odometerMi === undefined) fields.odometerMi = ODOMETER_INPUT_ERROR;
  let assignedManagerId: number | null = null;
  if (values.assignedManagerId !== "") {
    if (!/^[1-9]\d*$/.test(values.assignedManagerId)) fields.assignedManagerId = "Choose a manager.";
    else assignedManagerId = Number(values.assignedManagerId);
  }
  if (Object.keys(fields).length > 0 || !estimate.ok) return { ok: false, fields };
  return {
    ok: true,
    body: {
      expectedVersion: version,
      title,
      category: values.category,
      priority: values.priority,
      rentalImpact: values.rentalImpact,
      dueDate: values.dueDate || null,
      vendor: values.vendor.trim().replace(/\s+/g, " ") || null,
      assignedManagerId,
      estimateCents: estimate.cents,
      odometerMi: odometerMi ?? null,
    },
  };
}

export type MaintenanceWriteResult = {
  ok: boolean;
  status: number;
  error: { error?: string; reason?: string; fields?: Record<string, string> } | null;
};

export type MaintenanceWriteFeedback = {
  kind: "stale" | "bad_transition" | "validation" | "other";
  message: string;
  fields: Record<string, string>;
};

/** Plain text for a failed maintenance write. Stale keeps a stable sentence the UI can pair with Reload. */
export function maintenanceWriteFeedback(result: MaintenanceWriteResult): MaintenanceWriteFeedback {
  const fields = result.error?.fields ?? {};
  if (result.status === 409 && result.error?.reason === "stale") {
    return { kind: "stale", message: STALE_ITEM_MESSAGE, fields: {} };
  }
  if (result.status === 409 && result.error?.reason === "bad_transition") {
    return { kind: "bad_transition", message: BAD_TRANSITION_MESSAGE, fields: {} };
  }
  if (result.status === 400 || result.error?.error === "validation") {
    const message = Object.values(fields).filter(Boolean).join(" ") || "Check the highlighted fields.";
    return { kind: "validation", message, fields };
  }
  if (result.status === 409 && result.error?.reason) {
    return { kind: "other", message: linkConflictMessage(result.error.reason), fields };
  }
  return { kind: "other", message: "Could not save. Your entry is still in the form.", fields };
}

export function linkConflictMessage(reason: string): string {
  switch (reason) {
    case "duplicate":
      return "That record is already linked.";
    case "not_own":
      return "You can only change a link you added.";
    case "not_visible":
      return "That expense is outside the dates you manage this car.";
    case "not_writable":
      return "You do not currently manage this car.";
    case "wrong_car":
      return "That record belongs to a different car.";
    case "plate_required":
      return "That reimbursement needs a plate that matches this car.";
    case "connector_reimbursement":
      return "A reimbursement cannot be linked here.";
    case "stale":
      return STALE_ITEM_MESSAGE;
    case "bad_transition":
      return BAD_TRANSITION_MESSAGE;
    case "not_found":
      return "That record was not found.";
    default:
      return "Could not update the link.";
  }
}

type EditCaller = (
  path: string,
  init: { method: string; body: unknown }
) => Promise<MaintenanceWriteResult>;

/** PATCH the existing item. The caller supplies expectedVersion from the row it is editing. */
export async function submitMaintenanceEdit(
  call: EditCaller,
  input: { apiBase: string; itemId: number; version: number; values: MaintenanceEditValues }
): Promise<{ ok: true } | { ok: false; feedback: MaintenanceWriteFeedback }> {
  const patch = maintenanceEditPatch(input.version, input.values);
  if (!patch.ok) {
    return {
      ok: false,
      feedback: {
        kind: "validation",
        message: Object.values(patch.fields).join(" "),
        fields: patch.fields,
      },
    };
  }
  const saved = await call(`${input.apiBase}/maintenance/${input.itemId}`, { method: "PATCH", body: patch.body });
  if (!saved.ok) return { ok: false, feedback: maintenanceWriteFeedback(saved) };
  return { ok: true };
}

/** Admin and a manager may link a reimbursement. The route still refuses one that is not theirs. */
export function linkTypesForActor(actor: "admin" | "manager"): readonly MaintenanceLinkType[] {
  return actor === "admin" || actor === "manager" ? MAINTENANCE_LINK_TYPES : [];
}

export type MaintenanceLinkFormValues = {
  linkType: MaintenanceLinkType;
  documentKind: MaintenanceDocumentKind;
  targetId: string;
  requestId: string;
  position: string;
};

export function blankLinkForm(): MaintenanceLinkFormValues {
  return { linkType: "expense", documentKind: "other", targetId: "", requestId: "", position: "" };
}

function positiveId(raw: string, field: string, fields: Record<string, string>): number | null {
  const text = raw.trim();
  if (!text) return null;
  if (!/^[1-9]\d*$/.test(text)) {
    fields[field] = "Enter a whole number.";
    return null;
  }
  return Number(text);
}

export function maintenanceLinkBody(
  values: MaintenanceLinkFormValues
): { ok: true; body: Record<string, unknown> } | { ok: false; fields: Record<string, string> } {
  const fields: Record<string, string> = {};
  const targetId = positiveId(values.targetId, "targetId", fields);
  const requestId = positiveId(values.requestId, "requestId", fields);
  const position = positiveId(values.position, "position", fields);
  if (values.linkType === "expense_request_entry") {
    const pair = requestId !== null || position !== null;
    if (pair && (requestId === null || position === null) && !fields.position && !fields.requestId) {
      fields.position = "Enter both request id and position.";
    }
    if (!pair && targetId === null && !fields.targetId) fields.targetId = "Enter the entry id, or request id and position.";
  } else if (targetId === null && !fields.targetId) {
    fields.targetId = "Enter the record id.";
  }
  if (Object.keys(fields).length > 0) return { ok: false, fields };
  const body: Record<string, unknown> = { linkType: values.linkType, documentKind: values.documentKind };
  if (targetId !== null) body.targetId = targetId;
  if (values.linkType === "expense_request_entry" && requestId !== null && position !== null) {
    body.requestId = requestId;
    body.position = position;
  }
  return { ok: true, body };
}

/** Managers unlink only a link they added. Admins unlink any active link. */
export function canUnlinkMaintenanceLink(
  actor: "admin" | "manager",
  viewerUserId: number | null,
  link: Pick<MaintenanceLinkJson, "createdByUserId" | "unlinkedAt">
): boolean {
  if (link.unlinkedAt) return false;
  if (actor === "admin") return true;
  return viewerUserId !== null && link.createdByUserId === viewerUserId;
}

export { MAINTENANCE_DOCUMENT_KINDS, MAINTENANCE_LINK_TYPES };

export type { MaintenanceCategory, MaintenancePriority, MaintenanceStatus, MaintenanceImpact, MaintenanceLinkType, MaintenanceDocumentKind };

/** Create form assignee: "" is Unassigned. */
export type MaintenanceCreateAssignee = { assignedManagerId: string };

/**
 * Create form default: the car's current active manager when there is one, otherwise Unassigned.
 * Used when the Add item form opens, so a later manual change is never overwritten.
 */
export function defaultCreateAssignee(
  current: { currentManagerId?: number | null; currentManagerName?: string | null } | null | undefined
): string {
  const id = current?.currentManagerId ?? null;
  return id === null ? "" : String(id);
}

/**
 * Assignee fields for the create POST. The form always sends an explicit choice: the chosen manager,
 * or null for Unassigned, so the API never auto-fills a manager the user switched away from.
 * Choosing a manager with no status sends status assigned, matching the API default.
 */
export function createAssigneeBody(assignedManagerId: string): { assignedManagerId: number | null; status?: "assigned" } {
  if (assignedManagerId !== "" && /^[1-9]\d*$/.test(assignedManagerId)) {
    return { assignedManagerId: Number(assignedManagerId), status: "assigned" };
  }
  return { assignedManagerId: null };
}

/** Assignee choices on the create form: Unassigned, plus the car's current active manager. */
export function createAssigneeOptions(
  current: { currentManagerId?: number | null; currentManagerName?: string | null } | null | undefined
): AssigneeOption[] {
  const options: AssigneeOption[] = [{ id: "", label: "Unassigned" }];
  const id = current?.currentManagerId ?? null;
  if (id !== null) options.push({ id: String(id), label: current?.currentManagerName ?? "Manager " + id });
  return options;
}

export const OWNER_APPROVAL_LABELS: Record<import("./types").OwnerApprovalStatus, string> = {
  pending_owner: "Awaiting owner approval",
  pending_admin: "Awaiting admin approval",
  approved: "Approved · ready to start",
  declined: "Declined · revise estimate",
  owner_declined: "Owner declined",
  pending_admin_payment: "Owner approved · awaiting payment",
  paid_ready: "Paid & ready for service",
};

export function ownerApprovalBadgeClass(status: import("./types").OwnerApprovalStatus): string {
  if (status === "approved" || status === "paid_ready") return "bg-emerald-500/20 text-emerald-200 ring-1 ring-emerald-400/30";
  if (status === "declined" || status === "owner_declined") return "bg-red/30 text-white ring-1 ring-red/50";
  if (status === "pending_admin" || status === "pending_admin_payment") return "bg-gold/25 text-gold ring-1 ring-gold/40";
  return "bg-gold/15 text-gold ring-1 ring-gold/30";
}

export function validateDeclineReasonInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "A decline reason is required.";
  if (trimmed.length > 500) return "Keep the decline reason at 500 characters or fewer.";
  return null;
}

export function formatThresholdDollars(cents: number): string {
  return (cents / 100).toFixed(2);
}

export function parseThresholdDollarsInput(
  raw: string
): { ok: true; cents: number } | { ok: false; error: string } {
  const cleaned = raw.trim().replace(/^\$/, "").replace(/,/g, "");
  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) {
    return { ok: false, error: "Enter a valid dollar amount (for example 300 or 250.00)." };
  }
  const cents = Math.round(Number(cleaned) * 100);
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > 5000000) {
    return { ok: false, error: "Enter an amount between $0.00 and the maximum allowed threshold." };
  }
  return { ok: true, cents };
}
