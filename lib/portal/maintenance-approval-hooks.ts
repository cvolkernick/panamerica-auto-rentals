/**
 * V2 extension hooks for the Owner Maintenance Approval Workflow.
 *
 * V1 intentionally ships with NO payment links or automated billing: owner approval routes
 * the item to the admin pending-payment queue for manual handling. V2 payment-link generation
 * can register a handler via setOwnerMaintenanceApprovedHook without changing the approval
 * state machine.
 */

export type OwnerMaintenanceApprovedContext = {
  itemId: number;
  carId: number;
  ownerId: number;
  title: string;
  vendor: string | null;
  estimateCents: number;
  thresholdCents: number;
  approvedAt: string;
};

export type OwnerMaintenanceApprovedHook = (
  ctx: OwnerMaintenanceApprovedContext
) => void | Promise<void>;

const NOOP_HOOK: OwnerMaintenanceApprovedHook = () => {
  // V1 no-op: manual admin payment confirmation handles the handoff.
};

let activeHook: OwnerMaintenanceApprovedHook = NOOP_HOOK;

/** Register a custom hook implementation (for V2 payment links or tests). */
export function setOwnerMaintenanceApprovedHook(hook: OwnerMaintenanceApprovedHook): void {
  activeHook = hook;
}

/** Restore the default V1 no-op hook. */
export function resetOwnerMaintenanceApprovedHook(): void {
  activeHook = NOOP_HOOK;
}

/** Invoked right after an owner approves a maintenance estimate above threshold. */
export async function onOwnerMaintenanceApproved(
  ctx: OwnerMaintenanceApprovedContext
): Promise<void> {
  await activeHook(ctx);
}
