/**
 * Cars under each partner on /partners/ (Chris 2026-12-09 6:42 AM ET via Grok).
 *
 * The list is the public fleet itself: data/fleet.ts, filtered by fleetPageVehicles(), the same function /fleet uses to
 * decide which cars render (a car with hiddenFromFleet is left out). A partner's car is shown only when it is on that
 * public list, so a hidden or retired-from-the-site car never appears here, and each car links to its own card on
 * /fleet/ (the card carries id = the fleet slug).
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

function normalize(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Portal car identity (cars.year, cars.make, cars.model). */
export type CarIdentity = { year: number | string; make: string; model: string };

/**
 * The public fleet car for a portal car, matched by year + make + model (the same key lib/portal/fleet-photo.ts uses
 * for photos). Only cars on /fleet/ count: the catalog is passed through fleetPageVehicles() first. Null when the car
 * is not on the public fleet, or when the key is ambiguous.
 */
export function publicFleetCarForPortalCar(
  car: CarIdentity,
  catalog: readonly FleetVehicle[] = fleetPageVehicles(),
): PublicPartnerCar | null {
  const year = Number(car.year);
  if (!Number.isInteger(year)) return null;
  const make = normalize(String(car.make ?? ""));
  const model = normalize(String(car.model ?? ""));
  if (!make || !model) return null;
  const matches = fleetPageVehicles(catalog).filter(
    (vehicle) =>
      vehicle.year === year &&
      normalize(vehicle.make) === make &&
      normalize(vehicle.model) === model,
  );
  return matches.length === 1 ? toPublicPartnerCar(matches[0]) : null;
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

/**
 * Cars of a static (non-owner-account) Partners entry, from its existing "Vehicles" labels in lib/site.ts
 * (for example "Kia Rio 2016"). A label matches a public fleet car when it names the car's year, make and model.
 * Labels that match no public fleet car are dropped.
 */
export function publicFleetCarsForLabels(
  labels: readonly string[],
  catalog: readonly FleetVehicle[] = fleetPageVehicles(),
): PublicPartnerCar[] {
  const out: PublicPartnerCar[] = [];
  for (const vehicle of fleetPageVehicles(catalog)) {
    const hit = labels.some((label) => {
      const words = " " + normalize(label).replace(/[^a-z0-9]+/g, " ") + " ";
      return (
        words.includes(" " + vehicle.year + " ") &&
        words.includes(" " + normalize(vehicle.make) + " ") &&
        words.includes(" " + normalize(vehicle.model) + " ")
      );
    });
    if (hit) out.push(toPublicPartnerCar(vehicle));
  }
  return out;
}

/** Public fleet cars whose fleet-page partner brand is this brand (for example "SafeWheels"), in fleet-page order. */
export function publicFleetCarsForBrand(
  brand: string,
  catalog: readonly FleetVehicle[] = fleetPageVehicles(),
): PublicPartnerCar[] {
  const wanted = normalize(brand);
  return fleetPageVehicles(catalog)
    .filter((vehicle) => vehicle.partner !== null && normalize(vehicle.partner) === wanted)
    .map(toPublicPartnerCar);
}

/** Fleet slug shape, used to validate what the partners API returns before rendering it. */
export function isFleetSlug(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(value) && value.length <= 80;
}
