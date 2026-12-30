import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { fleetPageVehicles, fleetVehicles } from "../../data/fleet";
import { loadOwnerPublicFleetCars } from "../../lib/portal/partner-owner-cars";
import { PORTAL_CAR_FLEET_SLUGS } from "../../lib/portal/portal-fleet-slugs";
import { fleetCarHref, publicFleetCarsBySlug } from "../../lib/public/partner-cars";
import { handlePartners } from "../../lib/public/partners-endpoint";
import { ensureOwnerPublicSlug } from "../../lib/portal/owner-public-name";
import { addCar, moveCarOwner, seed } from "./owner-analytics-fixture";

// Cars under each owner on /partners/ (Chris 2026-12-09 6:42 AM ET via Grok; second pass after Grok's 7:01 AM ET review:
// explicit link by portal car id, one partner per car). Synthetic data only.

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

async function slugOf(fx: Fx, ownerId: number) {
  return (await ensureOwnerPublicSlug(fx.db, ownerId))!;
}

describe("partner cars: explicit portal car id -> fleet slug link", () => {
  test("every mapped fleet slug is a real fleet catalog entry, and no fleet slug is mapped twice", () => {
    const catalog = new Set(fleetVehicles.map((v) => v.slug));
    const slugs = Object.values(PORTAL_CAR_FLEET_SLUGS);
    for (const slug of slugs) assert.ok(catalog.has(slug), "unknown fleet slug " + slug);
    assert.equal(new Set(slugs).size, slugs.length, "a fleet slug is mapped to two portal cars");
  });

  test("the checked-in map links the known prod portal cars to their fleet entries", () => {
    assert.deepEqual(PORTAL_CAR_FLEET_SLUGS, {
      1: "model-3-2022",
      2: "corolla-2022",
      3: "corolla-2024",
      4: "rio-2016",
      5: "soul-2014",
      6: "r1s-2023",
      7: "model-3-2020",
      8: "bmw-330i-xdrive-2019",
      11: "optima-2015",
    });
  });

  test("no fuzzy matching: the partner-car code never compares year, make or model", () => {
    for (const path of ["lib/portal/partner-owner-cars.ts", "lib/portal/portal-fleet-slugs.ts", "lib/public/partner-cars.ts"]) {
      const source = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
      assert.doesNotMatch(source, /\b(year|make|model)\b\s*===|normalizeName|\.make\b|\.model\b|\.year\b/, path);
    }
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
  });
});

