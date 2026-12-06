import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { call } from "./support";
import { ADMIN, as, OWNER_A, seed } from "./owner-analytics-fixture";

// Admin car PATCH cannot change owner_id. transfer-owner is the only write path.

type Fx = Awaited<ReturnType<typeof seed>>;

async function snapshot(fx: Fx, carId: number) {
  const car = await fx.db
    .prepare(`SELECT owner_id, owner_since FROM cars WHERE id = ?`)
    .bind(carId)
    .first<{ owner_id: number; owner_since: string | null }>();
  const history = await fx.db
    .prepare(
      `SELECT id, owner_id, start_date, end_date, start_kind, end_kind FROM car_assignment_history WHERE car_id = ? ORDER BY id`
    )
    .bind(carId)
    .all();
  return { ownerId: Number(car?.owner_id), ownerSince: car?.owner_since ?? null, history: history.results };
}

describe("admin car PATCH: owner changes require transfer-owner", () => {
  test("changing owner_id returns 409 and writes nothing (owner, history, owner_since unchanged)", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    const before = await snapshot(fx, car);
    assert.equal(before.ownerId, fx.ids.a);
    const res = await call(as(fx, ADMIN), "PATCH", `/api/portal/admin/cars/${car}`, { ownerId: fx.ids.c, color: "Red" });
    assert.equal(res.status, 409, res.text);
    assert.equal((res.data as { error: string }).error, "owner_change_requires_transfer");
    assert.deepEqual(await snapshot(fx, car), before);
    const row = await call(as(fx, ADMIN), "GET", `/api/portal/admin/cars/${car}`);
    assert.equal((row.data as { car: { color: string } }).car.color, "White");
  });

  test("sending the car's current owner_id still passes, and other fields can be edited", async () => {
    const fx = await seed();
    const car = fx.ids.carA2;
    const before = await snapshot(fx, car);
    const same = await call(as(fx, ADMIN), "PATCH", `/api/portal/admin/cars/${car}`, { ownerId: fx.ids.a, color: "Silver" });
    assert.equal(same.status, 200, same.text);
    const sameCar = (same.data as { car: { ownerId: number; color: string } }).car;
    assert.equal(sameCar.ownerId, fx.ids.a);
    assert.equal(sameCar.color, "Silver");
    const omitted = await call(as(fx, ADMIN), "PATCH", `/api/portal/admin/cars/${car}`, { color: "Blue" });
    assert.equal(omitted.status, 200, omitted.text);
    assert.equal((omitted.data as { car: { ownerId: number; color: string } }).car.ownerId, fx.ids.a);
    assert.equal((omitted.data as { car: { color: string } }).car.color, "Blue");
    const after = await snapshot(fx, car);
    assert.equal(after.ownerId, before.ownerId);
    assert.equal(after.ownerSince, before.ownerSince);
    assert.deepEqual(after.history, before.history);
  });

  test("a non-admin is still refused (403), including when the body asks to change the owner", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    const before = await snapshot(fx, car);
    const owner = as(fx, OWNER_A);
    assert.equal((await call(owner, "PATCH", `/api/portal/admin/cars/${car}`, { color: "Green" })).status, 403);
    const change = await call(owner, "PATCH", `/api/portal/admin/cars/${car}`, { ownerId: fx.ids.c });
    assert.equal(change.status, 403);
    assert.notEqual((change.data as { error: string }).error, "owner_change_requires_transfer");
    assert.deepEqual(await snapshot(fx, car), before);
  });
});
