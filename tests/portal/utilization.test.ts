import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { listOwnedCars } from "../../lib/portal/db";
import { carUtilizationFor, fleetStatement } from "../../lib/portal/statement-store";
import {
  bookedDayCount,
  computeUtilization,
  countsAsBookedStatus,
  lifetimeWindow,
  monthWindow,
  pooledUtilization,
  type UtilizationTrip,
} from "../../lib/portal/utilization";
import { devEnv, PANAMERICA, requireDb } from "./support";

// Synthetic data only.
const trip = (startDate: string, endDate: string | null, status = "Completed"): UtilizationTrip => ({
  startDate,
  endDate,
  status,
});

describe("booked statuses", () => {
  test("completed, in-progress, and Wheelbase Returned/On Vacation count; the rest do not", () => {
    for (const ok of ["Completed", "In-progress", "in progress", "Returned", "Complete", "On Vacation", " completed "]) {
      assert.equal(countsAsBookedStatus(ok), true, ok);
    }
    for (const no of ["Booked", "Guest cancellation", "Host cancellation", "Cancelled", "Reserved", "", null]) {
      assert.equal(countsAsBookedStatus(no), false, String(no));
    }
  });
});

describe("booked days", () => {
  const window = { start: "2026-11-01", end: "2026-11-30" };

  test("rented nights exclude the checkout day; missing end still counts 1", () => {
    assert.equal(bookedDayCount([trip("2026-11-03", "2026-11-05")], window), 2);
    assert.equal(bookedDayCount([trip("2026-11-03", null)], window), 1);
  });

  test("same-day turnover counts the shared day once", () => {
    assert.equal(bookedDayCount([trip("2026-11-03", "2026-11-05"), trip("2026-11-05", "2026-11-07")], window), 4);
  });

  test("overlapping trips are a union", () => {
    assert.equal(bookedDayCount([trip("2026-11-03", "2026-11-08"), trip("2026-11-04", "2026-11-05")], window), 5);
  });

  test("in-progress trip is clipped at today", () => {
    const today = "2026-11-10";
    const u = computeUtilization([trip("2026-11-08", "2026-11-20", "In-progress")], lifetimeWindow("2026-11-01", today));
    assert.equal(u.bookedDays, 3);
    assert.equal(u.availableDays, 10);
  });

  test("future trips are ignored", () => {
    assert.equal(bookedDayCount([trip("2026-11-12", "2026-11-15")], { start: "2026-11-01", end: "2026-11-10" }), 0);
  });

  test("cancellations and Turo Booked are ignored", () => {
    const trips = [trip("2026-11-03", "2026-11-05", "Guest cancellation"), trip("2026-11-06", "2026-11-07", "Host cancellation"), trip("2026-11-08", "2026-11-09", "Booked")];
    assert.equal(bookedDayCount(trips, window), 0);
  });

  test("Wheelbase On Vacation and Returned count", () => {
    assert.equal(bookedDayCount([trip("2026-11-03", "2026-11-04", "On Vacation"), trip("2026-11-10", "2026-11-10", "Returned")], window), 2);
  });

  test("a trip that starts before the ledger start is clipped to it", () => {
    const u = computeUtilization([trip("2026-10-28", "2026-11-02")], lifetimeWindow(null, "2026-11-10"));
    assert.equal(u.windowStart, "2026-11-01");
    assert.equal(u.bookedDays, 1);
    assert.equal(u.availableDays, 10);
    assert.equal(u.percentLabel, "10.0%");
  });
});

describe("windows", () => {
  test("lifetime uses a per-car ledger start", () => {
    const u = computeUtilization([trip("2026-11-01", "2026-11-30")], lifetimeWindow("2026-11-21", "2026-11-30"));
    assert.equal(u.availableDays, 10);
    assert.equal(u.bookedDays, 9);
  });

  test("current month: days so far, from the later of month start and ledger start", () => {
    assert.deepEqual(monthWindow("2026-12", null, "2026-12-02"), { start: "2026-12-01", end: "2026-12-02" });
    assert.deepEqual(monthWindow("2026-11", "2026-11-21", "2026-11-30"), { start: "2026-11-21", end: "2026-11-30" });
  });

  test("past month is whole, clipped at ledger start", () => {
    assert.deepEqual(monthWindow("2026-11", null, "2026-12-02"), { start: "2026-11-01", end: "2026-11-30" });
    const u = computeUtilization([trip("2026-11-16", "2026-11-30")], monthWindow("2026-11", "2026-11-16", "2026-12-02"));
    assert.equal(u.availableDays, 15);
    assert.equal(u.bookedDays, 14);
    assert.equal(u.percentLabel, "93.3%");
  });

  test("month before ledger start or in the future shows an em dash", () => {
    const before = computeUtilization([trip("2026-10-05", "2026-10-06")], monthWindow("2026-10", null, "2026-12-02"));
    assert.equal(before.availableDays, 0);
    assert.equal(before.ratio, null);
    assert.equal(before.percentLabel, "—");
    const future = computeUtilization([trip("2027-01-05", "2027-01-06")], monthWindow("2027-01", null, "2026-12-02"));
    assert.equal(future.percentLabel, "—");
    assert.equal(future.bookedDays, 0);
  });

  test("percent rounds to one decimal", () => {
    const u = computeUtilization([trip("2026-11-01", "2026-11-04")], { start: "2026-11-01", end: "2026-11-07" });
    assert.equal(u.percentLabel, "42.9%");
  });
});

