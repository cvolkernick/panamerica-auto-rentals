import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { call, putW9OnFile } from "./support";
import { ADMIN, as, OWNER_A, OWNER_C, seed } from "./owner-analytics-fixture";

// An owner change or a retirement clears cars.purchase_price_cents in the same atomic batch (the price is the
// outgoing owner's figure). A manager change leaves it. Synthetic data only. Effective date 2026-12-01.

type Fx = Awaited<ReturnType<typeof seed>>;
const DATE = "2026-12-01";
const PRICE_CENTS = 1_650_000;

async function storedPrice(fx: Fx, carId: number): Promise<number | null> {
  const row = await fx.db.prepare(`SELECT purchase_price_cents AS p FROM cars WHERE id = ?`).bind(carId).first<{ p: number | null }>();
  return row?.p === null || row?.p === undefined ? null : Number(row.p);
}

async function setPrice(fx: Fx, email: string, carId: number) {
  const res = await call(as(fx, email), "PATCH", `/api/portal/cars/${carId}`, { purchasePriceCents: PRICE_CENTS });
  assert.equal(res.status, 200, res.text);
  assert.equal(await storedPrice(fx, carId), PRICE_CENTS);
}

/** Pay the outgoing owner whatever November balance is owed, so the $0 rule passes. */
async function settleOwner(fx: Fx, ownerId: number, carId: number, action: string, extra = "") {
  const plan = await call(as(fx, ADMIN), "GET", `/api/portal/admin/cars/${carId}/reconcile?action=${action}&date=${DATE}${extra}`);
  assert.equal(plan.status, 200, plan.text);
  const blockers = (plan.data as { blockers: { code: string; balanceCents?: number }[] }).blockers;
  const owed = blockers.find((b) => b.code === "owner_balance_not_zero")?.balanceCents ?? 0;
  if (owed === 0) return;
  assert.ok(owed > 0);
  await putW9OnFile(as(fx, ADMIN), ownerId);
  const paid = await call(as(fx, ADMIN), "POST", `/api/portal/admin/owners/${ownerId}/payouts`, {
    periodMonth: "2026-11",
    paidDate: "2026-11-30",
    amountCents: owed,
    note: "test settle",
  });
  assert.equal(paid.status, 201, paid.text);
}

describe("purchase price on owner change and retirement", () => {
  test("transfer-owner clears the price; the new owner sees none and no ROI", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    await setPrice(fx, OWNER_A, car);
    await settleOwner(fx, fx.ids.a, car, "transfer-owner", `&ownerId=${fx.ids.c}`);
    const done = await call(as(fx, ADMIN), "POST", `/api/portal/admin/cars/${car}/transfer-owner`, { date: DATE, ownerId: fx.ids.c });
    assert.equal(done.status, 200, done.text);
    assert.equal(await storedPrice(fx, car), null);
    const mine = await call(as(fx, OWNER_C), "GET", `/api/portal/cars/${car}`);
    assert.equal(mine.status, 200, mine.text);
    const seen = mine.data?.car as { purchasePriceCents: number | null; roi: unknown };
    assert.equal(seen.purchasePriceCents, null);
    assert.equal(seen.roi, null);
    // The new owner can set their own price afterwards.
    await setPrice(fx, OWNER_C, car);
  });

  test("retire clears the price", async () => {
    const fx = await seed();
    const car = fx.ids.carAdmin;
    await setPrice(fx, ADMIN, car);
    await settleOwner(fx, fx.ids.adminId, car, "retire");
    const done = await call(as(fx, ADMIN), "POST", `/api/portal/admin/cars/${car}/retire`, { date: DATE, reason: "sold" });
    assert.equal(done.status, 200, done.text);
    assert.equal(await storedPrice(fx, car), null);
  });

  test("a blocked transfer changes nothing, and a manager change keeps the price", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    await setPrice(fx, OWNER_A, car);
    const blocked = await call(as(fx, ADMIN), "POST", `/api/portal/admin/cars/${car}/transfer-owner`, { date: DATE, ownerId: fx.ids.c });
    assert.equal(blocked.status, 409);
    assert.equal(await storedPrice(fx, car), PRICE_CENTS, "a blocked transfer is not a transfer");

    const mgr = Number((await fx.db.prepare(`SELECT id FROM managers WHERE account_id = ?`).bind(fx.ids.mgrOnly).first<{ id: number }>())?.id);
    await setPrice(fx, OWNER_A, fx.ids.carA2);
    const moved = await call(as(fx, ADMIN), "POST", `/api/portal/admin/cars/${fx.ids.carA2}/transfer-manager`, { date: DATE, managerId: mgr });
    assert.equal(moved.status, 200, moved.text);
    assert.equal(await storedPrice(fx, fx.ids.carA2), PRICE_CENTS, "same owner keeps their price");
  });

  test("before 0013 the batch never names the missing column", async () => {
    const fx = await seed({ skip: ["0013_car_purchase_price.sql"] });
    const car = fx.ids.carA1;
    await settleOwner(fx, fx.ids.a, car, "transfer-owner", `&ownerId=${fx.ids.c}`);
    const done = await call(as(fx, ADMIN), "POST", `/api/portal/admin/cars/${car}/transfer-owner`, { date: DATE, ownerId: fx.ids.c });
    assert.equal(done.status, 200, done.text);
  });
});
