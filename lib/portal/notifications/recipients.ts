/**
 * Recipient resolution for portal notifications. Every recipient is a login email already on
 * file in D1 (owners.email). Managers are reached through managers.account_id -> owners.email.
 * Admins are owners with is_admin = 1, plus any existing owners row whose email is listed in
 * ADMIN_EMAILS (the same effective-admin rule as login).
 */
import type { PortalD1 } from "../d1";
import { adminEmailSet } from "../db";
import { normalizeLoginEmail } from "../email";
import type { PortalEnv } from "../env";
import { maintenanceCarLabel } from "../maintenance";

export type NotificationRecipient = {
  email: string;
  name: string | null;
  role: "owner" | "manager" | "admin";
};

export type MaintenanceNotificationContext = {
  itemId: number;
  carId: number;
  carLabel: string;
  title: string;
  description: string | null;
  estimateCents: number | null;
  owner: NotificationRecipient | null;
  ownerId: number;
  assignedManager: NotificationRecipient | null;
};

type ContextRow = {
  item_id: number;
  car_id: number;
  title: string;
  description: string | null;
  estimate_cents: number | null;
  assigned_manager_id: number | null;
  year: number;
  make: string;
  model: string;
  license_plate: string;
  owner_id: number;
  owner_name: string | null;
  owner_email: string | null;
};

function recipient(email: unknown, name: unknown, role: NotificationRecipient["role"]): NotificationRecipient | null {
  const normalized = normalizeLoginEmail(email);
  if (!normalized) return null;
  return { email: normalized, name: typeof name === "string" && name.trim() ? name.trim() : null, role };
}

export async function loadMaintenanceNotificationContext(
  db: PortalD1,
  itemId: number
): Promise<MaintenanceNotificationContext | null> {
  const row = await db
    .prepare(
      "SELECT i.id AS item_id, i.car_id, i.title, i.description, i.estimate_cents, i.assigned_manager_id, " +
        "c.year, c.make, c.model, c.license_plate, c.owner_id, o.name AS owner_name, o.email AS owner_email " +
        "FROM maintenance_items i JOIN cars c ON c.id = i.car_id JOIN owners o ON o.id = c.owner_id WHERE i.id = ?"
    )
    .bind(itemId)
    .first<ContextRow>();
  if (!row) return null;

  let assignedManager: NotificationRecipient | null = null;
  if (row.assigned_manager_id !== null && row.assigned_manager_id !== undefined) {
    const mgr = await db
      .prepare(
        "SELECT o.email AS email, o.name AS name FROM managers m JOIN owners o ON o.id = m.account_id WHERE m.id = ?"
      )
      .bind(Number(row.assigned_manager_id))
      .first<{ email: string | null; name: string | null }>();
    assignedManager = mgr ? recipient(mgr.email, mgr.name, "manager") : null;
  }

  return {
    itemId: Number(row.item_id),
    carId: Number(row.car_id),
    carLabel: maintenanceCarLabel({
      year: Number(row.year),
      make: row.make,
      model: row.model,
      licensePlate: row.license_plate,
    }),
    title: row.title,
    description: row.description,
    estimateCents: row.estimate_cents === null ? null : Number(row.estimate_cents),
    owner: recipient(row.owner_email, row.owner_name, "owner"),
    ownerId: Number(row.owner_id),
    assignedManager,
  };
}

export async function loadAdminRecipients(db: PortalD1, env: PortalEnv | null | undefined): Promise<NotificationRecipient[]> {
  const result = await db.prepare("SELECT id, name, email, is_admin FROM owners").all<{
    id: number;
    name: string | null;
    email: string;
    is_admin: number;
  }>();
  const extra = env ? adminEmailSet(env) : new Set<string>();
  const out: NotificationRecipient[] = [];
  for (const row of result.results ?? []) {
    const email = normalizeLoginEmail(row.email);
    if (!email) continue;
    if (Number(row.is_admin) === 1 || extra.has(email)) {
      const r = recipient(email, row.name, "admin");
      if (r) out.push(r);
    }
  }
  return out;
}

/** De-duplicate by email, keeping the first occurrence. */
export function dedupeRecipients(list: Array<NotificationRecipient | null | undefined>): NotificationRecipient[] {
  const seen = new Set<string>();
  const out: NotificationRecipient[] = [];
  for (const r of list) {
    if (!r || seen.has(r.email)) continue;
    seen.add(r.email);
    out.push(r);
  }
  return out;
}
