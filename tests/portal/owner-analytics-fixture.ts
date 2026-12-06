import type { MemoryD1 } from "./memory-d1";
import { createMemoryD1 } from "./memory-d1";
import type { PortalEnv } from "../../lib/portal/env";
import { openSegment, ownerChangeStatements, runBatch } from "../../lib/portal/car-history";

// Synthetic data only: made-up names, plates, VINs, reservation ids and amounts.

export const OWNER_A = "owner.a@example.test";
export const OWNER_B = "owner.b@example.test";
export const OWNER_C = "owner.c@example.test"; // a third owner, empty
export const ADMIN = "panamerica.cars@gmail.com"; // the seeded admin row (id 1) that also owns a car
export const DUAL = "dual.role@example.test"; // owns a car AND is a manager account
export const MGR_ONLY = "manager.only@example.test"; // manager account, no cars

/** Strings that must never appear in another owner's responses. */
export const SENTINELS = {
  A: [
    "SENTINEL-A-PLATE-1",
    "SENTINEL-A-PLATE-2",
    "SENTINEL-A-VIN-000001",
    "SENTINEL-A-NOTE-OIL",
    "SENTINEL-A-TRIP-1",
    "SENTINEL-A-RECEIPT.pdf",
    "SENTINEL-A-PAYNOTE",
    "Sentinel Owner A Name",
    OWNER_A,
  ],
  B: [
    "SENTINEL-B-PLATE-1",
    "SENTINEL-B-VIN-000001",
    "SENTINEL-B-NOTE-BRAKES",
    "SENTINEL-B-TRIP-1",
    "SENTINEL-B-RECEIPT.pdf",
    "SENTINEL-B-PAYNOTE",
    "Sentinel Owner B Name",
    OWNER_B,
  ],
  MANAGER: ["SENTINEL-MGR-NAME"],
};

export type Fixture = {
  env: PortalEnv;
  db: MemoryD1;
  ids: {
    adminId: number;
    a: number;
    b: number;
    c: number;
    dual: number;
    mgrOnly: number;
    carA1: number;
    carA2: number;
    carB1: number;
    carAdmin: number;
    carDual: number;
    fileA: number;
    fileB: number;
  };
};

type Db = MemoryD1;

async function run(db: Db, sql: string, ...binds: unknown[]): Promise<number> {
  const result = await db.prepare(sql).bind(...binds).run();
  return Number(result.meta.last_row_id);
}

export async function addOwner(db: Db, name: string, email: string, isAdmin = 0): Promise<number> {
  return run(db, `INSERT INTO owners (name, email, is_admin) VALUES (?, ?, ?)`, name, email, isAdmin);
}

export async function addCar(
  db: Db,
  ownerId: number,
  n: string,
  plate: string,
  vin: string,
  ledgerStart: string | null = null
): Promise<number> {
  return run(
    db,
    `INSERT INTO cars (owner_id, year, make, model, color, license_plate, vin, ledger_start_date)
     VALUES (?, 2024, 'Testmake', ?, 'White', ?, ?, ?)`,
    ownerId,
    `Model${n}`,
    plate,
    vin,
    ledgerStart
  );
}

export type TripSeed = {
  platform?: string;
  id: string;
  start: string;
  end: string | null;
  status?: string;
  income?: number;
  payout: number;
  tax?: number | null;
  delivery?: number | null;
};

