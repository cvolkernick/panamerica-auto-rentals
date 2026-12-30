import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { fleetPageVehicles } from "../../data/fleet";
import {
  addDays,
  availabilityWindow,
  buildFleetAvailability,
  checkSelectedRange,
  clampRange,
  isTrackedForFilter,
  isUnavailableFor,
  loadFleetAvailability,
  mergeRanges,
  parseFleetAvailability,
  TRACKED_FLEET_SLUGS,
  visibleSlugsForFilter,
  type CarAvailability,
  tripUnavailableRange,
} from "../../lib/public/fleet-availability";
import { handleFleetAvailability } from "../../lib/public/fleet-availability-endpoint";
import { createMemoryD1, type MemoryD1 } from "./memory-d1";

// Public fleet availability (Grok 2026-12-16, option 1). Synthetic data only.

const TODAY = "2026-12-16";
const WINDOW = availabilityWindow(TODAY); // 2026-12-16 .. 2027-03-15

let seq = 0;
async function seedCars(db: MemoryD1) {
  for (let id = 1; id <= 7; id += 1) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO cars (id, owner_id, year, make, model, color, license_plate, vin)
         VALUES (?, 1, 2024, 'Testmake', 'Testmodel', 'White', ?, ?)`,
      )
      .bind(id, `QA-PLATE-${id}`, `QAVIN00000000000${id}`)
      .run();
  }
}
async function addTrip(
  db: MemoryD1,
  carId: number,
  start: string,
  end: string | null,
  status = "Booked",
) {
  seq += 1;
  await db
    .prepare(
      `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents)
       VALUES (?, 'turo', ?, ?, ?, ?, 1, 12345)`,
    )
    .bind(carId, `qa-${seq}`, start, end, status)
    .run();
}

async function addMaint(db: MemoryD1, carId: number, impact: string, status: string) {
  await db
    .prepare(
      `INSERT INTO maintenance_items (car_id, title, category, rental_impact, status, source, created_by, updated_by, resolution_note, completed_date)
       VALUES (?, 'QA item', 'other', ?, ?, 'admin', 1, 1, ?, ?)`,
    )
    .bind(
      carId,
      impact,
      status,
      status === "canceled" ? "qa cancel" : null,
      status === "completed" ? "2026-12-10" : null,
    )
    .run();
}

function bySlug(body: { cars: { slug: string; unavailable: { start: string; end: string }[] }[] }, slug: string) {
  return body.cars.find((c) => c.slug === slug)?.unavailable;
}

describe("mergeRanges", () => {
  test("overlapping ranges merge", () => {
    assert.deepEqual(
      mergeRanges([
        { start: "2026-12-20", end: "2026-12-24" },
        { start: "2026-12-22", end: "2026-12-26" },
      ]),
      [{ start: "2026-12-20", end: "2026-12-26" }],
    );
  });
  test("adjacent ranges (next day) merge; a one-day gap does not", () => {
    assert.deepEqual(
      mergeRanges([
        { start: "2026-12-22", end: "2026-12-23" },
        { start: "2026-12-20", end: "2026-12-21" },
      ]),
      [{ start: "2026-12-20", end: "2026-12-23" }],
    );
    assert.deepEqual(
      mergeRanges([
        { start: "2026-12-20", end: "2026-12-21" },
        { start: "2026-12-23", end: "2026-12-24" },
      ]),
      [
        { start: "2026-12-20", end: "2026-12-21" },
        { start: "2026-12-23", end: "2026-12-24" },
      ],
    );
  });
  test("contained range and same-day duplicates collapse", () => {
    assert.deepEqual(
      mergeRanges([
        { start: "2026-12-20", end: "2026-12-28" },
        { start: "2026-12-22", end: "2026-12-23" },
        { start: "2026-12-22", end: "2026-12-22" },
      ]),
      [{ start: "2026-12-20", end: "2026-12-28" }],
    );
  });
  test("month and year boundaries are adjacent", () => {
    assert.deepEqual(
      mergeRanges([
        { start: "2026-12-30", end: "2026-12-31" },
        { start: "2027-01-01", end: "2027-01-02" },
      ]),
      [{ start: "2026-12-30", end: "2027-01-02" }],
    );
  });
  test("empty input gives empty output", () => {
    assert.deepEqual(mergeRanges([]), []);
  });
});

describe("window and clamp", () => {
  test("window is 90 days inclusive", () => {
    assert.deepEqual(WINDOW, { start: "2026-12-16", end: "2027-03-15" });
    assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  });
  test("ranges are clipped to the window; fully outside ranges drop", () => {
    assert.deepEqual(clampRange({ start: "2026-12-01", end: "2026-12-18" }, WINDOW), {
      start: "2026-12-16",
      end: "2026-12-18",
    });
    assert.deepEqual(clampRange({ start: "2027-03-10", end: "2027-04-30" }, WINDOW), {
      start: "2027-03-10",
      end: "2027-03-15",
    });
    assert.equal(clampRange({ start: "2026-12-01", end: "2026-12-15" }, WINDOW), null);
    assert.equal(clampRange({ start: "2027-03-16", end: "2027-03-20" }, WINDOW), null);
    // Boundary days: ending today and starting on day 90 are kept.
    assert.deepEqual(clampRange({ start: "2026-12-10", end: "2026-12-16" }, WINDOW), {
      start: "2026-12-16",
      end: "2026-12-16",
    });
    assert.deepEqual(clampRange({ start: "2027-03-15", end: "2027-03-15" }, WINDOW), {
      start: "2027-03-15",
      end: "2027-03-15",
    });
  });
  test("trip rules: cancelled dropped, null end = start day, inverted end = start day", () => {
    assert.equal(
      tripUnavailableRange({ car_id: 1, start_date: "2026-12-20", end_date: "2026-12-22", status: "Cancelled" }, WINDOW),
      null,
    );
    assert.deepEqual(
      tripUnavailableRange({ car_id: 1, start_date: "2026-12-20", end_date: null, status: "Booked" }, WINDOW),
      { start: "2026-12-20", end: "2026-12-20" },
    );
    assert.deepEqual(
      tripUnavailableRange({ car_id: 1, start_date: "2026-12-20", end_date: "2026-12-22", status: "In-progress" }, WINDOW),
      { start: "2026-12-20", end: "2026-12-22" },
    );
  });
});

describe("overlap with the selected range", () => {
  const un = [{ start: "2026-12-20", end: "2026-12-22" }];
  test("same-day selection on a booked day overlaps", () => {
    assert.equal(isUnavailableFor(un, { start: "2026-12-21", end: "2026-12-21" }), true);
  });
  test("boundary days are inclusive", () => {
    assert.equal(isUnavailableFor(un, { start: "2026-12-18", end: "2026-12-20" }), true);
    assert.equal(isUnavailableFor(un, { start: "2026-12-22", end: "2026-12-25" }), true);
  });
  test("touching the day before or after does not overlap", () => {
    assert.equal(isUnavailableFor(un, { start: "2026-12-18", end: "2026-12-19" }), false);
    assert.equal(isUnavailableFor(un, { start: "2026-12-23", end: "2026-12-23" }), false);
  });
  test("car with no availability data is available", () => {
    assert.equal(isUnavailableFor(undefined, { start: "2026-12-20", end: "2026-12-22" }), false);
    assert.equal(isUnavailableFor([], { start: "2026-12-20", end: "2026-12-22" }), false);
  });
});

describe("picker validation", () => {
  test("empty and partial", () => {
    assert.equal(checkSelectedRange("", "", TODAY).kind, "none");
    assert.equal(checkSelectedRange("2026-12-20", "", TODAY).kind, "partial");
  });
  test("same-day is valid", () => {
    assert.deepEqual(checkSelectedRange("2026-12-20", "2026-12-20", TODAY), {
      kind: "ok",
      range: { start: "2026-12-20", end: "2026-12-20" },
    });
  });
  test("end before start and past start are invalid; today is allowed", () => {
    assert.equal(checkSelectedRange("2026-12-22", "2026-12-20", TODAY).kind, "invalid");
    assert.equal(checkSelectedRange("2026-12-15", "2026-12-20", TODAY).kind, "invalid");
    assert.equal(checkSelectedRange(TODAY, TODAY, TODAY).kind, "ok");
  });
  test("start beyond 90 days is invalid; end beyond is clamped to day 90", () => {
    assert.equal(checkSelectedRange("2027-03-16", "2027-03-18", TODAY).kind, "invalid");
    assert.deepEqual(checkSelectedRange("2027-03-10", "2027-04-01", TODAY), {
      kind: "ok",
      range: { start: "2027-03-10", end: "2027-03-15" },
    });
  });
});

describe("buildFleetAvailability", () => {
  test("maps car ids to slugs, merges, drops unmapped cars, lists every tracked slug", () => {
    const body = buildFleetAvailability({
      today: TODAY,
      trips: [
        { car_id: 2, start_date: "2026-12-20", end_date: "2026-12-21", status: "Booked" },
        { car_id: 2, start_date: "2026-12-22", end_date: "2026-12-23", status: "Booked" },
        { car_id: 99, start_date: "2026-12-20", end_date: "2026-12-23", status: "Booked" },
        { car_id: 7, start_date: "2026-12-20", end_date: "2026-12-23", status: "Booked" },
      ],
      doNotRentCarIds: [3],
    });
    assert.deepEqual(bySlug(body, "corolla-2022"), [{ start: "2026-12-20", end: "2026-12-23" }]);
    assert.deepEqual(bySlug(body, "corolla-2024"), [WINDOW]);
    assert.deepEqual(bySlug(body, "rio-2016"), []);
    // Only the tracked Panamerica cars: partner (SafeWheels) cars are never listed (always unavailable under a date
    // filter, Chris 2026-12-16).
    assert.deepEqual(
      body.cars.map((c) => c.slug).sort(),
      fleetPageVehicles()
        .filter((v) => !v.partner)
        .map((v) => v.slug)
        .sort(),
    );
    assert.equal(body.cars.some((c) => c.slug === "k4-2025"), false, "partner car not listed");
    assert.equal(body.cars.some((c) => c.slug === "model-3-2020"), false, "hidden car not listed");
  });
});

describe("GET /api/public/fleet-availability", () => {
  const now = new Date("2026-12-16T15:00:00Z");
  const url = "https://www.example.test/api/public/fleet-availability";

  test("returns only slug + date ranges, merges trips, includes open do-not-rent", async () => {
    const db = createMemoryD1();
    await seedCars(db);
    await addTrip(db, 2, "2026-12-20", "2026-12-21");
    await addTrip(db, 2, "2026-12-22", "2026-12-24", "In-progress");
    await addTrip(db, 2, "2026-12-28", "2026-12-29", "Cancelled");
    await addTrip(db, 4, "2026-12-01", "2026-12-10"); // past
    await addTrip(db, 5, "2027-03-14", "2027-05-01"); // runs past day 90
    await addMaint(db, 6, "do_not_rent", "reported");
    await addMaint(db, 1, "do_not_rent", "canceled");
    await addMaint(db, 3, "rent_with_caution", "reported");

    const res = await handleFleetAvailability(new Request(url), { DB: db }, now);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "public, max-age=600, s-maxage=600");
    const body = (await res.json()) as { cars: { slug: string; unavailable: { start: string; end: string }[] }[] };

    assert.deepEqual(Object.keys(body), ["cars"]);
    for (const car of body.cars) {
      assert.deepEqual(Object.keys(car).sort(), ["slug", "unavailable"]);
      for (const r of car.unavailable) {
        assert.deepEqual(Object.keys(r).sort(), ["end", "start"]);
        assert.match(r.start, /^\d{4}-\d{2}-\d{2}$/);
        assert.match(r.end, /^\d{4}-\d{2}-\d{2}$/);
      }
    }
    const text = JSON.stringify(body);
    assert.doesNotMatch(text, /turo|qa-|12345|platform|trip|price|count|status|car_id/i);

    assert.deepEqual(bySlug(body, "corolla-2022"), [{ start: "2026-12-20", end: "2026-12-24" }]);
    assert.deepEqual(bySlug(body, "rio-2016"), []);
    assert.deepEqual(bySlug(body, "soul-2014"), [{ start: "2027-03-14", end: "2027-03-15" }]);
    assert.deepEqual(bySlug(body, "r1s-2023"), [WINDOW]);
    assert.deepEqual(bySlug(body, "model-3-2022"), [], "canceled do-not-rent ignored");
    assert.deepEqual(bySlug(body, "corolla-2024"), [], "rent_with_caution does not block");
    assert.ok(parseFleetAvailability(body), "client parser accepts the real body");
  });

  test("works when maintenance tables are absent", async () => {
    const db = createMemoryD1({ skip: ["0036_maintenance.sql"] });
    await seedCars(db);
    await addTrip(db, 2, "2026-12-20", "2026-12-20");
    const body = await loadFleetAvailability(db, TODAY);
    assert.deepEqual(bySlug(body, "corolla-2022"), [{ start: "2026-12-20", end: "2026-12-20" }]);
  });

  test("GET-only; HEAD ok; DB error or missing DB fails safe without details", async () => {
    const db = createMemoryD1();
    const post = await handleFleetAvailability(new Request(url, { method: "POST" }), { DB: db }, now);
    assert.equal(post.status, 405);
    const head = await handleFleetAvailability(new Request(url, { method: "HEAD" }), { DB: db }, now);
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");

    const missing = await handleFleetAvailability(new Request(url), {}, now);
    assert.equal(missing.status, 503);
    assert.equal(missing.headers.get("cache-control"), "no-store");

    const broken = {
      prepare() {
        throw new Error("D1_ERROR: secret table trips exploded");
      },
    };
    const err = await handleFleetAvailability(new Request(url), { DB: broken as never }, now);
    assert.equal(err.status, 503);
    assert.equal(err.headers.get("cache-control"), "no-store");
    assert.deepEqual(await err.json(), { error: "unavailable" });
  });
});

describe("client parser", () => {
  test("rejects bodies with extra fields", () => {
    assert.equal(parseFleetAvailability({ cars: [], generatedAt: "x" }), null);
    assert.equal(parseFleetAvailability({ cars: [{ slug: "a", unavailable: [], trips: 1 }] }), null);
    assert.equal(parseFleetAvailability({ cars: [{ slug: "a", unavailable: [{ start: "2026-12-20", end: "2026-12-20", platform: "turo" }] }] }), null);
    assert.deepEqual(parseFleetAvailability({ cars: [{ slug: "a", unavailable: [] }] }), [{ slug: "a", unavailable: [] }]);
  });
});

describe("permanent partner-car rule for the /fleet date filter", () => {
  const pageSlugs = fleetPageVehicles().map((v) => v.slug);
  const tracked = ["corolla-2022", "corolla-2024", "r1s-2023", "model-3-2022", "rio-2016", "soul-2014", "bmw-330i-xdrive-2019", "optima-2015"];
  const partners = pageSlugs.filter((s) => !tracked.includes(s));
  const sel = { start: "2026-12-22", end: "2026-12-24" };
  // Today's endpoint lists every public slug; partner cars come back with no ranges.
  const allListed = (booked: Record<string, { start: string; end: string }[]> = {}): CarAvailability[] =>
    pageSlugs.map((slug) => ({ slug, unavailable: booked[slug] ?? [] }));
  // A future endpoint (email sync) may list only the tracked cars.
  const trackedOnly = (booked: Record<string, { start: string; end: string }[]> = {}): CarAvailability[] =>
    tracked.map((slug) => ({ slug, unavailable: booked[slug] ?? [] }));

  test("the page has 17 cars: 8 tracked Panamerica cars and 9 SafeWheels partner cars", () => {
    assert.equal(pageSlugs.length, 17);
    assert.equal(partners.length, 9);
    assert.deepEqual([...TRACKED_FLEET_SLUGS].filter((s) => pageSlugs.includes(s)).sort(), [...tracked].sort());
    for (const s of partners) assert.equal(fleetPageVehicles().find((v) => v.slug === s)?.partner, "SafeWheels");
  });

  test("with no date filter set, every car (partner cars included) is shown", () => {
    assert.equal(checkSelectedRange("", "", TODAY).kind, "none");
    // The component only applies visibleSlugsForFilter while a valid filter is active and availability loaded.
    const src = readFileSync(new URL("../../components/fleet-date-filter.tsx", import.meta.url), "utf8");
    assert.match(src, /const filtering = check\.kind === "ok" && load\.status === "ready";/);
    assert.match(src, /const visible = filtering && visibleSlugs \? cars\.filter\(\(c\) => visibleSlugs\.has\(c\.slug\)\) : cars;/);
  });

  for (const [label, make] of [["all slugs listed", allListed], ["only tracked slugs listed", trackedOnly]] as const) {
    test("date filter active (" + label + "): partner cars are always hidden, even with no bookings", () => {
      const visible = visibleSlugsForFilter(pageSlugs, make(), sel);
      assert.deepEqual([...visible].sort(), [...tracked].sort());
      for (const s of partners) assert.equal(visible.includes(s), false, s + " hidden");
    });

    test("date filter active (" + label + "): 6 of 8 tracked available when 2 are booked", () => {
      const visible = visibleSlugsForFilter(
        pageSlugs,
        make({ "corolla-2024": [{ start: "2026-12-23", end: "2027-01-06" }], "soul-2014": [{ start: "2026-12-22", end: "2026-12-22" }] }),
        sel,
      );
      assert.equal(visible.length, 6);
      assert.equal(visible.includes("corolla-2024"), false);
      assert.equal(visible.includes("soul-2014"), false);
    });

    test("date filter active (" + label + "): all 8 tracked booked gives nothing visible (empty state)", () => {
      const booked = Object.fromEntries(tracked.map((s) => [s, [{ start: "2026-12-20", end: "2026-12-30" }]]));
      assert.deepEqual(visibleSlugsForFilter(pageSlugs, make(booked), sel), []);
    });
  }

  test("a tracked car missing from the response is treated as untracked (hidden while filtering)", () => {
    const avail = allListed().filter((c) => c.slug !== "rio-2016");
    assert.equal(visibleSlugsForFilter(pageSlugs, avail, sel).includes("rio-2016"), false);
    assert.equal(isTrackedForFilter("rio-2016", new Set(avail.map((c) => c.slug))), false);
  });

  test("availability failure keeps the existing fallback copy and shows all cars", () => {
    const src = readFileSync(new URL("../../components/fleet-date-filter.tsx", import.meta.url), "utf8");
    assert.match(src, /Availability couldn&apos;t be loaded right now, so all cars are shown\. Use a car's booking link to check its dates\./);
    assert.match(src, /\{load\.status === "failed" && \(/);
  });

  test("no 'availability not confirmed' label is introduced", () => {
    const src = readFileSync(new URL("../../components/fleet-date-filter.tsx", import.meta.url), "utf8");
    assert.doesNotMatch(src, /not confirmed/i);
  });
});
