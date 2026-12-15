/**
 * Display helpers for the maintenance panel. Pure: no database and no money writes.
 * Suggested due dates and priority sentences come from Helm's S0 values in maintenance.ts.
 */
import {
  MAINTENANCE_CATEGORIES,
  MAINTENANCE_PRIORITIES,
  MAINTENANCE_STATUSES,
  PRIORITY_DEFINITIONS,
  classifyTransition,
  suggestedDueDate,
  type MaintenanceCategory,
  type MaintenancePriority,
  type MaintenanceStatus,
} from "./maintenance";
import { dollarsToCents } from "./ledger";
import { carAdminHref } from "./car-path";
import type { MaintenanceEventJson, MaintenanceItemJson } from "./types";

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
  overdue?: boolean;
  needsRecord?: boolean;
  assignedToMe?: boolean;
};

/** Query string for the maintenance list routes. Empty values are omitted. */
export function maintenanceListQuery(filters: MaintenanceListFilters): string {
  const params = new URLSearchParams();
  for (const key of ["status", "priority", "carId", "managerId", "assignedManagerId", "rentalImpact"] as const) {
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

export type { MaintenanceCategory, MaintenancePriority, MaintenanceStatus };
