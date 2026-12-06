import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { todayEastern } from "../../lib/portal/ledger";
import { ledgerStartOnOwnerChange } from "../../lib/portal/ledger-start";
import { call } from "./support";
import { ADMIN, as, OWNER_A, OWNER_C, seed } from "./owner-analytics-fixture";

// Chris 2026-12-06: a car's ledger resets when it changes owner. Synthetic data only.

async function storedStart(fx: Awaited<ReturnType<typeof seed>>, carId: number): Promise<string | null> {
  const row = await fx.db.prepare(`SELECT ledger_start_date FROM cars WHERE id = ?`).bind(carId).first<{ ledger_start_date: string | null }>();
  return row?.ledger_start_date ?? null;
}

describe("ledger reset on owner change", () => {
  test("ledgerStartOnOwnerChange moves to the change date and never moves backward", () => {
    assert.equal(ledgerStartOnOwnerChange("2026-11-01", "2026-12-06"), "2026-12-06");
    assert.equal(ledgerStartOnOwnerChange("", "2026-12-06"), "2026-12-06"); // unset = default 11/01
    assert.equal(ledgerStartOnOwnerChange("2027-01-01", "2026-12-06"), "2027-01-01");
  });

  test("moving a car to a new owner sets ledger_start_date to today (ET); the new owner sees none of the old months and the old owner loses access", async () => {
    const fx = await seed();
    const admin = as(fx, ADMIN);
    const car = fx.ids.carA2; // A2 has a November trip (A-TRIP-6) and a November expense
    assert.equal(await storedStart(fx, car), null);

    // Before: owner A sees the November money for this car.
    const before = await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${car}/report?month=2026-11`);
    assert.equal(before.status, 200);
    assert.equal((before.data as { monthTotals: { incomeCents: number } }).monthTotals.incomeCents, 50000);

    const moved = await call(admin, "PATCH", `/api/portal/admin/cars/${car}`, { ownerId: fx.ids.c });
    assert.equal(moved.status, 200);
    assert.equal((moved.data?.car as { ownerId: number }).ownerId, fx.ids.c);
    const today = todayEastern();
    assert.equal(await storedStart(fx, car), today);

    // New owner: November is empty in every owner view of this car.
    const c = as(fx, OWNER_C);
    const report = await call(c, "GET", `/api/portal/cars/${car}/report?month=2026-11`);
    assert.equal(report.status, 200);
    const r = report.data as { monthTotals: { incomeCents: number; expenseCents: number }; allTime: { incomeCents: number; expenseCents: number }; trips: unknown[] };
    assert.equal(r.monthTotals.incomeCents, 0);
    assert.equal(r.monthTotals.expenseCents, 0);
    assert.equal(r.trips.length, 0);
    const current = await call(c, "GET", `/api/portal/cars/${car}/report?month=${today.slice(0, 7)}`);
    const all = (current.data as { allTime: { incomeCents: number; expenseCents: number } }).allTime;
    assert.equal(all.incomeCents, 0);
    assert.equal(all.expenseCents, 0);
    const expenses = await call(c, "GET", `/api/portal/cars/${car}/expenses?month=2026-11`);
    assert.deepEqual((expenses.data as { expenses: unknown[] }).expenses, []);
    const overview = await call(c, "GET", "/api/portal/fleet/overview?month=2026-11");
    const o = overview.data as { hasCars: boolean; kpis: { revenueCents: number; loggedExpenseCents: number } };
    assert.equal(o.hasCars, true);
    assert.equal(o.kpis.revenueCents, 0);
    assert.equal(o.kpis.loggedExpenseCents, 0);
    assert.ok(!overview.text.includes("A-TRIP-6") && !overview.text.includes("Interior clean"));
    const detail = await call(c, "GET", `/api/portal/cars/${car}/detail?month=2026-11`);
    assert.equal(detail.status, 200);
    assert.ok(!detail.text.includes("A-TRIP-6") && !detail.text.includes("Interior clean"));

    // Old owner: the car is gone from every owner route.
    const a = as(fx, OWNER_A);
    for (const path of [`/api/portal/cars/${car}/report?month=2026-11`, `/api/portal/cars/${car}/expenses`, `/api/portal/cars/${car}/statement?month=2026-11`, `/api/portal/cars/${car}/detail?month=2026-11`]) {
      assert.equal((await call(a, "GET", path)).status, 404, path);
    }
    const aOverview = await call(a, "GET", "/api/portal/fleet/overview?month=2026-11");
    assert.ok(!(aOverview.data as { vehicles: { carId: number }[] }).vehicles.some((v) => v.carId === car));

    // The rows themselves are untouched (history stays in the database).
    const trips = await fx.db.prepare(`SELECT COUNT(*) AS n FROM trips WHERE car_id = ?`).bind(car).first<{ n: number }>();
    assert.equal(Number(trips?.n), 1);
  });

  test("an edit that keeps the same owner does not touch the ledger start", async () => {
    const fx = await seed();
    const car = fx.ids.carA2;
    const res = await call(as(fx, ADMIN), "PATCH", `/api/portal/admin/cars/${car}`, { ownerId: fx.ids.a, color: "Silver" });
    assert.equal(res.status, 200);
    assert.equal(await storedStart(fx, car), null);
    const res2 = await call(as(fx, ADMIN), "PATCH", `/api/portal/admin/cars/${car}`, { color: "Blue" });
    assert.equal(res2.status, 200);
    assert.equal(await storedStart(fx, car), null);
  });

  test("a later stored start is kept when the owner changes", async () => {
    const fx = await seed();
    const car = fx.ids.carA2;
    await fx.db.prepare(`UPDATE cars SET ledger_start_date = '2099-01-01' WHERE id = ?`).bind(car).run();
    const res = await call(as(fx, ADMIN), "PATCH", `/api/portal/admin/cars/${car}`, { ownerId: fx.ids.b });
    assert.equal(res.status, 200);
    assert.equal(await storedStart(fx, car), "2099-01-01");
  });
});
