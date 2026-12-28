import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { todayEastern } from "../../lib/portal/ledger";
import { ownerSinceOnChange, ownerStartDate } from "../../lib/portal/ledger-start";
import { call } from "./support";
import { addTrip, ADMIN, as, MGR_ONLY, moveCarOwner, OWNER_A, OWNER_C, seed } from "./owner-analytics-fixture";

// Chris 2026-12-06: a car's ledger resets when it changes owner. Grok 12/6: owner views only;
// manager share/balances and admin history must not change. Synthetic data only.

type Fx = Awaited<ReturnType<typeof seed>>;

async function carCols(fx: Fx, carId: number) {
  return fx.db
    .prepare(`SELECT owner_id, ledger_start_date, owner_since FROM cars WHERE id = ?`)
    .bind(carId)
    .first<{ owner_id: number; ledger_start_date: string | null; owner_since: string | null }>();
}

async function managerId(fx: Fx): Promise<number> {
  const row = await fx.db.prepare(`SELECT id FROM managers WHERE account_id = ?`).bind(fx.ids.mgrOnly).first<{ id: number }>();
  return Number(row?.id);
}

/** Every admin and manager response that must be identical before and after a reassignment. */
async function adminAndManagerSnapshot(fx: Fx, carId: number): Promise<Record<string, string>> {
  const admin = as(fx, ADMIN);
  const manager = as(fx, MGR_ONLY);
  const mgr = await managerId(fx);
  const paths: [ReturnType<typeof as>, string][] = [
    [admin, `/api/portal/admin/cars/${carId}/report?month=2026-11`],
    [admin, `/api/portal/admin/cars/${carId}/report?month=2026-12`],
    [admin, `/api/portal/admin/cars/${carId}/expenses?month=2026-11`],
    [admin, `/api/portal/admin/managers/${mgr}/ledger?month=2026-11`],
    [admin, `/api/portal/admin/managers/${mgr}/ledger?month=2026-12`],
    [manager, `/api/portal/manager`],
    [manager, `/api/portal/manager/cars/${carId}/statement?month=2026-11`],
    [manager, `/api/portal/manager/cars/${carId}/ledger?month=2026-11`],
  ];
  const out: Record<string, string> = {};
  for (const [env, path] of paths) {
    const res = await call(env, "GET", path);
    assert.equal(res.status, 200, path);
    out[path] = res.text;
  }
  return out;
}

