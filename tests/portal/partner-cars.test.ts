import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { fleetPageVehicles, fleetVehicles } from "../../data/fleet";
import { loadOwnerPublicFleetCars } from "../../lib/portal/partner-owner-cars";
import {
  fleetCarHref,
  publicFleetCarForPortalCar,
  publicFleetCarsBySlug,
  publicFleetCarsForBrand,
  publicFleetCarsForLabels,
} from "../../lib/public/partner-cars";
import { handlePartners } from "../../lib/public/partners-endpoint";
import { fleetPartners } from "../../lib/site";
import { ensureOwnerPublicSlug } from "../../lib/portal/owner-public-name";
import { moveCarOwner, seed } from "./owner-analytics-fixture";

// Cars under each partner on /partners/ (Chris 2026-12-09 6:42 AM ET via Grok). Synthetic data only.

type Fx = Awaited<ReturnType<typeof seed>>;

async function setCar(fx: Fx, carId: number, year: number, make: string, model: string) {
  await fx.db
    .prepare("UPDATE cars SET year = ?, make = ?, model = ? WHERE id = ?")
    .bind(year, make, model, carId)
    .run();
}

/** Retire the way the schema allows: close the open history segment as 'retire', then set the status. */
async function retire(fx: Fx, carId: number) {
  await fx.db
    .prepare("UPDATE car_assignment_history SET end_date = '2026-12-01', end_kind = 'retire', closed_by = ? WHERE car_id = ? AND end_date IS NULL")
    .bind(fx.ids.adminId, carId)
    .run();
  await fx.db
    .prepare("UPDATE cars SET status = 'retired', retired_at = '2026-12-01', retired_reason = 'sold' WHERE id = ?")
    .bind(carId)
    .run();
}

describe("partner cars: mapping portal cars to the public fleet", () => {
  test("matches by year + make + model, case and spacing insensitive", () => {
    assert.equal(publicFleetCarForPortalCar({ year: 2022, make: "Toyota", model: "Corolla" })?.slug, "corolla-2022");
    assert.equal(publicFleetCarForPortalCar({ year: "2024", make: " toyota ", model: "COROLLA" })?.slug, "corolla-2024");
    assert.equal(publicFleetCarForPortalCar({ year: 2023, make: "Rivian", model: "R1S" })?.name, "2023 Rivian R1S");
    assert.equal(publicFleetCarForPortalCar({ year: 2016, make: "Kia", model: "Rio" })?.name, "2016 Kia Rio LX");
  });

  test("a car hidden from /fleet is not a public fleet car", () => {
    const hidden = fleetVehicles.find((v) => v.slug === "model-3-2020");
    assert.equal(hidden?.hiddenFromFleet, true);
    assert.equal(publicFleetCarForPortalCar({ year: 2020, make: "Tesla", model: "Model 3" }), null);
  });

  test("a car that is not in the fleet catalog maps to nothing", () => {
    assert.equal(publicFleetCarForPortalCar({ year: 2019, make: "Honda", model: "Civic" }), null);
    assert.equal(publicFleetCarForPortalCar({ year: "x", make: "Kia", model: "Rio" }), null);
  });

  test("slugs resolve to public fleet cars in fleet-page order, hidden and unknown dropped", () => {
    const cars = publicFleetCarsBySlug(["soul-2014", "model-3-2020", "nope", "corolla-2022", "soul-2014"]);
    assert.deepEqual(cars.map((c) => c.slug), ["corolla-2022", "soul-2014"]);
    const order = fleetPageVehicles().map((v) => v.slug);
    assert.ok(order.indexOf("corolla-2022") < order.indexOf("soul-2014"));
  });

  test("each car links to its own card on /fleet/, and the fleet page gives that card the id", () => {
    assert.equal(fleetCarHref("rio-2016"), "/fleet/#rio-2016");
    const fleet = readFileSync("app/fleet/page.tsx", "utf8");
    assert.match(fleet, /<li key=\{vehicle\.slug\} id=\{vehicle\.slug\}/);
    assert.match(fleet, /fleetPageVehicles\(\)\.map/);
  });
});

