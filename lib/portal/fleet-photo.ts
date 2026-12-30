import { fleetVehicles, type FleetVehicle } from "@/data/fleet";

/** Year, make, and model from a portal car, used to find its fleet-page photo. */
export type PortalCarIdentity = {
  year: number | string;
  make: string;
  model: string;
};

export type FleetCarPhoto = {
  slug: string;
  photo: string;
  photoAlt: string;
};

function normalizeName(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Match a portal car to the public fleet catalog by year + make + model.
 * Returns the same photo path and alt text the /fleet page uses, or null
 * when the catalog has no photo for that car. Does not invent an image.
 */
export function fleetPhotoForCar(
  car: PortalCarIdentity,
  catalog: readonly FleetVehicle[] = fleetVehicles
): FleetCarPhoto | null {
  const year = Number(car.year);
  if (!Number.isInteger(year)) return null;
  const make = normalizeName(car.make);
  const model = normalizeName(car.model);
  if (!make || !model) return null;
  const match = catalog.find(
    (vehicle) =>
      vehicle.year === year &&
      normalizeName(vehicle.make) === make &&
      normalizeName(vehicle.model) === model
  );
  const found =
    match ??
    catalog.find(
      (vehicle) =>
        vehicle.trim &&
        vehicle.year === year &&
        normalizeName(vehicle.make) === make &&
        normalizeName(vehicle.model + " " + vehicle.trim) === model
    );
  if (!found) return null;
  return { slug: found.slug, photo: found.photo, photoAlt: found.photoAlt };
}