export async function addTrip(db: Db, carId: number, t: TripSeed): Promise<number> {
  return run(
    db,
    `INSERT INTO trips (car_id, platform, external_trip_id, start_at, end_at, start_date, end_date, status,
                        counts_as_income, gross_cents, platform_fees_cents, payout_cents, tax_cents, delivery_cents)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    carId,
    t.platform ?? "turo",
    t.id,
    `${t.start} 10:00 AM`,
    t.end ? `${t.end} 3:30 PM` : null,
    t.start,
    t.end,
    t.status ?? "Completed",
    t.income === undefined ? 1 : t.income,
    t.payout,
    null,
    t.payout,
    t.tax ?? null,
    t.delivery ?? null
  );
}

export async function addExpense(
  db: Db,
  carId: number,
  by: number,
  date: string,
  category: string,
  cents: number,
  note: string | null,
  fileId: number | null = null
): Promise<number> {
  return run(
    db,
    `INSERT INTO expenses (car_id, entry_date, category, amount_cents, note, created_by, file_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    carId,
    date,
    category,
    cents,
    note,
    by,
    fileId
  );
}

let fileCounter = 0;
export async function addFile(db: Db, by: number, name: string): Promise<number> {
  fileCounter += 1;
  const key = `receipts/synthetic-${String(fileCounter).padStart(6, "0")}`;
  return run(
    db,
    `INSERT INTO expense_files (r2_key, name, content_type, size_bytes, sha256, uploaded_by) VALUES (?, ?, 'application/pdf', 1234, ?, ?)`,
    key,
    name,
    "a".repeat(63) + String(fileCounter % 10),
    by
  );
}

export async function addPayout(
  db: Db,
  carId: number,
  by: number,
  period: string,
  paid: string,
  cents: number,
  note: string | null
): Promise<number> {
  return run(
    db,
    `INSERT INTO payouts (car_id, period_month, paid_date, amount_cents, note, created_by) VALUES (?, ?, ?, ?, ?, ?)`,
    carId,
    period,
    paid,
    cents,
    note,
    by
  );
}

export async function addManager(db: Db, name: string, accountId: number | null, byId: number): Promise<number> {
  const id = await run(db, `INSERT INTO managers (name, created_by, account_id) VALUES (?, ?, ?)`, name, byId, accountId);
  await run(db, `INSERT INTO manager_share_rates (manager_id, share_bps, effective_from, created_by) VALUES (?, 5000, '2026-01-01', ?)`, id, byId);
  return id;
}

/**
 * Two owners with overlapping data, an admin account that owns a car, a dual-role owner and a manager-only account.
 *
 * Owner A, November 2026 (hand-computed expectations are in owner-analytics.test.ts):
 *   car A1: 3 income trips (28,000 + 70,000 + 19,000 income), fee 19,900, expenses 22,000, one receipt
 *   car A2: 1 income trip (50,000), fee 10,000, expenses 3,000
 *   one payout of 20,000 for November
 *   plus rows before the 2026-11-01 ledger start that must never show
 */
export async function seed(options: { skip?: string[] } = {}): Promise<Fixture> {
  const db = createMemoryD1(options);
  const adminId = Number((await db.prepare(`SELECT id FROM owners WHERE email = ?`).bind(ADMIN).first<{ id: number }>())?.id);
  const a = await addOwner(db, "Sentinel Owner A Name", OWNER_A);
  const b = await addOwner(db, "Sentinel Owner B Name", OWNER_B);
  const c = await addOwner(db, "Empty Owner C", OWNER_C);
  const dual = await addOwner(db, "Dual Role", DUAL);
  const mgrOnly = await addOwner(db, "Manager Only", MGR_ONLY);

  const carA1 = await addCar(db, a, "A1", "SENTINEL-A-PLATE-1", "SENTINEL-A-VIN-000001");
  const carA2 = await addCar(db, a, "A2", "SENTINEL-A-PLATE-2", "SENTINEL-A-VIN-000002");
  const carB1 = await addCar(db, b, "B1", "SENTINEL-B-PLATE-1", "SENTINEL-B-VIN-000001");
  const carAdmin = await addCar(db, adminId, "ADM", "ADMIN-PLATE-1", "ADMIN-VIN-0000001");
  const carDual = await addCar(db, dual, "DUAL", "DUAL-PLATE-1", "DUAL-VIN-00000001");

  // Owner A, car A1
  await addTrip(db, carA1, { id: "SENTINEL-A-TRIP-1", start: "2026-11-03", end: "2026-11-05", payout: 30000, delivery: 2000 });
  await addTrip(db, carA1, { id: "A-TRIP-2", start: "2026-11-10", end: "2026-11-17", payout: 70000, delivery: 0 });
  await addTrip(db, carA1, { platform: "wheelbase", id: "A-TRIP-3", start: "2026-11-20", end: "2026-11-22", status: "Returned", payout: 20000, tax: 1000 });
  await addTrip(db, carA1, { id: "A-TRIP-4", start: "2026-11-25", end: "2026-11-27", status: "Guest cancellation", income: 0, payout: 0 });
  await addTrip(db, carA1, { id: "A-TRIP-5", start: "2026-12-10", end: "2026-12-12", status: "Booked", income: 0, payout: 0 });
  await addTrip(db, carA1, { id: "A-TRIP-PRE", start: "2026-10-20", end: "2026-10-22", payout: 99900 }); // before ledger start
  const fileA = await addFile(db, a, "SENTINEL-A-RECEIPT.pdf");
  await addExpense(db, carA1, a, "2026-11-04", "maintenance", 5000, "SENTINEL-A-NOTE-OIL");
  await addExpense(db, carA1, a, "2026-11-12", "fuel", 4000, "Fuel stop");
  await addExpense(db, carA1, a, "2026-11-15", "insurance", 12000, null, fileA);
  await addExpense(db, carA1, a, "2026-11-28", "commission", 1000, "legacy manual fee");
  await addExpense(db, carA1, a, "2026-10-30", "maintenance", 7777, "before ledger start");
  // Owner A, car A2
  await addTrip(db, carA2, { id: "A-TRIP-6", start: "2026-11-01", end: "2026-11-04", payout: 50000 });
  await addExpense(db, carA2, a, "2026-11-08", "cleaning", 3000, "Interior clean");
  await addPayout(db, carA1, a, "2026-11", "2026-12-05", 20000, "SENTINEL-A-PAYNOTE");

  // Owner B
  const fileB = await addFile(db, b, "SENTINEL-B-RECEIPT.pdf");
  await addTrip(db, carB1, { id: "SENTINEL-B-TRIP-1", start: "2026-11-02", end: "2026-11-09", payout: 88800, delivery: 1800 });
  await addTrip(db, carB1, { platform: "wheelbase", id: "B-TRIP-2", start: "2026-11-15", end: "2026-11-18", status: "Returned", payout: 40400 });
  await addExpense(db, carB1, b, "2026-11-06", "maintenance", 9100, "SENTINEL-B-NOTE-BRAKES", fileB);
  await addPayout(db, carB1, b, "2026-11", "2026-12-04", 33300, "SENTINEL-B-PAYNOTE");

  // Admin account and dual-role account own cars with their own data
  await addTrip(db, carAdmin, { id: "ADM-TRIP-1", start: "2026-11-05", end: "2026-11-07", payout: 12300 });
  await addTrip(db, carDual, { id: "DUAL-TRIP-1", start: "2026-11-05", end: "2026-11-08", payout: 14400 });

  // A manager row links a share to each of A's and B's cars (internal deal data that must never leak)
  const mgrId = await addManager(db, "SENTINEL-MGR-NAME", mgrOnly, adminId);
  await run(db, `INSERT INTO car_manager_assignments (car_id, manager_id, start_date, created_by) VALUES (?, ?, '2026-11-01', ?)`, carA1, mgrId, adminId);
  await run(db, `INSERT INTO car_manager_assignments (car_id, manager_id, start_date, created_by) VALUES (?, ?, '2026-11-01', ?)`, carB1, mgrId, adminId);
  const dualMgr = await addManager(db, "Dual Manager Row", dual, adminId);
  void dualMgr;

  const env: PortalEnv = { DB: db, PORTAL_DEV_AUTH: "1", PORTAL_DEV_EMAIL: OWNER_A };
  return {
    env,
    db,
    ids: { adminId, a, b, c, dual, mgrOnly, carA1, carA2, carB1, carAdmin, carDual, fileA, fileB },
  };
}

export function as(fixture: Fixture, email: string): PortalEnv {
  return { ...fixture.env, PORTAL_DEV_EMAIL: email };
}

/**
 * Seed a car's owner change for tests: history close/open plus cars.owner_id and owner_since, in one batch
 * (the cars trigger refuses an owner_id change without the history row). Production writes go through
 * transfer-owner only; the admin PATCH refuses owner changes.
 */
export async function moveCarOwner(db: Db, carId: number, newOwnerId: number, date: string, actorId = 1): Promise<void> {
  const segment = await openSegment(db, carId);
  const history = segment && segment !== "missing_table" ? ownerChangeStatements(db, { segment, newOwnerId, date, actorId, reason: "test" }) : [];
  await runBatch(db, [...history, db.prepare(`UPDATE cars SET owner_id = ?, owner_since = ? WHERE id = ?`).bind(newOwnerId, date, carId)]);
}