describe("pooled fleet average", () => {
  test("pooled differs from the average of percentages when ledger starts differ", () => {
    const today = "2026-11-30";
    // Car A: whole month, booked 15 of 30 = 50%. Car B: starts Nov 26, booked 5 of 5 = 100%.
    const a = computeUtilization([trip("2026-11-01", "2026-11-16")], lifetimeWindow("2026-11-01", today));
    const b = computeUtilization([trip("2026-11-26", "2026-12-01")], lifetimeWindow("2026-11-26", today));
    assert.equal(a.percentLabel, "50.0%");
    assert.equal(b.percentLabel, "100.0%");
    const pooled = pooledUtilization([a, b]);
    assert.equal(pooled.bookedDays, 20);
    assert.equal(pooled.availableDays, 35);
    assert.equal(pooled.percentLabel, "57.1%");
    const averageOfPercents = ((a.ratio ?? 0) + (b.ratio ?? 0)) / 2;
    assert.equal(averageOfPercents, 0.75);
    assert.notEqual(pooled.ratio, averageOfPercents);
  });

  test("cars with no available days add nothing; all empty is an em dash", () => {
    const empty = computeUtilization([], monthWindow("2027-01", null, "2026-12-02"));
    const real = computeUtilization([trip("2026-11-01", "2026-11-01")], { start: "2026-11-01", end: "2026-11-04" });
    assert.equal(pooledUtilization([empty, real]).percentLabel, "25.0%");
    assert.equal(pooledUtilization([empty]).percentLabel, "—");
  });
});

describe("store", () => {
  async function seed() {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    const owner = await db.prepare(`SELECT id FROM owners WHERE email = ?`).bind(PANAMERICA).first<{ id: number }>();
    let ownerId = owner?.id;
    if (!ownerId) {
      const r = await db.prepare(`INSERT INTO owners (name, email, is_admin) VALUES ('Owner', ?, 1)`).bind(PANAMERICA).run();
      ownerId = Number(r.meta.last_row_id);
    }
    const car = async (plate: string, ledger: string | null) => {
      const r = await db
        .prepare(
          `INSERT INTO cars (owner_id, year, make, model, color, license_plate, vin, ledger_start_date)
           VALUES (?, 2023, 'Test', 'Car', 'Black', ?, ?, ?)`
        )
        .bind(ownerId, plate, `VIN${plate}`.padEnd(17, "0").slice(0, 17), ledger)
        .run();
      return Number(r.meta.last_row_id);
    };
    let n = 0;
    const add = (carId: number, start: string, end: string | null, status: string) =>
      db
        .prepare(
          `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents)
           VALUES (?, 'turo', ?, ?, ?, ?, 1, 1000)`
        )
        .bind(carId, `T${(n += 1)}`, start, end, status)
        .run();
    return { env, db, ownerId, car, add };
  }

  test("per-car and fleet utilization read from trips", async () => {
    const { db, ownerId, car, add } = await seed();
    const a = await car("AAA111", null);
    const b = await car("BBB222", "2026-11-21");
    await add(a, "2026-10-29", "2026-11-03", "Completed"); // nights clipped to Nov 1-2
    await add(a, "2026-11-03", "2026-11-05", "Completed"); // nights Nov 3-4
    await add(a, "2026-11-08", "2026-11-09", "Guest cancellation");
    await add(a, "2026-11-20", "2026-12-20", "In-progress"); // clipped at today
    await add(a, "2026-12-10", "2026-12-12", "Booked");
    await add(b, "2026-11-22", "2026-11-23", "On Vacation");
    const today = "2026-11-30";
    const ua = await carUtilizationFor(db, a, "2026-11", today);
    assert.equal(ua.lifetime.availableDays, 30);
    assert.equal(ua.lifetime.bookedDays, 4 + 11); // Nov 1-4 nights and Nov 20-30
    const ub = await carUtilizationFor(db, b, "2026-11", today);
    assert.equal(ub.lifetime.availableDays, 10);
    assert.equal(ub.lifetime.bookedDays, 1);

    const cars = await listOwnedCars(db, ownerId);
    const fleet = await fleetStatement(db, cars, "2026-11", "2026-12");
    assert.equal(fleet.cars.length, 2);
    assert.equal(
      fleet.utilization.lifetime.availableDays,
      fleet.cars.reduce((sum, row) => sum + row.utilization.lifetime.availableDays, 0)
    );
    assert.equal(
      fleet.utilization.lifetime.bookedDays,
      fleet.cars.reduce((sum, row) => sum + row.utilization.lifetime.bookedDays, 0)
    );
  });
});
