/**
 * Shared by the admin owner-payout route (money-routes.ts) and the team payout-token route
 * (team-owner-payouts.ts), so the two cannot drift: same anchor car, same ledger-start rule.
 */
import type { CarRow } from "./db";
import type { PortalD1 } from "./d1";
import { beforeLedgerStartMessage, carLedgerStart } from "./ledger-start";
import type { FieldErrors, PayoutWrite } from "./validate";

/** A new owner-level payout is stored on the owner's lowest-id car (payouts.car_id is NOT NULL). */
export function payoutAnchorCar(cars: CarRow[]): CarRow {
  return cars.reduce((low, car) => (Number(car.id) < Number(low.id) ? car : low));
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