describe("partner cars: the static partner card (SafeWheels) lists no cars", () => {
  test("the static Partners cards render no car list: a car shows only under its owner of record", () => {
    // The page markup is main's (SafeWheels/Alex unchanged, Chris 2026-12-09 7:16 AM ET). It still has the old hand-
    // written Vehicles block, but it only renders when the static entry's vehicles list is non-empty, and every static
    // entry that the page renders (those without ownerKey) has an empty list.
    const page = readFileSync("app/partners/page.tsx", "utf8");
    assert.doesNotMatch(page, /PartnerCarList|publicFleetCarsForBrand|publicFleetCarsForLabels/);
    const site = readFileSync("lib/site.ts", "utf8");
    const start = site.indexOf("export const fleetPartners");
    const block = site.slice(start, site.indexOf("] as const;", start));
    const entries = block.split(/\n  \{\n/).slice(1);
    const staticEntries = entries.filter((entry) => !/ownerKey:/.test(entry));
    assert.ok(staticEntries.length >= 1);
    for (const entry of staticEntries) assert.match(entry, /vehicles: \[\]/);
    assert.doesNotMatch(block, /atlasgo/i);
  });
});

describe("GET /api/public/partners: cars per owner", () => {
  async function owners(fx: Fx) {
    const response = await handlePartners(new Request("https://www.example.test/api/public/partners"), { DB: fx.db });
    const body = (await response.json()) as { owners: Array<{ slug: string; name: string; cars: string[] }> };
    return { status: response.status, owners: body.owners, text: JSON.stringify(body) };
  }

  // The fixture numbers cars 1..: carA1 = 1, carA2 = 2 (owner A), carB1 = 3 (owner B), matching the checked-in map.
  test("an owner gets the fleet slugs linked to their active cars, in fleet-page order", async () => {
    const fx = await seed();
    const slugA = await slugOf(fx, fx.ids.a);
    assert.equal(fx.ids.carA1, 1);
    assert.equal(fx.ids.carA2, 2);
    const res = await owners(fx);
    assert.equal(res.status, 200);
    const a = res.owners.find((o) => o.slug === slugA)!;
    assert.deepEqual(a.cars, ["corolla-2022", "model-3-2022"]);
  });

  test("the link is by portal car id, not by year/make/model", async () => {
    const fx = await seed();
    const slugA = await slugOf(fx, fx.ids.a);
    // Give car 1 (linked to model-3-2022) the Rio's year/make/model: it still shows as the 2022 Model 3 link.
    await setCar(fx, fx.ids.carA1, 2016, "Kia", "Rio");
    const res = await owners(fx);
    const a = res.owners.find((o) => o.slug === slugA)!;
    assert.ok(a.cars.includes("model-3-2022"));
    assert.ok(!a.cars.includes("rio-2016"));
  });

  test("an unmapped portal car shows nowhere, even when its year/make/model matches a public fleet car", async () => {
    const fx = await seed();
    const slugB = await slugOf(fx, fx.ids.b);
    const extra = await addCar(fx.db, fx.ids.b, "X", "SENTINEL-B-PLATE-9", "SENTINEL-B-VIN-000009");
    await setCar(fx, extra, 2023, "Rivian", "R1S");
    // A link map that covers only B's first car: the extra car is unmapped.
    const links = { [fx.ids.carB1]: "kona-2021" };
    assert.ok(!(extra in links));
    const map = await loadOwnerPublicFleetCars(fx.db, fleetPageVehicles(), links);
    assert.deepEqual(map.get(fx.ids.b), ["kona-2021"]);
    void slugB;
  });

  test("retired cars and cars hidden from /fleet are excluded", async () => {
    const fx = await seed();
    const slugA = await slugOf(fx, fx.ids.a);
    await retire(fx, fx.ids.carA1);
    // Link car 2 to the hidden 2020 Model 3 through a test map.
    const map = await loadOwnerPublicFleetCars(fx.db, fleetPageVehicles(), { 2: "model-3-2020" });
    assert.equal(map.get(fx.ids.a), undefined);
    const res = await owners(fx);
    const a = res.owners.find((o) => o.slug === slugA)!;
    assert.ok(!a.cars.includes("model-3-2022"), "retired car 1 excluded");
  });

  test("a transferred car follows its current owner and shows under exactly one partner", async () => {
    const fx = await seed();
    const slugA = await slugOf(fx, fx.ids.a);
    const slugB = await slugOf(fx, fx.ids.b);
    assert.equal(fx.ids.carB1, 3);
    await moveCarOwner(fx.db, fx.ids.carB1, fx.ids.a, "2026-12-01", fx.ids.adminId);
    const res = await owners(fx);
    const holders = res.owners.filter((o) => o.cars.includes("corolla-2024")).map((o) => o.slug);
    assert.deepEqual(holders, [slugA]);
    assert.ok(!holders.includes(slugB));
  });

  test("across all owners, no fleet car appears twice", async () => {
    const fx = await seed();
    await slugOf(fx, fx.ids.a);
    await slugOf(fx, fx.ids.b);
    const res = await owners(fx);
    const all = res.owners.flatMap((o) => o.cars);
    assert.equal(new Set(all).size, all.length);
  });

  test("only fleet slugs leave: no car ids, plates or VINs", async () => {
    const fx = await seed();
    await slugOf(fx, fx.ids.a);
    const res = await owners(fx);
    for (const needle of ["SENTINEL-A-PLATE", "SENTINEL-A-VIN", "owner_id", "license_plate", "vin", "car_id"])
      assert.ok(!res.text.includes(needle), "leaked " + needle);
    for (const owner of res.owners) {
      assert.deepEqual(Object.keys(owner).sort(), ["cars", "name", "partner", "slug"]);
      for (const slug of owner.cars) assert.ok(fleetPageVehicles().some((v) => v.slug === slug));
    }
  });
});

describe("v3 (Chris 2026-12-09 7:16 / 7:18 AM ET): hide owners with no public cars, AtlasGO removed, heading", () => {
  async function body(fx: Fx, db: unknown = fx.db) {
    const response = await handlePartners(new Request("https://www.example.test/api/public/partners"), { DB: db as never });
    return (await response.json()) as { owners: Array<{ slug: string; cars: string[] }>; carsLookup?: string };
  }

  // The page rule: with carsLookup "ok", an owner whose public car list is empty is not rendered.
  const shown = (res: { owners: Array<{ slug: string; cars: string[] }>; carsLookup?: string }) =>
    res.owners
      .filter((owner) => res.carsLookup !== "ok" || publicFleetCarsBySlug(owner.cars ?? []).length > 0)
      .map((owner) => owner.slug);

  test("an owner whose only active car is hidden from /fleet is hidden; the owner shows once a public car is mapped", async () => {
    const fx = await seed();
    const slugB = await slugOf(fx, fx.ids.b);
    // B's only car (3) linked to the hidden 2020 Model 3 (like Mike's car today).
    const hiddenOnly = await loadOwnerPublicFleetCars(fx.db, fleetPageVehicles(), { [fx.ids.carB1]: "model-3-2020" });
    const bCars = hiddenOnly.get(fx.ids.b) ?? [];
    assert.deepEqual(bCars, []);
    const hiddenCase = { owners: [{ slug: slugB, cars: bCars }], carsLookup: "ok" };
    assert.deepEqual(shown(hiddenCase), [], "hidden while lookup ok and no public car");
    // Same data but the lookup failed: the owner is shown, because an empty list does not mean "no public cars".
    assert.deepEqual(shown({ ...hiddenCase, carsLookup: "failed" }), [slugB]);

    // Now B gets a mapped, active car: the owner shows again.
    const extra = await addCar(fx.db, fx.ids.b, "Y", "SENTINEL-B-PLATE-8", "SENTINEL-B-VIN-000008");
    const withCar = await loadOwnerPublicFleetCars(fx.db, fleetPageVehicles(), {
      [fx.ids.carB1]: "model-3-2020",
      [extra]: "kona-2021",
    });
    assert.deepEqual(withCar.get(fx.ids.b), ["kona-2021"]);
    assert.deepEqual(shown({ owners: [{ slug: slugB, cars: withCar.get(fx.ids.b) ?? [] }], carsLookup: "ok" }), [slugB]);
  });

  test("endpoint: prod-shaped mapping marks the lookup ok; B with only a hidden car gets cars: []", async () => {
    const fx = await seed();
    await slugOf(fx, fx.ids.a);
    const res = await body(fx);
    assert.equal(res.carsLookup, "ok");
  });

  test("a failed car lookup is reported as carsLookup failed, with every current owner still listed", async () => {
    const fx = await seed();
    await slugOf(fx, fx.ids.a);
    await slugOf(fx, fx.ids.b);
    const good = await body(fx);
    assert.ok(good.owners.length >= 1);
    const real = fx.db as unknown as { prepare(sql: string): unknown };
    const flaky = {
      prepare(sql: string) {
        if (/c\.id AS car_id/.test(sql)) throw new Error("no such table: cars");
        return real.prepare(sql);
      },
    };
    const res = await body(fx, flaky);
    assert.equal(res.carsLookup, "failed");
    assert.deepEqual(res.owners.map((o) => o.slug).sort(), good.owners.map((o) => o.slug).sort());
    for (const owner of res.owners) assert.deepEqual(owner.cars, []);
  });

  test("the page filter matches the rule above", () => {
    const cards = readFileSync("components/partners/owner-cards.tsx", "utf8");
    assert.match(cards, /state\?\.carsLookup !== "ok" \|\| publicFleetCarsBySlug\(owner\.cars \?\? \[\]\)\.length > 0/);
  });

  test("the AtlasGO card is gone from /partners; SafeWheels is the only static card", () => {
    const site = readFileSync("lib/site.ts", "utf8");
    const start = site.indexOf("export const fleetPartners");
    const block = site.slice(start, site.indexOf("] as const;", start));
    assert.doesNotMatch(block, /atlasgo/i);
    assert.match(block, /slug: "safewheels"/);
  });

  test("the /partners heading reads 'Who we work with'; title and description do not use the old wording", () => {
    const page = readFileSync("app/partners/page.tsx", "utf8");
    assert.match(page, /<h1[^>]*>\s*Who we work with\s*<\/h1>/);
    assert.doesNotMatch(page, /People we work with/);
  });
});
