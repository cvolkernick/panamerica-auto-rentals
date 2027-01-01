/**
 * Human-readable maintenance activity. Pure display formatting: no database, no writes.
 * Turns raw audit events (camelCase columns, cents, internal actor ids) into plain English.
 */
import { formatUsdFromCents } from "./ledger";
import type { MaintenanceAction, MaintenanceStatus } from "./maintenance";
import {
  OWNER_APPROVAL_LABELS,
  STATUS_LABELS,
  formatEastern,
} from "./maintenance-display";
import type { MaintenanceEventJson, MaintenanceItemJson, OwnerApprovalStatus } from "./types";

export const MAINTENANCE_CATEGORY_LABELS: Record<string, string> = {
  tires: "Tires",
  brakes: "Brakes",
  battery: "Battery",
  oil_fluids: "Oil & Fluids",
  ac_climate: "A/C & Climate",
  engine_drivetrain: "Engine & Drivetrain",
  ev_hv: "EV / Hybrid",
  electrical: "Electrical",
  body_glass: "Body & Glass",
  safety_recall: "Safety & Recall",
  inspection_registration: "Inspection & Registration",
  cleaning_detail: "Cleaning & Detail",
  other: "Other",
};

export function maintenanceCategoryLabel(category: string | null | undefined): string {
  if (!category) return "None";
  const known = MAINTENANCE_CATEGORY_LABELS[category];
  if (known) return known;
  const words = category.replaceAll("_", " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "None";
}

export function maintenancePriorityLabel(priority: unknown): string {
  if (priority === null || priority === undefined || priority === "") return "None";
  const text = String(priority);
  return /^p\d$/i.test(text) ? text.toUpperCase() : text;
}

export function maintenanceStatusLabel(status: unknown): string {
  if (status === null || status === undefined || status === "") return "None";
  const known = STATUS_LABELS[status as MaintenanceStatus];
  return known ?? humanizeToken(String(status));
}

const RENTAL_IMPACT_LABELS: Record<string, string> = {
  none: "No impact",
  rent_with_caution: "Rent with caution",
  do_not_rent: "Do not rent",
};

const FIELD_LABELS: Record<string, string> = {
  title: "Title",
  description: "Description",
  category: "Category",
  priority: "Priority",
  rentalImpact: "Rental impact",
  assignedManagerId: "Assigned manager",
  blockedReason: "Blocked reason",
  dueDate: "Due date",
  scheduledDate: "Scheduled date",
  vendor: "Vendor",
  estimateCents: "Estimate",
  actualCents: "Actual cost",
  actualCostCents: "Actual cost",
  costCents: "Cost",
  odometerMi: "Odometer",
  completedDate: "Completed date",
  resolutionNote: "Resolution note",
  status: "Status",
  ownerApprovalStatus: "Owner approval",
  approvalStatus: "Approval status",
  approvalRevision: "Approval revision",
  ownerStepOverride: "Owner step override",
  ownerStepOverrideReason: "Override reason",
  ownerStepOverriddenBy: "Overridden by admin",
  ownerDeclineReason: "Owner decline reason",
  ownerApprovedAt: "Owner approved",
  ownerDeclinedAt: "Owner declined",
  ownerPaymentConfirmedAt: "Payment confirmed",
  ownerApprovalRequestedAt: "Owner approval requested",
  carId: "Car",
};

const MONEY_FIELDS = new Set(["estimateCents", "actualCents", "actualCostCents", "costCents", "snapshotCents", "amountCents"]);
const TIMESTAMP_FIELDS = new Set([
  "ownerApprovedAt",
  "ownerDeclinedAt",
  "ownerPaymentConfirmedAt",
  "ownerApprovalRequestedAt",
]);

function humanizeToken(value: string): string {
  const words = value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replaceAll("_", " ")
    .trim()
    .toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : value;
}

export function activityFieldLabel(field: string): string {
  return FIELD_LABELS[field] ?? humanizeToken(field);
}

/** "connector: Helm" / "Ariel Walding #4" / "admin #2" → "Helm" / "Ariel Walding" / "Admin". */
export function activityActorName(event: Pick<MaintenanceEventJson, "actorLabel" | "actorType" | "agentName">): string {
  let label = (event.actorLabel ?? "").trim();
  label = label.replace(/^connector:\s*/i, "").trim();
  label = label.replace(/\s*#\d+\s*$/, "").trim();
  if (!label || /^connector$/i.test(label)) {
    const agent = event.agentName?.trim();
    if (agent) return agent;
    if (event.actorType === "admin") return "Admin";
    if (event.actorType === "connector") return "Connector";
    return "Manager";
  }
  if (/^admin$/i.test(label)) return "Admin";
  if (/^manager$/i.test(label)) return "Manager";
  return label;
}

export type ActivityContext = {
  /** Manager id → display name, gathered from the item and its events. */
  managerNames: Record<number, string>;
};

/** Names we can resolve without an API change: the item's assignee/current manager and manager actors. */
export function activityContextFromDetail(detail: {
  item: Pick<MaintenanceItemJson, "assignedManagerId" | "assigneeName" | "currentManagerId" | "currentManagerName">;
  events: MaintenanceEventJson[];
}): ActivityContext {
  const managerNames: Record<number, string> = {};
  const { item } = detail;
  if (item.currentManagerId !== null && item.currentManagerName) managerNames[item.currentManagerId] = item.currentManagerName;
  if (item.assignedManagerId !== null && item.assigneeName) managerNames[item.assignedManagerId] = item.assigneeName;
  for (const event of detail.events) {
    if (event.actorType === "manager" && event.actorManagerId !== null && !(event.actorManagerId in managerNames)) {
      const name = activityActorName(event);
      if (name && name !== "Manager") managerNames[event.actorManagerId] = name;
    }
  }
  return { managerNames };
}

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || value === "";
}

function managerName(value: unknown, ctx: ActivityContext | undefined): string | null {
  const id = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : null;
  if (id === null) return null;
  return ctx?.managerNames[id] ?? null;
}

function formatMoney(value: unknown): string {
  if (isEmpty(value)) return "None";
  const cents = typeof value === "number" ? value : Number(value);
  return Number.isFinite(cents) ? formatUsdFromCents(cents) : "None";
}

function formatFieldValue(field: string, value: unknown, ctx: ActivityContext | undefined): string {
  if (MONEY_FIELDS.has(field)) return formatMoney(value);
  if (field === "assignedManagerId") {
    if (isEmpty(value)) return "Unassigned";
    return managerName(value, ctx) ?? "Assigned";
  }
  if (isEmpty(value)) return "None";
  if (field === "category") return maintenanceCategoryLabel(String(value));
  if (field === "priority") return maintenancePriorityLabel(value);
  if (field === "status") return maintenanceStatusLabel(value);
  if (field === "rentalImpact") return RENTAL_IMPACT_LABELS[String(value)] ?? humanizeToken(String(value));
  if (field === "ownerApprovalStatus" || field === "approvalStatus") {
    return OWNER_APPROVAL_LABELS[value as OwnerApprovalStatus] ?? humanizeToken(String(value));
  }
  if (field === "ownerStepOverride") {
    return value === "owner_step_overridden" ? "Owner step overridden" : String(value);
  }
  if (TIMESTAMP_FIELDS.has(field)) return formatEastern(String(value));
  if (field === "odometerMi") {
    const miles = Number(value);
    return Number.isFinite(miles) ? `${miles.toLocaleString("en-US")} mi` : String(value);
  }
  return String(value);
}

function pairOf(value: unknown): [unknown, unknown] | null {
  return Array.isArray(value) && value.length >= 2 ? [value[0], value[1]] : null;
}

function changeText(field: string, pair: [unknown, unknown], ctx: ActivityContext | undefined): string | null {
  const [from, to] = pair;
  if (field === "assignedManagerId") {
    const fromName = managerName(from, ctx);
    const toName = managerName(to, ctx);
    if (isEmpty(to)) return fromName ? `Assigned manager: ${fromName} → Unassigned` : "Manager unassigned";
    if (isEmpty(from)) return toName ? `Assigned manager: ${toName}` : "Manager assigned";
    if (fromName && toName) return `Assigned manager: ${fromName} → ${toName}`;
    return toName ? `Assigned manager: ${toName}` : "Manager reassigned";
  }
  const label = activityFieldLabel(field);
  const before = formatFieldValue(field, from, ctx);
  const after = formatFieldValue(field, to, ctx);
  if (before === after) return null;
  if (isEmpty(from)) return `${label}: ${after}`;
  return `${label}: ${before} → ${after}`;
}

const LINK_TYPE_LABELS: Record<string, string> = {
  expense: "expense",
  expense_request_entry: "expense request",
  manager_reimbursement: "reimbursement",
};

const DOCUMENT_KIND_LABELS: Record<string, string> = {
  quote: "quote",
  invoice: "invoice",
  receipt: "receipt",
  other: "document",
};

function linkChange(event: MaintenanceEventJson, field: string): string | null {
  const pair = pairOf(event.changes?.[field]);
  if (!pair || isEmpty(pair[1])) return null;
  return String(pair[1]);
}

export function activityVerb(event: MaintenanceEventJson): string {
  const action: MaintenanceAction | string = event.action;
  switch (action) {
    case "create":
      return "Created item";
    case "update":
      if (event.changes && "ownerStepOverrideReason" in event.changes) return "Owner step overridden";
      if (event.changes && "ownerApprovalStatus" in event.changes) return "Owner approval updated";
      if (event.changes && "approvalStatus" in event.changes) return "Estimate approval updated";
      return "Updated item";
    case "status":
      return "Status updated";
    case "assign":
      return "Assignment updated";
    case "note":
      return "Added note";
    case "link":
      return linkChange(event, "documentKind") ? "Attached document" : "Linked record";
    case "unlink":
      return linkChange(event, "documentKind") ? "Removed document" : "Unlinked record";
    case "reopen":
      return "Reopened item";
    default:
      return humanizeToken(String(action));
  }
}

export type FormattedActivity = {
  id: number;
  when: string;
  actor: string;
  verb: string;
  details: string[];
  note: string | null;
};

const CREATE_SUMMARY_FIELDS = ["priority", "category", "assignedManagerId", "vendor", "estimateCents", "dueDate"] as const;

export function formatActivityEvent(event: MaintenanceEventJson, ctx?: ActivityContext): FormattedActivity {
  const details: string[] = [];
  const changes = event.changes ?? {};

  if (event.action === "create") {
    if (event.toStatus) details.push(maintenanceStatusLabel(event.toStatus));
    for (const field of CREATE_SUMMARY_FIELDS) {
      const pair = pairOf(changes[field]);
      if (!pair || isEmpty(pair[1])) continue;
      if (field === "assignedManagerId") {
        details.push(`Assigned to ${managerName(pair[1], ctx) ?? "manager"}`);
        continue;
      }
      if (field === "priority" || field === "category") {
        details.push(formatFieldValue(field, pair[1], ctx));
        continue;
      }
      details.push(`${activityFieldLabel(field)}: ${formatFieldValue(field, pair[1], ctx)}`);
    }
  } else {
    if ((event.action === "status" || event.action === "reopen") && event.toStatus) {
      details.push(
        event.fromStatus
          ? `Status: ${maintenanceStatusLabel(event.fromStatus)} → ${maintenanceStatusLabel(event.toStatus)}`
          : `Status: ${maintenanceStatusLabel(event.toStatus)}`
      );
    }
    if (event.action === "link" || event.action === "unlink") {
      const linkType = linkChange(event, "linkType");
      const kind = linkChange(event, "documentKind");
      const what = kind ? DOCUMENT_KIND_LABELS[kind] ?? humanizeToken(kind).toLowerCase() : linkType ? LINK_TYPE_LABELS[linkType] ?? humanizeToken(linkType).toLowerCase() : "record";
      details.push(event.linkId !== null ? `${humanizeToken(what)} #${event.linkId}` : humanizeToken(what));
    }
    for (const [field, raw] of Object.entries(changes)) {
      if (field === "linkType" || field === "documentKind" || field === "ownerStepOverride") continue;
      const pair = pairOf(raw);
      if (!pair) continue;
      if (field === "status" && (event.action === "status" || event.action === "reopen")) continue;
      const text = changeText(field, pair, ctx);
      if (text) details.push(text);
    }
  }

  return {
    id: event.id,
    when: formatEastern(event.at),
    actor: activityActorName(event),
    verb: activityVerb(event),
    details,
    note: event.action === "note" ? event.noteText : null,
  };
}

/** One plain-English line, e.g. "Helm · Created item · Assigned · P1 · Inspection & Registration". */
export function formatActivityLine(event: MaintenanceEventJson, ctx?: ActivityContext): string {
  const formatted = formatActivityEvent(event, ctx);
  const parts = [formatted.actor, formatted.verb, ...formatted.details];
  if (formatted.note) parts.push(formatted.note);
  return parts.join(" · ");
}
