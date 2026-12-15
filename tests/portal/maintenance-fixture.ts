import type { PortalD1 } from "../../lib/portal/d1";
import type { PortalEnv } from "../../lib/portal/env";
import { createMemoryD1, type MemoryD1 } from "./memory-d1";

export const ADMIN_EMAIL = "panamerica.cars@gmail.com";

export function portalEnv(db: PortalD1, email: string | null): PortalEnv {
  if (!email) return { DB: db };
  return { DB: db, PORTAL_DEV_AUTH: "1", PORTAL_DEV_EMAIL: email };
}

export function adminEnv(db: PortalD1 = createMemoryD1()): PortalEnv {
  return portalEnv(db, ADMIN_EMAIL);
}

export async function seedCar(db: MemoryD1, plate: string, vin: string, ownerId = 1): Promise<number> {
  const result = await db
    .prepare(
      `INSERT INTO cars (owner_id, year, make, model, color, license_plate, vin)
       VALUES (?, 2024, 'Tesla', 'Model 3', 'White', ?, ?)`
    )
    .bind(ownerId, plate, vin)
    .run();
  return Number(result.meta.last_row_id);
}

export async function seedOwner(db: MemoryD1, name: string, email: string, admin = 0): Promise<number> {
  const result = await db
    .prepare(`INSERT INTO owners (name, email, is_admin) VALUES (?, ?, ?)`)
    .bind(name, email, admin)
    .run();
  return Number(result.meta.last_row_id);
}

export async function seedManager(db: MemoryD1, name: string, email: string): Promise<{ id: number; accountId: number }> {
  const accountId = await seedOwner(db, name, email, 0);
  const result = await db
    .prepare(`INSERT INTO managers (name, account_id, created_by) VALUES (?, ?, 1)`)
    .bind(name, accountId)
    .run();
  const id = Number(result.meta.last_row_id);
  await db
    .prepare(
      `INSERT INTO manager_share_rates (manager_id, share_bps, effective_from, created_by) VALUES (?, 1000, '2026-01-01', 1)`
    )
    .bind(id)
    .run();
  return { id, accountId };
}

export async function assignManager(db: MemoryD1, carId: number, managerId: number, start = "2026-01-01"): Promise<void> {
  await db
    .prepare(
      `INSERT INTO car_manager_assignments (car_id, manager_id, start_date, created_by) VALUES (?, ?, ?, 1)`
    )
    .bind(carId, managerId, start)
    .run();
}

export async function moneyCounts(db: MemoryD1): Promise<Record<string, number>> {
  const tables = [
    "expenses",
    "expense_requests",
    "expense_request_entries",
    "expense_files",
    "manager_reimbursements",
    "manager_payouts",
    "payouts",
    "trips",
    "car_ledger",
  ];
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
    counts[table] = Number(row?.n);
  }
  return counts;
}
