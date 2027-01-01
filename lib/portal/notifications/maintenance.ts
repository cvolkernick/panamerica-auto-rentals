/**
 * Maintenance approval notification triggers (Generalized Email Notifications).
 *
 *   maintenance.owner_approval_requested  -> the car's owner
 *   maintenance.owner_declined            -> the item's assigned manager (if any) + admin user(s)
 *   maintenance.paid_ready_for_service    -> the item's assigned manager (legacy)
 *   maintenance.admin_approval_requested  -> admin user(s)
 *   maintenance.admin_approved_go_ahead   -> the item's assigned manager (or admin user(s) if unassigned)
 *   maintenance.admin_declined            -> the item's assigned manager
 *   maintenance.reimbursement_submitted   -> admin user(s)
 *   maintenance.reimbursement_decided     -> submitting manager
 *   maintenance.unplanned_over_threshold  -> the car's owner
 *
 * Every entry point is fault-tolerant: it never throws, so the maintenance HTTP request that
 * triggered it always returns its normal response.
 */
import type { PortalD1 } from "../d1";
import type { PortalEnv } from "../env";
import { dispatchNotification, safelyNotify, type DispatchSummary } from "./dispatch";
import { loadAdminRecipients, loadMaintenanceNotificationContext, type NotificationRecipient } from "./recipients";

export async function notifyOwnerApprovalRequested(
  db: PortalD1,
  env: PortalEnv | null | undefined,
  itemId: number,
  thresholdCents: number | null = null
): Promise<DispatchSummary | null> {
  let summary: DispatchSummary | null = null;
  await safelyNotify("maintenance.owner_approval_requested", async () => {
    const ctx = await loadMaintenanceNotificationContext(db, itemId);
    if (!ctx) return;
    summary = await dispatchNotification(env, "maintenance.owner_approval_requested", {
      itemId: ctx.itemId,
      carLabel: ctx.carLabel,
      title: ctx.title,
      description: ctx.description,
      estimateCents: ctx.estimateCents,
      ownerName: ctx.owner?.name ?? null,
      thresholdCents,
    }, [ctx.owner]);
  });
  return summary;
}

export async function notifyOwnerDeclined(
  db: PortalD1,
  env: PortalEnv | null | undefined,
  itemId: number,
  declineReason: string
): Promise<DispatchSummary | null> {
  let summary: DispatchSummary | null = null;
  await safelyNotify("maintenance.owner_declined", async () => {
    const ctx = await loadMaintenanceNotificationContext(db, itemId);
    if (!ctx) return;
    const admins = await loadAdminRecipients(db, env);
    summary = await dispatchNotification(env, "maintenance.owner_declined", {
      itemId: ctx.itemId,
      carLabel: ctx.carLabel,
      title: ctx.title,
      description: ctx.description,
      estimateCents: ctx.estimateCents,
      declineReason,
    }, [ctx.assignedManager, ...admins]);
  });
  return summary;
}

export async function notifyPaidReadyForService(
  db: PortalD1,
  env: PortalEnv | null | undefined,
  itemId: number
): Promise<DispatchSummary | null> {
  let summary: DispatchSummary | null = null;
  await safelyNotify("maintenance.paid_ready_for_service", async () => {
    const ctx = await loadMaintenanceNotificationContext(db, itemId);
    if (!ctx) return;
    summary = await dispatchNotification(env, "maintenance.paid_ready_for_service", {
      itemId: ctx.itemId,
      carLabel: ctx.carLabel,
      title: ctx.title,
      description: ctx.description,
      estimateCents: ctx.estimateCents,
    }, [ctx.assignedManager]);
  });
  return summary;
}

export async function notifyAdminApprovalRequested(
  db: PortalD1,
  env: PortalEnv | null | undefined,
  itemId: number,
  opts: {
    ownerApproved: boolean;
    revision: number;
    ownerStepOverridden?: boolean;
    overrideReason?: string | null;
  }
): Promise<DispatchSummary | null> {
  let summary: DispatchSummary | null = null;
  await safelyNotify("maintenance.admin_approval_requested", async () => {
    const ctx = await loadMaintenanceNotificationContext(db, itemId);
    if (!ctx) return;
    const admins = await loadAdminRecipients(db, env);
    summary = await dispatchNotification(env, "maintenance.admin_approval_requested", {
      itemId: ctx.itemId,
      carLabel: ctx.carLabel,
      title: ctx.title,
      description: ctx.description,
      estimateCents: ctx.estimateCents,
      ownerApproved: opts.ownerApproved,
      revision: opts.revision,
      ownerStepOverridden: opts.ownerStepOverridden === true,
      overrideReason: opts.overrideReason ?? null,
    }, admins);
  });
  return summary;
}

