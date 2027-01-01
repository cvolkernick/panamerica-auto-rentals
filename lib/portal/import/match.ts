import { fleetVehicles } from "../../../data/fleet";
import type { PortalD1 } from "../d1";
import { PORTAL_CAR_FLEET_SLUGS } from "../portal-fleet-slugs";
import type { MappedTrip } from "./types";

export type MatchStatus = "matched" | "unmatched" | "ambiguous" | "invalid";

export type MatchHit = {
  matchStatus: MatchStatus;
  carId: number | null;
  error: string | null;
};

type IdRow = { id: number };
type CarIdRow = { car_id: number };

/** Portal car id for a Wheelbase Rental ID from fleet.ts + PORTAL_CAR_FLEET_SLUGS. */
export function portalCarIdForWheelbaseRentalId(rentalId: string): number | null {
  const wanted = rentalId.trim();
  if (!wanted) return null;
  const vehicle = fleetVehicles.find((entry) => entry.links.direct?.wheelbaseRentalId === wanted);
  if (!vehicle) return null;
  const hits = Object.entries(PORTAL_CAR_FLEET_SLUGS)
    .filter(([, slug]) => slug === vehicle.slug)
    .map(([id]) => Number(id));
  return hits.length === 1 ? hits[0] : null;
}

/**
 * First unique hit wins: remembered platform vehicle id, then VIN, then plate.
 * A non-empty VIN that misses does not fall through to the plate.
 * Wheelbase plate candidates are full value, then the text after the last hyphen.
 * When Wheelbase Vehicle Internal ID is blank, Rental ID is the fallback:
 * car_platform_ids first, then fleet rental id -> portal car.
 */
export async function matchMappedTrip(
  db: PortalD1,
  platform: string,
  trip: MappedTrip
): Promise<MatchHit> {
  if (trip.error) return { matchStatus: "invalid", carId: null, error: trip.error };
  const wheelbasePlateBlank = platform === "wheelbase" && trip.plateCandidates.length === 0;
  if (trip.externalVehicleId && (platform !== "wheelbase" || wheelbasePlateBlank)) {
    const remembered = await db
      .prepare(
        `SELECT car_id FROM car_platform_ids WHERE platform = ? AND external_vehicle_id = ?`
      )
      .bind(platform, trip.externalVehicleId)
      .first<CarIdRow>();
    if (remembered) {
      if (wheelbasePlateBlank) {
        const fleetCarId = portalCarIdForWheelbaseRentalId(trip.externalVehicleId);
        if (fleetCarId !== null && fleetCarId !== Number(remembered.car_id)) {
          return { matchStatus: "unmatched", carId: null, error: "rental_id_mapping_conflict" };
        }
      }
      return { matchStatus: "matched", carId: Number(remembered.car_id), error: null };
    }
  }
  if (wheelbasePlateBlank && trip.externalVehicleId) {
    const fleetCarId = portalCarIdForWheelbaseRentalId(trip.externalVehicleId);
    if (fleetCarId !== null) {
      const car = await db.prepare(`SELECT id FROM cars WHERE id = ?`).bind(fleetCarId).first<IdRow>();
      if (car) return { matchStatus: "matched", carId: Number(car.id), error: null };
    }
  }
  if (trip.vin) {
    const vin = await db
      .prepare(
        `SELECT id FROM cars WHERE REPLACE(REPLACE(UPPER(vin), ' ', ''), '-', '') = ?`
      )
      .bind(trip.vin)
      .first<IdRow>();
    if (vin) return { matchStatus: "matched", carId: Number(vin.id), error: null };
    return { matchStatus: "unmatched", carId: null, error: "unknown_vin" };
  }
  let ambiguous = false;
  for (let index = 0; index < trip.plateCandidates.length; index += 1) {
    const plate = trip.plateCandidates[index];
    if (!plate) continue;
    const found = await db
      .prepare(
        `SELECT id FROM cars WHERE REPLACE(REPLACE(UPPER(license_plate), ' ', ''), '-', '') = ? ORDER BY id`
      )
      .bind(plate)
      .all<IdRow>();
    if (found.results.length === 1) {
      return { matchStatus: "matched", carId: Number(found.results[0].id), error: null };
    }
    if (found.results.length > 1) {
      ambiguous = true;
      if (index === 0) return { matchStatus: "ambiguous", carId: null, error: "ambiguous_plate" };
    }
  }
  if (ambiguous) return { matchStatus: "ambiguous", carId: null, error: "ambiguous_plate" };
  return {
    matchStatus: "unmatched",
    carId: null,
    error: trip.plateCandidates.length > 0 ? "unmatched_plate" : "no_vehicle_key",
  };
}
