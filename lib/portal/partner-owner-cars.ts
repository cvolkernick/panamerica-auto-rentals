/**
 * The cars each current owner has on the public fleet, for GET /api/public/partners (Chris 2026-12-09 6:42 AM ET via
 * Grok: show each owner's cars under their name on /partners/).
 *
 *   owner -> cars   cars.owner_id = the owner account (the current owner; a transferred car follows its new owner).
 *   active only     cars.status = 'active'. Retired cars (status = 'retired', migration 0022) are left out. On a
 *                   database without cars.status every car counts as active, as in partner-owner-rows.ts.
 *   public only     the portal car is matched to the public fleet catalog (data/fleet.ts) by year + make + model, and
 *                   only cars that /fleet/ renders (fleetPageVehicles(): not hiddenFromFleet) are kept.
 *
 * Output is fleet slugs only. Names and photos come from the public catalog on the page. No ids, plates, VINs or amounts
 * are read.
 */
import { fleetPageVehicles, type FleetVehicle } from "../../data/fleet";
import { publicFleetCarForPortalCar } from "../public/partner-cars";
import type { PortalD1 } from "./d1";

type CarRow = {
  account: number;
  year: number;
  make: string;
  model: string;
};

function missingColumn(error: unknown, column: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return new RegExp("no such column:?\\s*(\\w+\\.)?" + column, "i").test(message);
}

async function queryCars(db: PortalD1): Promise<CarRow[]> {
  const head = "SELECT c.owner_id AS account, c.year AS year, c.make AS make, c.model AS model FROM cars c";
  try {
    return (await db.prepare(head + " WHERE c.status = 'active' LIMIT 2000").all<CarRow>()).results;
  } catch (error) {
    if (!missingColumn(error, "status")) throw error;
    return (await db.prepare(head + " LIMIT 2000").all<CarRow>()).results;
  }
}

/**
 * Map of owner account -> public fleet slugs (fleet-page order). Empty map when the cars table is missing.
 */
export async function loadOwnerPublicFleetCars(
  db: PortalD1,
  catalog: readonly FleetVehicle[] = fleetPageVehicles(),
): Promise<Map<number, string[]>> {
  const bySlugOrder = fleetPageVehicles(catalog).map((vehicle) => vehicle.slug);
  const owned = new Map<number, Set<string>>();
  let rows: CarRow[];
  try {
    rows = await queryCars(db);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such (table|column)/i.test(message)) return new Map();
    throw error;
  }
  for (const row of rows) {
    const car = publicFleetCarForPortalCar(row, catalog);
    if (!car) continue;
    const account = Number(row.account);
    if (!owned.has(account)) owned.set(account, new Set());
    owned.get(account)!.add(car.slug);
  }
  const out = new Map<number, string[]>();
  for (const [account, slugs] of owned) {
    out.set(
      account,
      bySlugOrder.filter((slug) => slugs.has(slug)),
    );
  }
  return out;
}