export async function notifyAdminApprovedGoAhead(
  db: PortalD1,
  env: PortalEnv | null | undefined,
  itemId: number,
  revision: number
): Promise<DispatchSummary | null> {
  let summary: DispatchSummary | null = null;
  await safelyNotify("maintenance.admin_approved_go_ahead", async () => {
    const ctx = await loadMaintenanceNotificationContext(db, itemId);
    if (!ctx) return;
    const targets: Array<NotificationRecipient | null> = ctx.assignedManager
      ? [ctx.assignedManager]
      : await loadAdminRecipients(db, env);
    const linked = await db
      .prepare(
        `SELECT 1 AS ok FROM maintenance_links
          WHERE item_id = ? AND link_type = 'expense' AND unlinked_at IS NULL
          LIMIT 1`
      )
      .bind(itemId)
      .first<{ ok: number }>();
    summary = await dispatchNotification(env, "maintenance.admin_approved_go_ahead", {
      itemId: ctx.itemId,
      carLabel: ctx.carLabel,
      title: ctx.title,
      description: ctx.description,
      estimateCents: ctx.estimateCents,
      revision,
      expenseAlreadyLinked: linked !== null,
    }, targets);
  });
  return summary;
}

export async function notifyAdminDeclined(
  db: PortalD1,
  env: PortalEnv | null | undefined,
  itemId: number,
  declineReason: string,
  revision: number
): Promise<DispatchSummary | null> {
  let summary: DispatchSummary | null = null;
  await safelyNotify("maintenance.admin_declined", async () => {
    const ctx = await loadMaintenanceNotificationContext(db, itemId);
    if (!ctx) return;
    summary = await dispatchNotification(env, "maintenance.admin_declined", {
      itemId: ctx.itemId,
      carLabel: ctx.carLabel,
      title: ctx.title,
      description: ctx.description,
      estimateCents: ctx.estimateCents,
      declineReason,
      revision,
    }, [ctx.assignedManager]);
  });
  return summary;
}

export async function notifyReimbursementSubmitted(
  db: PortalD1,
  env: PortalEnv | null | undefined,
  payload: {
    requestId: number;
    carLabel: string;
    title: string;
    amountCents: number;
    managerName: string | null;
    unplannedOverThreshold: boolean;
  }
): Promise<DispatchSummary | null> {
  let summary: DispatchSummary | null = null;
  await safelyNotify("maintenance.reimbursement_submitted", async () => {
    const admins = await loadAdminRecipients(db, env);
    summary = await dispatchNotification(env, "maintenance.reimbursement_submitted", payload, admins);
  });
  return summary;
}

export async function notifyReimbursementDecided(
  db: PortalD1,
  env: PortalEnv | null | undefined,
  submittedByAccountId: number,
  payload: {
    requestId: number;
    carLabel: string;
    title: string;
    amountCents: number;
    decision: "approved" | "declined";
    reason: string | null;
  }
): Promise<DispatchSummary | null> {
  let summary: DispatchSummary | null = null;
  await safelyNotify("maintenance.reimbursement_decided", async () => {
    const account = await db
      .prepare("SELECT email, name FROM owners WHERE id = ?")
      .bind(submittedByAccountId)
      .first<{ email: string | null; name: string | null }>();
    if (!account?.email) return;
    summary = await dispatchNotification(env, "maintenance.reimbursement_decided", payload, [
      { email: account.email.trim().toLowerCase(), name: account.name ?? null, role: "manager" },
    ]);
  });
  return summary;
}

export async function notifyUnplannedOverThreshold(
  db: PortalD1,
  env: PortalEnv | null | undefined,
  itemId: number,
  amountCents: number
): Promise<DispatchSummary | null> {
  let summary: DispatchSummary | null = null;
  await safelyNotify("maintenance.unplanned_over_threshold", async () => {
    const ctx = await loadMaintenanceNotificationContext(db, itemId);
    if (!ctx) return;
    summary = await dispatchNotification(env, "maintenance.unplanned_over_threshold", {
      itemId: ctx.itemId,
      carLabel: ctx.carLabel,
      title: ctx.title,
      description: ctx.description,
      estimateCents: ctx.estimateCents,
      ownerName: ctx.owner?.name ?? null,
      amountCents,
    }, [ctx.owner]);
  });
  return summary;
}
