/**
 * Optional purchase price on the signed-in owner's own cars.
 *
 * Writes are `WHERE id = ? AND owner_id = ?`. Another owner's car is not found.
 * ROI uses the per-car statement lifetime net (income − expenses − management
 * fee, payouts not subtracted). A null price stores nothing and returns no ROI.
 * The column is read defensively so a database without migration 0013 still lists cars.
 */
import { ownerCarWindow } from "./owner-car-windows";
import { carJson, getOwnedCar, type CarRow } from "./db";
import { getOwnerVisibleCar, listOwnerVisibleCars } from "./owner-visible-cars";
import type { PortalD1 } from "./d1";
import { currentMonthEastern } from "./ledger";
import { buildCarRoi } from "./roi";
import { carUtilizationFor, lifetimeStatementCarNet } from "./statement-store";
import type { OwnerCarJson } from "./types";

export function isMissingPurchasePriceColumn(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such column:?\s*(\w+\.)?purchase_price_cents/i.test(message);
}

function positiveCents(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const amount = typeof value === "bigint" ? Number(value) : Number(value);
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;
  return amount;
}

/** Null when migration 0013 is not applied yet. */
async function purchasePriceMap(
  db: PortalD1,
  ownerId: number
): Promise<Map<number, number | null> | null> {
  try {
    const result = await db
      .prepare(`SELECT id, purchase_price_cents FROM cars WHERE owner_id = ?`)
      .bind(ownerId)
      .all<{ id: number; purchase_price_cents: number | bigint | null }>();
    const prices = new Map<number, number | null>();
    for (const row of result.results) {
      prices.set(Number(row.id), positiveCents(row.purchase_price_cents));
    }
    return prices;
  } catch (error) {
    if (isMissingPurchasePriceColumn(error)) return null;
    throw error;
  }
}

async function readPurchasePrice(db: PortalD1, carId: number, ownerId: number): Promise<number | null> {
  try {
    const row = await db
      .prepare(`SELECT purchase_price_cents FROM cars WHERE id = ? AND owner_id = ?`)
      .bind(carId, ownerId)
      .first<{ purchase_price_cents: number | bigint | null }>();
    return positiveCents(row?.purchase_price_cents ?? null);
  } catch (error) {
    if (isMissingPurchasePriceColumn(error)) return null;
    throw error;
  }
}

async function toOwnerCar(
  db: PortalD1,
  car: CarRow,
  purchasePriceCents: number | null
): Promise<OwnerCarJson> {
  // Utilization and ROI read through ownerViewDb(), so a past owner's figures stop at their window end.
  const utilization = (await carUtilizationFor(db, Number(car.id), currentMonthEastern())).lifetime;
  const base = { ...carJson(car), utilization };
  if (purchasePriceCents === null) {
    return { ...base, purchasePriceCents: null, roi: null };
  }
  const net = await lifetimeStatementCarNet(db, car, currentMonthEastern());
  return {
    ...base,
    purchasePriceCents,
    roi: buildCarRoi(net.lifetimeNetCents, purchasePriceCents, net.ledgerStartDate),
  };
}

export async function listOwnerCars(db: PortalD1, ownerId: number): Promise<OwnerCarJson[]> {
  // Every car with a window (current or past). The purchase price is the holder's own figure: a past owner
  // of a car someone else now holds never sees it (purchasePriceMap reads only cars still under this owner,
  // which includes a retired car's last owner).
  const [cars, prices] = await Promise.all([listOwnerVisibleCars(db, ownerId), purchasePriceMap(db, ownerId)]);
  return Promise.all(
    cars.map((car) => toOwnerCar(db, car, prices?.get(Number(car.id)) ?? null))
  );
}

export async function ownerCarById(
  db: PortalD1,
  carId: number,
  ownerId: number
): Promise<OwnerCarJson | null> {
  const car = await getOwnerVisibleCar(db, carId, ownerId);
  if (!car) return null;
  return toOwnerCar(db, car, await readPurchasePrice(db, carId, ownerId));
}

export async function setOwnerPurchasePrice(
  db: PortalD1,
  carId: number,
  ownerId: number,
  purchasePriceCents: number | null
): Promise<
  { ok: true; car: OwnerCarJson } | { ok: false; reason: "not_found" | "migration_pending" | "invalid" | "read_only" }
> {
  const existing = await getOwnedCar(db, carId, ownerId);
  if (!existing) return { ok: false, reason: "not_found" };
  // Writes need the owner's open window on an active car (a retired car's last owner is read-only).
  const window = await ownerCarWindow(db, ownerId, carId);
  if (!window || window.readOnly) return { ok: false, reason: "read_only" };
  try {
    await db
      .prepare(
        `UPDATE cars
         SET purchase_price_cents = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = ? AND owner_id = ?`
      )
      .bind(purchasePriceCents, carId, ownerId)
      .run();
  } catch (error) {
    if (isMissingPurchasePriceColumn(error)) return { ok: false, reason: "migration_pending" };
    const message = error instanceof Error ? error.message : String(error);
    if (/CHECK constraint failed/i.test(message)) return { ok: false, reason: "invalid" };
    throw error;
  }
  const car = await ownerCarById(db, carId, ownerId);
  if (!car) return { ok: false, reason: "not_found" };
  if (car.purchasePriceCents !== purchasePriceCents) return { ok: false, reason: "migration_pending" };
  return { ok: true, car };
}