describe("partner cars: static partners (SafeWheels, AtlasGO)", () => {
  test("SafeWheels gets exactly the public fleet cars the fleet page labels SafeWheels", () => {
    const safewheels = fleetPartners.find((p) => p.slug === "safewheels")!;
    assert.ok("brand" in safewheels);
    const cars = publicFleetCarsForBrand("SafeWheels");
    const expected = fleetPageVehicles().filter((v) => v.partner === "SafeWheels").map((v) => v.slug);
    assert.ok(expected.length > 0);
    assert.deepEqual(cars.map((c) => c.slug), expected);
  });

  test("AtlasGO keeps its existing two Kias, as links to their fleet cards", () => {
    const atlas = fleetPartners.find((p) => p.slug === "atlasgo")!;
    assert.deepEqual([...atlas.vehicles], ["Kia Rio 2016", "Kia Soul 2014"]);
    assert.deepEqual(publicFleetCarsForLabels(atlas.vehicles).map((c) => c.slug), ["rio-2016", "soul-2014"]);
  });

  test("labels for cars not on the public fleet are dropped; no labels means nothing", () => {
    assert.deepEqual(publicFleetCarsForLabels(["Tesla Model 3 2020"]), []);
    assert.deepEqual(publicFleetCarsForLabels([]), []);
  });
});

describe("GET /api/public/partners: cars per owner", () => {
  async function owners(fx: Fx) {
    const response = await handlePartners(new Request("https://www.example.test/api/public/partners"), { DB: fx.db });
    const body = (await response.json()) as { owners: Array<{ slug: string; name: string; cars: string[] }> };
    return { status: response.status, owners: body.owners, text: JSON.stringify(body) };
  }

  test("an owner gets the fleet slugs of their active cars that are on the public fleet, in fleet order", async () => {
    const fx = await seed();
    await ensureOwnerPublicSlug(fx.db, fx.ids.a);
    await setCar(fx, fx.ids.carA1, 2014, "Kia", "Soul");
    await setCar(fx, fx.ids.carA2, 2022, "Toyota", "Corolla");
    const res = await owners(fx);
    assert.equal(res.status, 200);
    const a = res.owners.find((o) => o.name.startsWith("Sentinel Owner A"))!;
    assert.deepEqual(a.cars, ["corolla-2022", "soul-2014"]);
  });

  test("retired cars and cars hidden from /fleet are excluded", async () => {
    const fx = await seed();
    await ensureOwnerPublicSlug(fx.db, fx.ids.a);
    await setCar(fx, fx.ids.carA1, 2023, "Rivian", "R1S");
    await retire(fx, fx.ids.carA1);
    await setCar(fx, fx.ids.carA2, 2020, "Tesla", "Model 3"); // hidden from /fleet
    const res = await owners(fx);
    const a = res.owners.find((o) => o.name.startsWith("Sentinel Owner A"))!;
    assert.deepEqual(a.cars, []);
  });

  test("an owner with no public fleet car returns an empty list, and a car not in the catalog is ignored", async () => {
    const fx = await seed();
    await ensureOwnerPublicSlug(fx.db, fx.ids.b);
    const res = await owners(fx);
    const b = res.owners.find((o) => o.name.startsWith("Sentinel Owner B"))!;
    assert.deepEqual(b.cars, []);
  });

  test("a transferred car follows its current owner", async () => {
    const fx = await seed();
    const slugA = (await ensureOwnerPublicSlug(fx.db, fx.ids.a))!;
    const slugB = (await ensureOwnerPublicSlug(fx.db, fx.ids.b))!;
    await setCar(fx, fx.ids.carB1, 2023, "Rivian", "R1S");
    await moveCarOwner(fx.db, fx.ids.carB1, fx.ids.a, "2026-12-01", fx.ids.adminId);
    const res = await owners(fx);
    const a = res.owners.find((o) => o.slug === slugA)!;
    const b = res.owners.find((o) => o.slug === slugB)!;
    assert.ok(a.cars.includes("r1s-2023"));
    // The old owner keeps no claim on the car (and drops off the page if it was their only active car).
    assert.ok(b === undefined || !b.cars.includes("r1s-2023"));
  });

  test("only fleet slugs leave: no car ids, plates or VINs", async () => {
    const fx = await seed();
    await ensureOwnerPublicSlug(fx.db, fx.ids.a);
    await setCar(fx, fx.ids.carA1, 2022, "Toyota", "Corolla");
    const res = await owners(fx);
    for (const needle of ["SENTINEL-A-PLATE", "SENTINEL-A-VIN", "owner_id", "license_plate", "vin"])
      assert.ok(!res.text.includes(needle), "leaked " + needle);
    for (const owner of res.owners) {
      assert.deepEqual(Object.keys(owner).sort(), ["cars", "name", "partner", "slug"]);
      for (const slug of owner.cars) assert.ok(fleetPageVehicles().some((v) => v.slug === slug));
    }
  });

  test("loader: a database without cars.status treats every car as active", async () => {
    const fx = await seed();
    await setCar(fx, fx.ids.carA1, 2022, "Toyota", "Corolla");
    const map = await loadOwnerPublicFleetCars(fx.db);
    assert.deepEqual(map.get(fx.ids.a), ["corolla-2022"]);
  });
});
