/**
 * Cars an owner may READ on the classic owner routes (A1b, car history 0022): every car with a window from
 * ownerCarWindows(), current or past. A past owner (the car moved to someone else, or was retired) keeps
 * read-only access to their own window; reads through ownerViewDb() are capped to it (carLedgerStart for the
 * start, carViewEnd for the end). Writes never use these: they need a writable window (ownerCarWindow
 * with readOnly false) on a car the owner still holds.
 */
import type { PortalD1 } from "./d1";
import { CAR_COLUMNS, type CarRow } from "./db";
import { ownerCarWindows } from "./owner-car-windows";

export async function listOwnerVisibleCars(db: PortalD1, ownerId: number): Promise<CarRow[]> {
  const ids = [...new Set((await ownerCarWindows(db, ownerId)).map((window) => window.carId))];
  if (ids.length === 0) return [];
  const result = await db
    .prepare(
      `SELECT ${CAR_COLUMNS} FROM cars WHERE id IN (${ids.map(() => "?").join(", ")})
       ORDER BY year DESC, make, model, id`
    )
    .bind(...ids)
    .all<CarRow>();
  return result.results;
}

export async function getOwnerVisibleCar(db: PortalD1, carId: number, ownerId: number): Promise<CarRow | null> {
  const windows = await ownerCarWindows(db, ownerId);
  if (!windows.some((window) => window.carId === carId)) return null;
  return db.prepare(`SELECT ${CAR_COLUMNS} FROM cars WHERE id = ?`).bind(carId).first<CarRow>();
}
