import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { call } from "./support";
import { ADMIN, as, MGR_ONLY, moveCarOwner, OWNER_A, OWNER_C, seed } from "./owner-analytics-fixture";

// Slice A1b (car history 0022): the classic owner per-car routes and the manager read routes run on the party
// windows. A past party reads only their own window, read-only; the new owner sees nothing before theirs.
// Synthetic data only.

type Fx = Awaited<ReturnType<typeof seed>>;
type Report = {
  monthTotals: { incomeCents: number; expenseCents: number };
  allTime: { incomeCents: number; expenseCents: number };
  trips: { externalTripId: string }[];
  expenses: { note: string | null }[];
};

/** Car A1 moves from owner A to owner C on 2026-11-15 (mid-month, by hand; the reconciled route is A2). */
async function movedMidNovember(): Promise<Fx> {
  const fx = await seed();
  await moveCarOwner(fx.db, fx.ids.carA1, fx.ids.c, "2026-11-15", fx.ids.adminId);
  return fx;
}

const A_ONLY = ["SENTINEL-A-TRIP-1", "SENTINEL-A-NOTE-OIL", "Fuel stop"];
const C_ONLY = ["A-TRIP-2", "A-TRIP-3", "legacy manual fee"];

describe("classic owner routes on the owner windows (A1b)", () => {
  test("past owner: /cars/:id, /report, /statement, /expenses and /fleet/statement show only their window", async () => {
    const fx = await movedMidNovember();
    const car = fx.ids.carA1;
    const a = as(fx, OWNER_A);

    const list = await call(a, "GET", "/api/portal/cars");
    assert.ok((list.data?.cars as { id: number }[]).some((c) => c.id === car), "the past car stays listed");
    const one = await call(a, "GET", `/api/portal/cars/${car}`);
    assert.equal(one.status, 200);
    assert.equal((one.data?.car as { purchasePriceCents: number | null }).purchasePriceCents, null);

    const nov = await call(a, "GET", `/api/portal/cars/${car}/report?month=2026-11`);
    assert.equal(nov.status, 200);
    const r = nov.data as Report;
    assert.deepEqual(r.trips.map((t) => t.externalTripId), ["SENTINEL-A-TRIP-1"]);
    assert.deepEqual(r.expenses.map((e) => e.note), ["SENTINEL-A-NOTE-OIL", "Fuel stop"]);
    assert.equal(r.monthTotals.incomeCents, 28000);
    assert.equal(r.monthTotals.expenseCents, 9000);
    assert.equal(r.allTime.incomeCents, 28000);
    assert.equal(r.allTime.expenseCents, 9000);

    const dec = (await call(a, "GET", `/api/portal/cars/${car}/report?month=2026-12`)).data as Report;
    assert.deepEqual(dec.trips, []);
    assert.equal(dec.monthTotals.incomeCents, 0);
    assert.equal(dec.allTime.incomeCents, 28000);

    const expenses = await call(a, "GET", `/api/portal/cars/${car}/expenses?month=2026-11`);
    assert.equal(expenses.status, 200);
    assert.deepEqual((expenses.data as Report).expenses.map((e) => e.note), ["SENTINEL-A-NOTE-OIL", "Fuel stop"]);
    const allExpenses = await call(a, "GET", `/api/portal/cars/${car}/expenses`);
    assert.deepEqual((allExpenses.data as Report).expenses.map((e) => e.note).sort(), ["Fuel stop", "SENTINEL-A-NOTE-OIL"]);

    const statement = await call(a, "GET", `/api/portal/cars/${car}/statement?month=2026-11`);
    assert.equal(statement.status, 200);
    const fleet = await call(a, "GET", "/api/portal/fleet/statement?month=2026-11");
    assert.equal(fleet.status, 200);
    for (const res of [nov, expenses, allExpenses, statement, fleet]) {
      for (const leaked of C_ONLY) assert.ok(!res.text.includes(leaked), `${leaked} (C's window) leaked to past owner A`);
    }
  });

  test("new owner: nothing before their window start on any classic route", async () => {
    const fx = await movedMidNovember();
    const car = fx.ids.carA1;
    const c = as(fx, OWNER_C);
    const nov = await call(c, "GET", `/api/portal/cars/${car}/report?month=2026-11`);
    assert.equal(nov.status, 200);
    const r = nov.data as Report;
    assert.ok(r.trips.some((t) => t.externalTripId === "A-TRIP-2"));
    assert.equal(r.monthTotals.incomeCents, 70000 + 19000);
    const responses = [
      nov,
      await call(c, "GET", `/api/portal/cars/${car}`),
      await call(c, "GET", `/api/portal/cars/${car}/expenses?month=2026-11`),
      await call(c, "GET", `/api/portal/cars/${car}/expenses`),
      await call(c, "GET", `/api/portal/cars/${car}/statement?month=2026-11`),
      await call(c, "GET", "/api/portal/fleet/statement?month=2026-11"),
    ];
    for (const res of responses) {
      assert.equal(res.status, 200);
      for (const leaked of [...A_ONLY, "SENTINEL-A-PAYNOTE"]) {
        assert.ok(!res.text.includes(leaked), `${leaked} (A's window) leaked to new owner C`);
      }
    }
  });

  test("retired car: the last owner reads it read-only", async () => {
    const fx = await seed();
    const car = fx.ids.carA2;
    await fx.db
      .prepare(`UPDATE car_assignment_history SET end_date = '2026-12-01', end_kind = 'retire', closed_by = ? WHERE car_id = ? AND end_date IS NULL`)
      .bind(fx.ids.adminId, car)
      .run();
    await fx.db.prepare(`UPDATE cars SET status = 'retired', retired_at = '2026-12-01' WHERE id = ?`).bind(car).run();
    const a = as(fx, OWNER_A);
    assert.equal((await call(a, "GET", `/api/portal/cars/${car}`)).status, 200);
    const report = await call(a, "GET", `/api/portal/cars/${car}/report?month=2026-11`);
    assert.equal(report.status, 200);
    assert.ok(report.text.includes("A-TRIP-6"));
    assert.equal((await call(a, "GET", `/api/portal/cars/${car}/statement?month=2026-11`)).status, 200);
    const write = await call(a, "PATCH", `/api/portal/cars/${car}`, { purchasePriceCents: 100 });
    assert.equal(write.status, 409);
    assert.equal((write.data as { reason: string }).reason, "read_only");
  });

  test("writes are blocked for past parties; the current owner still writes", async () => {
    const fx = await movedMidNovember();
    const car = fx.ids.carA1;
    const past = await call(as(fx, OWNER_A), "PATCH", `/api/portal/cars/${car}`, { purchasePriceCents: 100 });
    assert.equal(past.status, 409);
    assert.equal((past.data as { reason: string }).reason, "read_only");
    // Classic owner money routes are GET-only for everyone.
    assert.equal((await call(as(fx, OWNER_A), "POST", `/api/portal/cars/${car}/report`, {})).status, 404);
    const current = await call(as(fx, OWNER_C), "PATCH", `/api/portal/cars/${car}`, { purchasePriceCents: 2500000 });
    assert.equal(current.status, 200, current.text);
    // The new owner's purchase price never reaches the past owner.
    const aCar = await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${car}`);
    assert.equal((aCar.data?.car as { purchasePriceCents: number | null }).purchasePriceCents, null);
    // A stranger to the car still gets 404, never 409.
    assert.equal((await call(as(fx, ADMIN), "PATCH", `/api/portal/cars/${fx.ids.carB1}`, { purchasePriceCents: 1 })).status, 404);
  });

  test("before 0022: classic routes keep today's rules (current cars only)", async () => {
    const fx = await seed({ skip: ["0022_car_history.sql", "0023_car_history_backfill.sql", "0049_owner_level_payouts.sql"] });
    const a = as(fx, OWNER_A);
    assert.equal((await call(a, "GET", `/api/portal/cars/${fx.ids.carA1}/report?month=2026-11`)).status, 200);
    assert.equal((await call(a, "GET", `/api/portal/cars/${fx.ids.carB1}/report?month=2026-11`)).status, 404);
  });
});

describe("manager read routes on managerCarWindows (A1b)", () => {
  test("past manager: reads inside the window, 404 outside it, and writes refused", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    await fx.db.prepare(`UPDATE car_manager_assignments SET end_date = '2026-11-15' WHERE car_id = ? AND end_date IS NULL`).bind(car).run();
    const m = as(fx, MGR_ONLY);
    const cars = await call(m, "GET", "/api/portal/manager/cars");
    const listed = (cars.data?.cars as { id: number; current: boolean }[]).find((c) => c.id === car);
    assert.ok(listed && listed.current === false, "the past car stays listed, not current");
    const nov = await call(m, "GET", `/api/portal/manager/cars/${car}/statement?month=2026-11`);
    assert.equal(nov.status, 200);
    // Manager attribution is unchanged (a trip belongs to the manager whose window holds its start date).
    const body = nov.data as { trips: { startDate: string }[]; expenses: { note: string | null }[] };
    assert.ok(body.trips.length > 0);
    assert.ok(body.trips.every((t) => t.startDate < "2026-11-15"), "nothing starting after the window end");
    assert.deepEqual(body.expenses.map((e) => e.note), ["SENTINEL-A-NOTE-OIL", "Fuel stop"]);
    assert.equal((await call(m, "GET", `/api/portal/manager/cars/${car}/statement?month=2026-12`)).status, 404);
    assert.equal((await call(m, "GET", `/api/portal/manager/cars/${car}/ledger?month=2026-12`)).status, 404);
    assert.equal((await call(m, "POST", `/api/portal/manager/cars/${car}/statement`, {})).status, 405);
    // Never assigned: 404.
    assert.equal((await call(m, "GET", `/api/portal/manager/cars/${fx.ids.carA2}`)).status, 404);
  });
});
