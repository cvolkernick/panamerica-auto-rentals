/**
 * Cars under each owner on /partners/ (Chris 2026-12-09 6:42 AM ET via Grok).
 *
 * The list is the public fleet itself: data/fleet.ts, filtered by fleetPageVehicles(), the same function /fleet uses to
 * decide which cars render (a car with hiddenFromFleet is left out). The server links portal cars to fleet slugs with
 * the explicit map in lib/portal/portal-fleet-slugs.ts (no year/make/model matching) and returns fleet slugs; the page
 * turns those slugs into the public name and photo here. Each car links to its own card on /fleet/
 * (/fleet/#<slug>; the card carries id = the fleet slug).
 *
 * Nothing here is private: slug, display name and photo are all already on the public fleet page.
 */
import {
  fleetPageVehicles,
  vehicleName,
  type FleetVehicle,
} from "../../data/fleet";

export type PublicPartnerCar = {
  /** The fleet catalog slug; also the anchor of the car's card on /fleet/. */
  slug: string;
  /** Same name the fleet card shows (vehicleName). */
  name: string;
  photo: string;
  photoAlt: string;
};

/** The URL of a car's card on the public fleet page. */
export function fleetCarHref(slug: string): string {
  return "/fleet/#" + encodeURIComponent(slug);
}

export function toPublicPartnerCar(
  vehicle: Pick<FleetVehicle, "slug" | "year" | "make" | "model" | "trim" | "photo" | "photoAlt">,
): PublicPartnerCar {
  return {
    slug: vehicle.slug,
    name: vehicleName(vehicle),
    photo: vehicle.photo,
    photoAlt: vehicle.photoAlt,
  };
}

/** Public fleet cars for a list of slugs, in fleet-page order, unknown or hidden slugs dropped, no duplicates. */
export function publicFleetCarsBySlug(
  slugs: readonly string[],
  catalog: readonly FleetVehicle[] = fleetPageVehicles(),
): PublicPartnerCar[] {
  const wanted = new Set(slugs);
  return fleetPageVehicles(catalog)
    .filter((vehicle) => wanted.has(vehicle.slug))
    .map(toPublicPartnerCar);
}

/** Fleet slug shape, used to validate what the partners API returns before rendering it. */
export function isFleetSlug(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(value) && value.length <= 80;
}
