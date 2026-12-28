/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies in tests */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { payoutsCarIdIsNullable } from "../../lib/portal/owner-payouts";
import { createMemoryD1, loadMigrationSql } from "./memory-d1";
import { call, DEALER, devEnv, PANAMERICA, requireDb, startLedgerEarly } from "./support";
import { ADMIN, as, moveCarOwner, OWNER_A, OWNER_C, seed } from "./owner-analytics-fixture";

// Issue #60: payouts belong to the owner, including after the storing car is reassigned or removed.
// Synthetic data only.

async function addOwnerCar(env: ReturnType<typeof devEnv>, ownerId: number, n: number): Promise<number> {
  const created = await call(env, "POST", "/api/portal/admin/cars", {
    ownerId,
    year: 2022,
    make: "Toyota",
    model: "Corolla",
    color: "Silver",
    licensePlate: `OWN-${n}`,
    vin: `1PAYCAR${String(n).padStart(10, "0")}`,
  });
  assert.equal(created.status, 201, created.text);
  const id = (created.data?.car as { id: number }).id;
  await startLedgerEarly(env, id);
  return id;
}

describe("migration 0049_owner_level_payouts", () => {
  test("makes car_id nullable, keeps every payout row, and backfills a remaining NULL owner_id", async () => {
    const db = createMemoryD1({ through: "0048" });
    await db.prepare(`INSERT INTO owners (id, name, email, is_admin) VALUES (2, 'Owner Two', 'two@example.test', 0)`).run();
    await db
      .prepare(
        `INSERT INTO cars (owner_id, year, make, model, color, license_plate, vin) VALUES (2, 2022, 'Toyota', 'Corolla', 'Silver', 'MIG-1', '1MIGPAY0000000001')`
      )
      .run();
    const car = (await db.prepare(`SELECT id FROM cars WHERE license_plate = 'MIG-1'`).first<{ id: number }>())!.id;
    await db
      .prepare(
        `INSERT INTO payouts (car_id, period_month, paid_date, amount_cents, note, created_by, owner_id) VALUES (?, '2026-11', '2026-12-01', 1500, 'kept', 1, 2)`
      )
      .bind(car)
      .run();
    await db
      .prepare(
        `INSERT INTO payouts (car_id, period_month, paid_date, amount_cents, created_by) VALUES (?, '2026-11', '2026-12-02', 250, 1)`
      )
      .bind(car)
      .run();
    const before = (await db.prepare(`SELECT id, amount_cents, note FROM payouts ORDER BY id`).all()).results;
    db.exec(loadMigrationSql("0049_owner_level_payouts.sql"));
    assert.equal(await payoutsCarIdIsNullable(db), true);
    const after = (await db.prepare(`SELECT id, amount_cents, note, owner_id, car_id FROM payouts ORDER BY id`).all<{
      id: number;
      amount_cents: number;
      note: string | null;
      owner_id: number;
      car_id: number;
    }>()).results;
    assert.equal(after.length, before.length);
    assert.deepEqual(
      after.map((row) => [row.id, row.amount_cents, row.note]),
      before.map((row: any) => [row.id, row.amount_cents, row.note])
    );
    assert.ok(after.every((row) => Number(row.owner_id) === 2));
    assert.ok(after.every((row) => Number(row.car_id) === car));
    const indexes = (await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'payouts'`).all<{ name: string }>()).results.map(
      (row) => row.name
    );
    for (const name of ["idx_payouts_car_month", "idx_payouts_owner", "idx_payouts_reference"]) assert.ok(indexes.includes(name), name);
  });
});

describe("owner-level payouts survive car reassignment and removal", () => {
  test("reassignment: the payout stays with the owner it was paid to", async () => {
    const fx = await seed();
    const admin = as(fx, ADMIN);
    const paid = await call(admin, "POST", `/api/portal/admin/owners/${fx.ids.a}/payouts`, {
      periodMonth: "2026-11",
      paidDate: "2026-12-06",
      amountCents: 1500,
      note: "owner A payout",
    });
    assert.equal(paid.status, 201, paid.text);
    await moveCarOwner(fx.db, fx.ids.carA1, fx.ids.c, "2026-12-01", fx.ids.adminId);
    const a = await call(as(fx, OWNER_A), "GET", "/api/portal/fleet/statement?month=2026-11");
    assert.equal((a.data?.payouts as { throughMonthCents: number }).throughMonthCents, 21500);
    const c = await call(as(fx, OWNER_C), "GET", "/api/portal/fleet/statement?month=2026-11");
    assert.equal((c.data?.payouts as { throughMonthCents: number }).throughMonthCents, 0);
    const row = await fx.db.prepare(`SELECT owner_id, car_id FROM payouts WHERE id = ?`).bind((paid.data?.payout as { id: number }).id).first<{
      owner_id: number;
      car_id: number;
    }>();
    assert.equal(Number(row?.owner_id), fx.ids.a);
    assert.equal(Number(row?.car_id), fx.ids.carA1);
  });

  test("removal: a mistaken car that only stored owner payouts can be deleted, and the payout stays", async () => {
    const env = devEnv(PANAMERICA);
    await call(env, "POST", "/api/portal/admin/owners", { name: "Dealer Partner", email: DEALER });
    const keeper = await addOwnerCar(env, 2, 1);
    const storage = await addOwnerCar(env, 2, 2);
    // Force the payout onto the higher-id car by recording it, then confirm it is owner-tagged.
    const paid = await call(env, "POST", "/api/portal/admin/owners/2/payouts", {
      periodMonth: "2026-11",
      paidDate: "2026-12-01",
      amountCents: 400,
      note: "fleet payout",
    });
    assert.equal(paid.status, 201, paid.text);
    const payoutId = (paid.data?.payout as { id: number }).id;
    const stored = await requireDb(env)
      .prepare(`SELECT car_id, owner_id FROM payouts WHERE id = ?`)
      .bind(payoutId)
      .first<{ car_id: number; owner_id: number }>();
    assert.equal(Number(stored?.owner_id), 2);
    const anchor = Number(stored?.car_id);
    assert.equal(anchor, Math.min(keeper, storage));

    const removed = await call(env, "DELETE", `/api/portal/admin/cars/${anchor}`);
    assert.equal(removed.status, 200, removed.text);
    const after = await requireDb(env)
      .prepare(`SELECT car_id, owner_id, amount_cents FROM payouts WHERE id = ?`)
      .bind(payoutId)
      .first<{ car_id: number | null; owner_id: number; amount_cents: number }>();
    assert.equal(after?.car_id, null);
    assert.equal(Number(after?.owner_id), 2);
    assert.equal(Number(after?.amount_cents), 400);

    const fleet = await call(env, "GET", `/api/portal/admin/owners/2/fleet-statement?month=2026-11`);
    assert.equal(fleet.status, 200, fleet.text);
    assert.equal((fleet.data?.payouts as { throughMonthCents: number }).throughMonthCents, 400);
    assert.equal((fleet.data?.payouts as { all: { id: number }[] }).all[0].id, payoutId);

    const dealer = { ...env, PORTAL_DEV_EMAIL: DEALER };
    const ownerFleet = await call(dealer, "GET", "/api/portal/fleet/statement?month=2026-11");
    assert.equal((ownerFleet.data?.payouts as { throughMonthCents: number }).throughMonthCents, 400);

    assert.equal((await call(env, "DELETE", `/api/portal/admin/owners/2/payouts/${payoutId}`)).status, 200);
    const gone = await call(env, "GET", `/api/portal/admin/owners/2/fleet-statement?month=2026-11`);
    assert.equal((gone.data?.payouts as { throughMonthCents: number }).throughMonthCents, 0);
  });

  test("before 0049 a car that holds a payout row still cannot be deleted", async () => {
    const env = devEnv(PANAMERICA, { DB: createMemoryD1({ through: "0048" }) });
    await call(env, "POST", "/api/portal/admin/owners", { name: "Dealer Partner", email: DEALER });
    const car = await addOwnerCar(env, 2, 9);
    const paid = await call(env, "POST", "/api/portal/admin/owners/2/payouts", {
      periodMonth: "2026-11",
      paidDate: "2026-12-01",
      amountCents: 100,
    });
    assert.equal(paid.status, 201, paid.text);
    const blocked = await call(env, "DELETE", `/api/portal/admin/cars/${car}`);
    assert.equal(blocked.status, 409, blocked.text);
    assert.equal(blocked.data?.reason, "car_has_payouts");
  });

  test("owner A cannot read or delete owner B's payout after B's storing car is removed", async () => {
    const env = devEnv(PANAMERICA);
    await call(env, "POST", "/api/portal/admin/owners", { name: "Dealer Partner", email: DEALER });
    await addOwnerCar(env, 1, 3);
    const bCar = await addOwnerCar(env, 2, 4);
    const paid = await call(env, "POST", "/api/portal/admin/owners/2/payouts", {
      periodMonth: "2026-11",
      paidDate: "2026-12-01",
      amountCents: 700,
      note: "B only",
    });
    assert.equal(paid.status, 201, paid.text);
    const payoutId = (paid.data?.payout as { id: number }).id;
    assert.equal((await call(env, "DELETE", `/api/portal/admin/cars/${bCar}`)).status, 200);
    const aFleet = await call(env, "GET", "/api/portal/fleet/statement?month=2026-11");
    assert.equal((aFleet.data?.payouts as { throughMonthCents: number }).throughMonthCents, 0);
    assert.ok(!aFleet.text.includes("B only"));
    assert.equal((await call(env, "DELETE", `/api/portal/admin/owners/1/payouts/${payoutId}`)).status, 404);
    const dealer = { ...env, PORTAL_DEV_EMAIL: DEALER };
    assert.equal((await call(dealer, "DELETE", `/api/portal/admin/owners/2/payouts/${payoutId}`)).status, 403);
  });
});