describe("owner-scoped ledger reset on owner change (migration 0021 owner_since)", () => {
  test("helpers: owner start is the later date; owner_since never moves backward", () => {
    assert.equal(ownerStartDate(null, null), "2026-11-01");
    assert.equal(ownerStartDate("2026-11-01", "2026-12-06"), "2026-12-06");
    assert.equal(ownerStartDate("2027-01-01", "2026-12-06"), "2027-01-01");
    assert.equal(ownerStartDate(null, "garbage"), "2026-11-01");
    assert.equal(ownerSinceOnChange(null, "2026-12-06"), "2026-12-06");
    assert.equal(ownerSinceOnChange("2099-01-01", "2026-12-06"), "2099-01-01");
  });

  test("a reassignment: new owner sees nothing before the change; admin and manager views are byte-identical; ledger_start_date untouched", async () => {
    const fx = await seed();
    const car = fx.ids.carA1; // A1 has November trips, expenses, a payout, and a manager assignment
    const today = todayEastern();
    // A trip that ends on the change date counts for the new owner.
    await addTrip(fx.db, car, { id: "AFTER-CHANGE-1", start: today, end: today, payout: 12345 });

    const before = await adminAndManagerSnapshot(fx, car);
    const aBefore = await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${car}/report?month=2026-11`);
    assert.equal(aBefore.status, 200);
    assert.ok((aBefore.data as { monthTotals: { incomeCents: number } }).monthTotals.incomeCents > 0);

    await moveCarOwner(fx.db, car, fx.ids.c, today, fx.ids.adminId);
    const cols = await carCols(fx, car);
    assert.equal(Number(cols?.owner_id), fx.ids.c);
    assert.equal(cols?.owner_since, today);
    assert.equal(cols?.ledger_start_date, null); // the ledger start is not touched

    // Admin and manager: identical responses, so no balance, share, or history moved.
    const after = await adminAndManagerSnapshot(fx, car);
    for (const path of Object.keys(before)) assert.equal(after[path], before[path], path);

    // New owner: nothing from before the change in any owner route.
    const c = as(fx, OWNER_C);
    const nov = await call(c, "GET", `/api/portal/cars/${car}/report?month=2026-11`);
    assert.equal(nov.status, 200);
    const novData = nov.data as { monthTotals: { incomeCents: number; expenseCents: number }; trips: unknown[]; expenses: unknown[] };
    assert.equal(novData.monthTotals.incomeCents, 0);
    assert.equal(novData.monthTotals.expenseCents, 0);
    assert.equal(novData.trips.length, 0);
    assert.equal(novData.expenses.length, 0);
    const now = await call(c, "GET", `/api/portal/cars/${car}/report?month=${today.slice(0, 7)}`);
    const nowData = now.data as { allTime: { incomeCents: number; expenseCents: number } };
    assert.equal(nowData.allTime.incomeCents, 12345); // only the trip ending on the change date
    assert.equal(nowData.allTime.expenseCents, 0);
    const expenses = await call(c, "GET", `/api/portal/cars/${car}/expenses?month=2026-11`);
    assert.deepEqual((expenses.data as { expenses: unknown[] }).expenses, []);
    const statement = await call(c, "GET", `/api/portal/cars/${car}/statement?month=2026-11`);
    assert.equal(statement.status, 200);
    const fleet = await call(c, "GET", `/api/portal/fleet/statement?month=2026-11`);
    assert.equal(fleet.status, 200);
    const overview = await call(c, "GET", "/api/portal/fleet/overview?month=2026-11");
    const o = overview.data as { kpis: { revenueCents: number; loggedExpenseCents: number } };
    assert.equal(o.kpis.revenueCents, 0);
    assert.equal(o.kpis.loggedExpenseCents, 0);
    const detail = await call(c, "GET", `/api/portal/cars/${car}/detail?month=2026-11`);
    assert.equal(detail.status, 200);
    for (const res of [nov, expenses, statement, fleet, overview, detail]) {
      for (const leaked of ["SENTINEL-A-TRIP-1", "A-TRIP-2", "SENTINEL-A-NOTE-OIL", "SENTINEL-A-PAYNOTE", "SENTINEL-A-RECEIPT.pdf"]) {
        assert.ok(!res.text.includes(leaked), `${leaked} leaked to the new owner`);
      }
    }

    // Old owner (Chris 12/6 3:39 PM ET, car history 0022): read-only access to their own window, which
    // ended today. The owner portal v1 pages show the car for November; the trip on the change date is not A's.
    const a = as(fx, OWNER_A);
    const aDetail = await call(a, "GET", `/api/portal/cars/${car}/detail?month=2026-11`);
    assert.equal(aDetail.status, 200);
    assert.ok(aDetail.text.includes("A-TRIP-2"));
    const aNow = await call(a, "GET", `/api/portal/cars/${car}/detail?month=${today.slice(0, 7)}`);
    assert.ok(!aNow.text.includes("AFTER-CHANGE-1"), "the trip on the change date belongs to the new owner");
    const aOverview = await call(a, "GET", "/api/portal/fleet/overview?month=2026-11");
    assert.ok((aOverview.data as { vehicles: { carId: number }[] }).vehicles.some((v) => v.carId === car));
    // Classic per-car owner routes (A1b): the past owner reads their own window, capped at the change date.
    for (const path of [`/api/portal/cars/${car}/report?month=2026-11`, `/api/portal/cars/${car}/expenses`, `/api/portal/cars/${car}/statement?month=2026-11`, `/api/portal/cars/${car}`]) {
      assert.equal((await call(a, "GET", path)).status, 200, path);
    }
    const aAfter = await call(a, "GET", `/api/portal/cars/${car}/report?month=2026-11`);
    assert.ok(aAfter.text.includes("A-TRIP-2"));
    type AllTime = { allTime: { incomeCents: number } };
    assert.equal(
      (aAfter.data as AllTime).allTime.incomeCents,
      (aBefore.data as AllTime).allTime.incomeCents - 12345,
      "the trip on the change date left the past owner's all-time"
    );

    // Stored rows are untouched.
    const trips = await fx.db.prepare(`SELECT COUNT(*) AS n FROM trips WHERE car_id = ?`).bind(car).first<{ n: number }>();
    assert.equal(Number(trips?.n), 7);
  });

  test("edits that keep the owner never set owner_since", async () => {
    const fx = await seed();
    const car = fx.ids.carA2;
    assert.equal((await call(as(fx, ADMIN), "PATCH", `/api/portal/admin/cars/${car}`, { ownerId: fx.ids.a, color: "Silver" })).status, 200);
    assert.equal((await call(as(fx, ADMIN), "PATCH", `/api/portal/admin/cars/${car}`, { color: "Blue" })).status, 200);
    const cols = await carCols(fx, car);
    assert.equal(cols?.owner_since, null);
    assert.equal(cols?.ledger_start_date, null);
  });

  test("a refused owner change leaves a stored owner_since alone", async () => {
    const fx = await seed();
    const car = fx.ids.carA2;
    await fx.db.prepare(`UPDATE cars SET owner_since = '2099-01-01' WHERE id = ?`).bind(car).run();
    const refused = await call(as(fx, ADMIN), "PATCH", `/api/portal/admin/cars/${car}`, { ownerId: fx.ids.b });
    assert.equal(refused.status, 409);
    assert.equal((refused.data as { error: string }).error, "owner_change_requires_transfer");
    const cols = await carCols(fx, car);
    assert.equal(Number(cols?.owner_id), fx.ids.a);
    assert.equal(cols?.owner_since, "2099-01-01");
  });

  test("before migration 0021: owner routes still work, and an owner change is refused (409) with nothing written", async () => {
    // 0022/0023 (car history) come after 0021, so "before 0021" also means before them.
    const fx = await seed({ skip: ["0021_car_owner_since.sql", "0022_car_history.sql", "0023_car_history_backfill.sql", "0049_owner_level_payouts.sql"] });
    const car = fx.ids.carA2;
    const report = await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${car}/report?month=2026-11`);
    assert.equal(report.status, 200);
    assert.equal((report.data as { monthTotals: { incomeCents: number } }).monthTotals.incomeCents, 50000);
    assert.equal((await call(as(fx, OWNER_A), "GET", "/api/portal/fleet/overview?month=2026-11")).status, 200);
    const moved = await call(as(fx, ADMIN), "PATCH", `/api/portal/admin/cars/${car}`, { ownerId: fx.ids.c });
    assert.equal(moved.status, 409);
    assert.equal((moved.data as { error: string }).error, "owner_change_requires_transfer");
    const row = await fx.db.prepare(`SELECT owner_id FROM cars WHERE id = ?`).bind(car).first<{ owner_id: number }>();
    assert.equal(Number(row?.owner_id), fx.ids.a);
    // Same-owner edits still work before 0021.
    assert.equal((await call(as(fx, ADMIN), "PATCH", `/api/portal/admin/cars/${car}`, { color: "Blue" })).status, 200);
  });
});
