/**
 * Maintenance approval notification triggers (Generalized Email Notifications).
 *
 *   maintenance.owner_approval_requested -> the car's owner
 *   maintenance.owner_declined           -> the item's assigned manager (if any) + admin user(s)
 *   maintenance.paid_ready_for_service   -> the item's assigned manager
 *
 * Every entry point is fault-tolerant: it never throws, so the maintenance HTTP request that
 * triggered it always returns its normal response.
 */
import type { PortalD1 } from "../d1";
import type { PortalEnv } from "../env";
import { dispatchNotification, safelyNotify, type DispatchSummary } from "./dispatch";
import { loadAdminRecipients, loadMaintenanceNotificationContext } from "./recipients";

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
