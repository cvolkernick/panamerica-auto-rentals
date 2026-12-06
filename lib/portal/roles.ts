import type { PortalD1 } from "./d1";
import { findManagerRole } from "./managers";
import { ownerCarWindows } from "./owner-car-windows";
import { hasGrantedOwnerRole, ownerRoleFrom } from "./owner-role";
import type { OwnerJson, SessionRoles } from "./types";

/**
 * Roles for one login account (docs/manager-role.md):
 * - admin: the effective is_admin flag, unchanged by any manager link.
 * - manager: a managers row has account_id = this account.
 * - owner: the account has at least one car window (a car it owns now, or owned before: past owners keep
 *   read-only access to their own window, car history 0022), an admin granted the owner role (owners.owner_role,
 *   migration 0010), or it is not a manager (an owner account that has no cars yet keeps today's
 *   owner view).
 */
export async function accountRoles(db: PortalD1, owner: OwnerJson): Promise<SessionRoles> {
  const [manager, cars, granted] = await Promise.all([
    findManagerRole(db, owner.id),
    ownerCarWindows(db, owner.id),
    hasGrantedOwnerRole(db, owner.id),
  ]);
  const ownsCars = cars.length > 0;
  return {
    roles: {
      admin: owner.isAdmin,
      owner: ownerRoleFrom({ ownsCars, granted, manager: manager !== null }),
      manager: manager !== null,
    },
    managerId: manager ? Number(manager.id) : null,
  };
}
