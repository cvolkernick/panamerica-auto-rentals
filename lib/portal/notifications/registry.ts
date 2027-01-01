/**
 * Typed notification event + template registry.
 *
 * Each event type maps to a payload type and a template that renders subject/text/html.
 * To add a new portal event later: add its payload to NotificationEvents (module augmentation
 * works for events defined outside this file), then call registerNotificationTemplate(event, tpl).
 */

export type RenderedEmail = {
  subject: string;
  text: string;
  html: string;
};

export type NotificationTemplate<P> = {
  render(payload: P): RenderedEmail;
};

/** Built-in events. Extend by declaration merging from another module if desired. */
export interface NotificationEvents {
  "maintenance.owner_approval_requested": MaintenanceOwnerApprovalRequestedPayload;
  "maintenance.owner_declined": MaintenanceOwnerDeclinedPayload;
  "maintenance.paid_ready_for_service": MaintenancePaidReadyPayload;
  "maintenance.admin_approval_requested": MaintenanceAdminApprovalRequestedPayload;
  "maintenance.admin_approved_go_ahead": MaintenanceAdminApprovedPayload;
  "maintenance.admin_declined": MaintenanceAdminDeclinedPayload;
  "maintenance.reimbursement_submitted": MaintenanceReimbursementSubmittedPayload;
  "maintenance.reimbursement_decided": MaintenanceReimbursementDecidedPayload;
  "maintenance.unplanned_over_threshold": MaintenanceUnplannedOverThresholdPayload;
}

export type NotificationEventType = keyof NotificationEvents & string;

export type MaintenanceEmailItem = {
  itemId: number;
  carLabel: string;
  title: string;
  description: string | null;
  estimateCents: number | null;
};

export type MaintenanceOwnerApprovalRequestedPayload = MaintenanceEmailItem & {
  ownerName: string | null;
  thresholdCents: number | null;
};

export type MaintenanceOwnerDeclinedPayload = MaintenanceEmailItem & {
  declineReason: string;
};

export type MaintenancePaidReadyPayload = MaintenanceEmailItem;

export type MaintenanceAdminApprovalRequestedPayload = MaintenanceEmailItem & {
  ownerApproved: boolean;
  revision: number;
  ownerStepOverridden?: boolean;
  overrideReason?: string | null;
};

export type MaintenanceAdminApprovedPayload = MaintenanceEmailItem & {
  revision: number;
  expenseAlreadyLinked?: boolean;
};

export type MaintenanceAdminDeclinedPayload = MaintenanceEmailItem & {
  declineReason: string;
  revision: number;
};

export type MaintenanceReimbursementSubmittedPayload = {
  requestId: number;
  carLabel: string;
  title: string;
  amountCents: number;
  managerName: string | null;
  unplannedOverThreshold: boolean;
};

export type MaintenanceReimbursementDecidedPayload = {
  requestId: number;
  carLabel: string;
  title: string;
  amountCents: number;
  decision: "approved" | "declined";
  reason: string | null;
};

export type MaintenanceUnplannedOverThresholdPayload = MaintenanceEmailItem & {
  ownerName: string | null;
  amountCents: number;
};

