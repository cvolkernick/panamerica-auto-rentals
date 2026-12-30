import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { fleetVehicles, type FleetVehicle } from "../../data/fleet";
import { fleetPhotoForCar } from "../../lib/portal/fleet-photo";

function source(path: string): string {
  return readFileSync(path, "utf8");
}

const knownMatches: { year: number; make: string; model: string; slug: string }[] = [
  { year: 2022, make: "Tesla", model: "Model 3", slug: "model-3-2022" },
  { year: 2022, make: "Toyota", model: "Corolla", slug: "corolla-2022" },
  { year: 2024, make: "Toyota", model: "Corolla", slug: "corolla-2024" },
  { year: 2016, make: "Kia", model: "Rio", slug: "rio-2016" },
  { year: 2014, make: "Kia", model: "Soul", slug: "soul-2014" },
  { year: 2015, make: "Kia", model: "Optima LX", slug: "optima-2015" },
  { year: 2023, make: "Rivian", model: "R1S", slug: "r1s-2023" },
  { year: 2020, make: "Tesla", model: "Model 3", slug: "model-3-2020" },
];

test("fleetPhotoForCar matches portal cars to the fleet-page photo by year, make, and model", () => {
  for (const car of knownMatches) {
    const photo = fleetPhotoForCar(car);
    assert.ok(photo, `${car.year} ${car.make} ${car.model} should match`);
    assert.equal(photo.slug, car.slug);
    const catalog = fleetVehicles.find((vehicle) => vehicle.slug === car.slug);
    assert.ok(catalog, car.slug);
    assert.equal(photo.photo, catalog.photo);
    assert.equal(photo.photoAlt, catalog.photoAlt);
  }
});

test("fleetPhotoForCar returns null when the catalog has no photo for that car", () => {
  assert.equal(fleetPhotoForCar({ year: 2019, make: "Honda", model: "Civic" }), null);
  assert.equal(fleetPhotoForCar({ year: 2022, make: "Tesla", model: "Model Y" }), null);
  assert.equal(fleetPhotoForCar({ year: 2022, make: "Tesla", model: "Model" }), null);
  assert.equal(fleetPhotoForCar({ year: 2021, make: "Toyota", model: "Corolla" }), null);
  assert.equal(fleetPhotoForCar({ year: 2022, make: "", model: "Corolla" }), null);
  assert.equal(fleetPhotoForCar({ year: "not-a-year", make: "Toyota", model: "Corolla" }), null);
});

test("fleetPhotoForCar is case-insensitive and ignores extra whitespace; year may be a string", () => {
  const photo = fleetPhotoForCar({ year: "2022", make: "  TESLA ", model: "model  3" });
  assert.ok(photo);
  assert.equal(photo.slug, "model-3-2022");
});

test("fleetPhotoForCar still matches a catalog car that is hidden from /fleet", () => {
  const hidden = fleetVehicles.find((car) => car.slug === "model-3-2020");
  assert.ok(hidden?.hiddenFromFleet);
  const photo = fleetPhotoForCar({ year: 2020, make: "Tesla", model: "Model 3" });
  assert.ok(photo);
  assert.equal(photo.slug, "model-3-2020");
  assert.equal(photo.photo, hidden.photo);
});

test("fleetPhotoForCar does not invent a photo when a custom catalog has no match", () => {
  const catalog: readonly FleetVehicle[] = [
    {
      slug: "only-one",
      year: 2022,
      make: "Toyota",
      model: "Corolla",
      descriptor: "test",
      photo: "/fleet/corolla-2022.jpg",
      photoAlt: "test alt",
      location: "Cape Coral",
      partner: null,
      listed: true,
      links: {},
    },
  ];
  assert.equal(fleetPhotoForCar({ year: 2024, make: "Toyota", model: "Corolla" }, catalog), null);
  const hit = fleetPhotoForCar({ year: 2022, make: "Toyota", model: "Corolla" }, catalog);
  assert.ok(hit);
  assert.equal(hit.slug, "only-one");
});

test("portal car-detail surfaces show the fleet photo at card or page size", () => {
  const owner = source("app/owner/owner-portal.tsx");
  assert.match(owner, /import \{ PortalCarPhoto \} from "@\/components\/portal\/car-photo"/);
  assert.match(owner, /<PortalCarPhoto[\s\S]*size="card"/);

  const adminPage = source("app/admin/cars/car-admin.tsx");
  assert.match(adminPage, /import \{ PortalCarPhoto \} from "@\/components\/portal\/car-photo"/);
  assert.match(adminPage, /<PortalCarPhoto[\s\S]*size="page"/);

  const adminList = source("app/admin/admin-portal.tsx");
  assert.match(adminList, /import \{ PortalCarPhoto \} from "@\/components\/portal\/car-photo"/);
  assert.match(adminList, /<PortalCarPhoto[\s\S]*size="card"/);

  const manager = source("app/manager/manager-portal.tsx");
  assert.match(manager, /import \{ PortalCarPhoto \} from "@\/components\/portal\/car-photo"/);
  assert.match(manager, /<PortalCarPhoto[\s\S]*size="card"/);
});

test("money tables and trip lists do not show a car photo", () => {
  for (const path of [
    "app/admin/statement-sheet.tsx",
    "app/admin/car-ledger.tsx",
    "app/admin/car-money.tsx",
    "app/owner/fleet-summary.tsx",
    "app/admin/managers/manager-ledger.tsx",
  ]) {
    const text = source(path);
    assert.equal(text.includes("PortalCarPhoto"), false, path);
    assert.equal(text.includes("fleetPhotoForCar"), false, path);
  }
});
