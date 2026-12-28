/**
 * Shared by the admin owner-payout route (money-routes.ts) and the team payout-token route
 * (team-owner-payouts.ts), so the two cannot drift: same anchor car, same ledger-start rule.
 */
import type { CarRow } from "./db";
import type { D1Prepared, PortalD1 } from "./d1";
import { beforeLedgerStartMessage, carLedgerStart } from "./ledger-start";
import type { FieldErrors, PayoutWrite } from "./validate";

/**
 * A new owner-level payout is stored on the owner's lowest-id car when one exists.
 * After migration 0049 car_id is nullable; the write log still needs a car, so a payout
 * still requires the owner to have a car. The row belongs to payouts.owner_id either way.
 */
export function payoutAnchorCar(cars: CarRow[]): CarRow {
  return cars.reduce((low, car) => (Number(car.id) < Number(low.id) ? car : low));
}

/** True once migration 0049 has made payouts.car_id nullable. */
export async function payoutsCarIdIsNullable(db: PortalD1): Promise<boolean> {
  try {
    const row = await db
      .prepare(`SELECT "notnull" AS required FROM pragma_table_info('payouts') WHERE name = 'car_id'`)
      .first<{ required: number }>();
    return row !== null && Number(row.required) === 0;
  } catch {
    return false;
  }
}

/** Detach owner-tagged payouts from a car that is about to be removed (0049). */
export function detachOwnerPayoutsStatement(db: PortalD1, carId: number): D1Prepared {
  return db.prepare(`UPDATE payouts SET car_id = NULL WHERE car_id = ? AND owner_id IS NOT NULL`).bind(carId);
}

/** A payout dated before every car's ledger start would never count. Returns the field errors, or null. */
export async function payoutLedgerStartErrors(
  db: PortalD1,
  cars: CarRow[],
  payout: Pick<PayoutWrite, "periodMonth" | "paidDate">
): Promise<FieldErrors | null> {
  const starts = await Promise.all(cars.map((car) => carLedgerStart(db, Number(car.id))));
  const earliest = starts.reduce((low, value) => (value < low ? value : low));
  const fields: FieldErrors = {};
  if (payout.periodMonth < earliest.slice(0, 7)) fields.periodMonth = beforeLedgerStartMessage(earliest);
  if (payout.paidDate < earliest) fields.paidDate = beforeLedgerStartMessage(earliest);
  return Object.keys(fields).length > 0 ? fields : null;
}