export const PORTAL_ORIGIN = "https://www.panamericafleet.com";
export const OWNER_APPROVALS_URL = PORTAL_ORIGIN + "/owner/approvals/";
export const ADMIN_MAINTENANCE_URL = PORTAL_ORIGIN + "/admin/maintenance/";
export const ADMIN_EXPENSE_APPROVALS_URL = PORTAL_ORIGIN + "/admin/expense-approvals/";
export const MANAGER_PORTAL_URL = PORTAL_ORIGIN + "/manager/";
export const MANAGER_EXPENSES_URL = PORTAL_ORIGIN + "/manager/expenses/";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatUsd(cents: number | null): string {
  if (cents === null || !Number.isFinite(cents)) return "not set";
  return (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
}

type Line = { label: string; value: string };

function compose(intro: string[], lines: Line[], outro: string[], link: { label: string; url: string }): RenderedEmail {
  const text = [
    ...intro,
    "",
    ...lines.map((l) => l.label + ": " + l.value),
    "",
    link.label + ": " + link.url,
    ...(outro.length ? ["", ...outro] : []),
  ].join("\n");
  const html =
    intro.map((p) => "<p>" + escapeHtml(p) + "</p>").join("") +
    "<ul>" +
    lines.map((l) => "<li><strong>" + escapeHtml(l.label) + ":</strong> " + escapeHtml(l.value) + "</li>").join("") +
    "</ul>" +
    '<p><a href="' + escapeHtml(link.url) + '">' + escapeHtml(link.label) + "</a></p>" +
    outro.map((p) => "<p>" + escapeHtml(p) + "</p>").join("");
  return { subject: "", text, html };
}

function itemLines(p: MaintenanceEmailItem, includeDescription: boolean): Line[] {
  const lines: Line[] = [
    { label: "Car", value: p.carLabel },
    { label: "Item", value: p.title },
  ];
  if (includeDescription && p.description) lines.push({ label: "Description", value: p.description });
  lines.push({ label: "Estimate", value: formatUsd(p.estimateCents) });
  return lines;
}

const templates = new Map<string, NotificationTemplate<unknown>>();

export function registerNotificationTemplate<K extends NotificationEventType>(
  event: K,
  template: NotificationTemplate<NotificationEvents[K]>
): void;
export function registerNotificationTemplate<P>(event: string, template: NotificationTemplate<P>): void;
export function registerNotificationTemplate(event: string, template: NotificationTemplate<unknown>): void {
  templates.set(event, template as NotificationTemplate<unknown>);
}

export function unregisterNotificationTemplate(event: string): void {
  templates.delete(event);
}

export function hasNotificationTemplate(event: string): boolean {
  return templates.has(event);
}

export function renderNotification<K extends NotificationEventType>(
  event: K,
  payload: NotificationEvents[K]
): RenderedEmail | null;
export function renderNotification<P = unknown>(event: string, payload: P): RenderedEmail | null;
export function renderNotification(event: string, payload: unknown): RenderedEmail | null {
  const template = templates.get(event);
  if (!template) return null;
  return template.render(payload);
}

export function registerBuiltInTemplates(): void {
  registerNotificationTemplate("maintenance.owner_approval_requested", {
    render(p) {
      const greeting = p.ownerName ? "Hi " + p.ownerName + "," : "Hi,";
      const rendered = compose(
        [greeting, "A maintenance estimate for your car is waiting for your approval."],
        itemLines(p, true),
        ["You can approve or decline this estimate in your owner portal."],
        { label: "Review pending approvals", url: OWNER_APPROVALS_URL }
      );
      return { ...rendered, subject: "Approval needed: " + p.title + " for " + p.carLabel };
    },
  });

  registerNotificationTemplate("maintenance.owner_declined", {
    render(p) {
      const rendered = compose(
        ["The owner declined a maintenance estimate."],
        [...itemLines(p, false), { label: "Decline reason", value: p.declineReason }],
        ["The item stays with the manager until a revised estimate is entered."],
        { label: "Open maintenance", url: ADMIN_MAINTENANCE_URL }
      );
      return { ...rendered, subject: "Owner declined: " + p.title + " for " + p.carLabel };
    },
  });

  registerNotificationTemplate("maintenance.paid_ready_for_service", {
    render(p) {
      const rendered = compose(
        ["Payment is cleared for this maintenance item. It is approved and ready for service."],
        itemLines(p, false),
        ["You can continue the normal maintenance workflow for this item."],
        { label: "Open the manager portal", url: MANAGER_PORTAL_URL }
      );
      return { ...rendered, subject: "Paid & ready for service: " + p.title + " for " + p.carLabel };
    },
  });

  registerNotificationTemplate("maintenance.admin_approval_requested", {
    render(p) {
      const intro = p.ownerStepOverridden
        ? ["An admin overrode the owner approval step for this maintenance estimate. It now needs admin approval before work begins."]
        : p.ownerApproved
          ? ["The owner approved this maintenance estimate. It now needs admin approval before work begins."]
          : ["A maintenance estimate ($300 or less) was submitted and needs admin approval before work begins."];
      const lines = [...itemLines(p, false), { label: "Revision", value: "#" + p.revision }];
      if (p.ownerStepOverridden && p.overrideReason) {
        lines.push({ label: "Override reason", value: p.overrideReason });
      }
      const rendered = compose(
        intro,
        lines,
        ["Approve or decline this estimate from the admin maintenance queue."],
        { label: "Review admin approvals", url: ADMIN_MAINTENANCE_URL }
      );
      return { ...rendered, subject: "Admin approval needed: " + p.title + " for " + p.carLabel };
    },
  });

  registerNotificationTemplate("maintenance.admin_approved_go_ahead", {
    render(p) {
      const rendered = compose(
        ["Admin approved this maintenance estimate. You have the go-ahead to start the work."],
        [...itemLines(p, false), { label: "Revision", value: "#" + p.revision }],
        [
          p.expenseAlreadyLinked
            ? "An expense is already linked to this item. Do not submit a new reimbursement for that linked expense."
            : "When finished, mark the item completed and submit your reimbursement linked to this item.",
        ],
        { label: "Open the manager portal", url: MANAGER_PORTAL_URL }
      );
      return { ...rendered, subject: "Go-ahead approved: " + p.title + " for " + p.carLabel };
    },
  });

  registerNotificationTemplate("maintenance.admin_declined", {
    render(p) {
      const rendered = compose(
        ["Admin declined this maintenance estimate."],
        [
          ...itemLines(p, false),
          { label: "Revision", value: "#" + p.revision },
          { label: "Decline reason", value: p.declineReason },
        ],
        ["Please revise and resubmit the estimate, or cancel the item."],
        { label: "Open the manager portal", url: MANAGER_PORTAL_URL }
      );
      return { ...rendered, subject: "Admin declined: " + p.title + " for " + p.carLabel };
    },
  });

  registerNotificationTemplate("maintenance.reimbursement_submitted", {
    render(p) {
      const intro = p.unplannedOverThreshold
        ? ["Flagged: a manager submitted an unplanned maintenance reimbursement over $300 with no prior approval. The owner has been notified."]
        : ["A manager submitted a maintenance reimbursement request for review."];
      const lines: Line[] = [
        { label: "Car", value: p.carLabel },
        { label: "Item", value: p.title },
        { label: "Amount", value: formatUsd(p.amountCents) },
      ];
      if (p.managerName) lines.push({ label: "Manager", value: p.managerName });
      const rendered = compose(
        intro,
        lines,
        ["Review and decide this reimbursement on the admin expense approvals page."],
        { label: "Open expense approvals", url: ADMIN_EXPENSE_APPROVALS_URL }
      );
      const prefix = p.unplannedOverThreshold ? "Flagged unplanned maintenance reimbursement: " : "Reimbursement submitted: ";
      return { ...rendered, subject: prefix + p.title + " for " + p.carLabel };
    },
  });

  registerNotificationTemplate("maintenance.reimbursement_decided", {
    render(p) {
      const approved = p.decision === "approved";
      const lines: Line[] = [
        { label: "Car", value: p.carLabel },
        { label: "Item", value: p.title },
        { label: "Amount", value: formatUsd(p.amountCents) },
        { label: "Decision", value: approved ? "Approved" : "Declined" },
      ];
      if (!approved && p.reason) lines.push({ label: "Reason", value: p.reason });
      const rendered = compose(
        [approved ? "Your maintenance reimbursement request was approved." : "Your maintenance reimbursement request was declined."],
        lines,
        [],
        { label: "Open manager expenses", url: MANAGER_EXPENSES_URL }
      );
      return {
        ...rendered,
        subject: (approved ? "Reimbursement approved: " : "Reimbursement declined: ") + p.title + " for " + p.carLabel,
      };
    },
  });

  registerNotificationTemplate("maintenance.unplanned_over_threshold", {
    render(p) {
      const greeting = p.ownerName ? "Hi " + p.ownerName + "," : "Hi,";
      const rendered = compose(
        [
          greeting,
          "An unplanned maintenance repair over $300 was submitted for your car without prior estimate approval.",
        ],
        [
          { label: "Car", value: p.carLabel },
          { label: "Repair", value: p.title },
          ...(p.description ? [{ label: "Description", value: p.description }] : []),
          { label: "Amount", value: formatUsd(p.amountCents) },
        ],
        ["It has been flagged for admin review and is visible in your owner portal approvals page."],
        { label: "View in owner portal", url: OWNER_APPROVALS_URL }
      );
      return { ...rendered, subject: "Unplanned repair over $300: " + p.title + " for " + p.carLabel };
    },
  });
}

registerBuiltInTemplates();
