/**
 * The cars each current owner has on the public fleet, for GET /api/public/partners (Chris 2026-12-09 6:42 AM ET via
 * Grok: show each owner's cars under their name on /partners/).
 *
 *   owner of record   cars.owner_id = the owner account. A transferred car follows its new owner.
 *   active only       cars.status = 'active'. Retired cars (status = 'retired', migration 0022) are left out. On a
 *                     database without cars.status every car counts as active, as in partner-owner-rows.ts.
 *   explicit link     the portal car id is looked up in PORTAL_CAR_FLEET_SLUGS (lib/portal/portal-fleet-slugs.ts).
 *                     No matching on year, make or model. An unmapped car shows nowhere.
 *   public only       the linked fleet slug must be a car that /fleet/ renders (fleetPageVehicles()).
 *
 * Output is fleet slugs only. Names and photos come from the public catalog on the page. No plates, VINs or amounts
 * are read.
 */
import { fleetPageVehicles, type FleetVehicle } from "../../data/fleet";
import type { PortalD1 } from "./d1";
import { PORTAL_CAR_FLEET_SLUGS } from "./portal-fleet-slugs";

type CarRow = {
  car_id: number;
  account: number;
};

function missingColumn(error: unknown, column: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return new RegExp("no such column:?\\s*(\\w+\\.)?" + column, "i").test(message);
}

async function queryCars(db: PortalD1): Promise<CarRow[]> {
  const head = "SELECT c.id AS car_id, c.owner_id AS account FROM cars c";
  try {
    return (await db.prepare(head + " WHERE c.status = 'active' LIMIT 2000").all<CarRow>()).results;
  } catch (error) {
    if (!missingColumn(error, "status")) throw error;
    return (await db.prepare(head + " LIMIT 2000").all<CarRow>()).results;
  }
}

/**
 * Map of owner account -> public fleet slugs (fleet-page order). Throws when the cars table cannot be read, so the
 * endpoint can report carsLookup: "failed".
 */
export async function loadOwnerPublicFleetCars(
  db: PortalD1,
  catalog: readonly FleetVehicle[] = fleetPageVehicles(),
  links: Readonly<Record<number, string>> = PORTAL_CAR_FLEET_SLUGS,
): Promise<Map<number, string[]>> {
  const bySlugOrder = fleetPageVehicles(catalog).map((vehicle) => vehicle.slug);
  const publicSlugs = new Set(bySlugOrder);
  const owned = new Map<number, Set<string>>();
  let rows: CarRow[];
  try {
    rows = await queryCars(db);
  } catch (error) {
    // Let the endpoint report carsLookup: "failed" instead of an empty map that reads as "nobody has cars".
    throw error;
  }
  for (const row of rows) {
    const slug = links[Number(row.car_id)];
    if (!slug || !publicSlugs.has(slug)) continue;
    const account = Number(row.account);
    if (!owned.has(account)) owned.set(account, new Set());
    owned.get(account)!.add(slug);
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
