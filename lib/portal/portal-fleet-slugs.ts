/**
 * The explicit, stable link between a portal car (cars.id in D1 panamerica-portal) and its entry in the public fleet
 * catalog (data/fleet.ts slug). Grok review of PR #120 (2026-12-09 7:01 AM ET): no fuzzy matching on year, make or
 * model, because duplicates and trims make it fragile.
 *
 * Why a checked-in config and not a cars.fleet_slug column: it needs no prod schema change or prod data write, so
 * there is no migration ordering to coordinate with open PR #117 (which reserves 0029). The portal has only a handful
 * of cars, and a test below pins every slug here to a real fleet catalog entry.
 *
 * Rules:
 *   - A portal car that is not listed here is unmapped and shows nowhere on /partners.
 *   - A mapped car still shows only if /fleet renders it (fleetPageVehicles(): not hiddenFromFleet) and the portal car
 *     is active (cars.status = 'active').
 *   - Each fleet slug appears at most once, so a car shows under exactly one owner: its current owner of record
 *     (cars.owner_id).
 *
 * Seeded from a read-only prod D1 check on 2026-12-09 (cars.id, owner_id, year/make/model, status). When a car is added
 * to the portal and to the public fleet, add its line here.
 */
export const PORTAL_CAR_FLEET_SLUGS: Readonly<Record<number, string>> = {
  1: "model-3-2022", // 2022 Tesla Model 3
  2: "corolla-2022", // 2022 Toyota Corolla
  3: "corolla-2024", // 2024 Toyota Corolla
  4: "rio-2016", // 2016 Kia Rio LX
  5: "soul-2014", // 2014 Kia Soul
  6: "r1s-2023", // 2023 Rivian R1S
  7: "model-3-2020", // 2020 Tesla Model 3 (hidden from /fleet today, so not shown on /partners)
  8: "bmw-330i-xdrive-2019", // 2019 BMW 330i xDrive (portal car #8, owner #7)
  11: "optima-2015", // 2015 Kia Optima LX
};
