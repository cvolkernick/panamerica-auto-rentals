import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { carHistory, guardConflictCode, openSegment, ownerChangeStatements, runBatch } from "../../lib/portal/car-history";
import { todayEastern } from "../../lib/portal/ledger";
import { mergePartyWindows } from "../../lib/portal/car-history";
import { dateInWindows, partyCarWindows, partyWindowsForCar, writableWindow } from "../../lib/portal/party-windows";
import { createMemoryD1, loadMigrationSql, type MemoryD1 } from "./memory-d1";
import { call } from "./support";
import {
  ADMIN,
  addCar,
  addExpense,
  addManager,
  addOwner,
  addPayout,
  addTrip,
  as,
  OWNER_A,
  OWNER_C,
  seed,
} from "./owner-analytics-fixture";

// Slice A1 (migrations 0022/0023). Synthetic data only.

async function rejects(p: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(p, (error: unknown) => {
    assert.equal(guardConflictCode(error), code, String(error));
    return true;
  });
}

async function count(db: MemoryD1, sql: string, ...binds: unknown[]): Promise<number> {
  const row = await db.prepare(sql).bind(...binds).first<{ n: number }>();
  return Number(row?.n);
}

/** Move a car to a new owner the way the PATCH route does (history + cars in one batch). */
async function moveOwner(db: MemoryD1, carId: number, ownerId: number, date: string, actorId: number): Promise<void> {
  const segment = await openSegment(db, carId);
  assert.ok(segment && segment !== "missing_table");
  await runBatch(db, [
    ...ownerChangeStatements(db, { segment, newOwnerId: ownerId, date, actorId, reason: "test" }),
    db.prepare(`UPDATE cars SET owner_id = ? WHERE id = ?`).bind(ownerId, carId),
  ]);
}

async function addSnapshot(
  db: MemoryD1,
  carId: number,
  role: "owner" | "manager",
  partyId: number,
  windowStart: string,
  windowEnd: string,
  closedThrough: string,
  by: number
): Promise<void> {
  const history = await db
    .prepare(`SELECT id FROM car_assignment_history WHERE car_id = ? ORDER BY id LIMIT 1`)
    .bind(carId)
    .first<{ id: number }>();
  await db
    .prepare(
      `INSERT INTO car_closing_snapshots (car_id, history_id, role, party_id, window_start, window_end, closed_through_month,
         car_net_cents, pool_balance_cents, income_cents, expense_cents, fee_cents, payouts_cents, statement_json,
         content_sha256, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, '{}', ?, ?)`
    )
    .bind(carId, history?.id, role, partyId, windowStart, windowEnd, closedThrough, "0".repeat(64), by)
    .run();
}

async function managerRowId(db: MemoryD1, accountId: number): Promise<number> {
  return Number((await db.prepare(`SELECT id FROM managers WHERE account_id = ?`).bind(accountId).first<{ id: number }>())?.id);
}

describe("migration 0022 triggers", () => {
  test("a new car gets one open initial segment from the ledger start", async () => {
    const fx = await seed();
    const rows = await carHistory(fx.db, fx.ids.carA1);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].start_kind, "initial");
    assert.equal(rows[0].start_date, "2026-11-01");
    assert.equal(rows[0].end_date, null);
    assert.equal(Number(rows[0].owner_id), fx.ids.a);
  });

  test("owner_id cannot change without a history row for the new owner", async () => {
    const fx = await seed();
    await rejects(fx.db.prepare(`UPDATE cars SET owner_id = ? WHERE id = ?`).bind(fx.ids.c, fx.ids.carA1).run(), "owner_change_requires_history");
    // Non-owner edits are untouched.
    await fx.db.prepare(`UPDATE cars SET color = 'Blue' WHERE id = ?`).bind(fx.ids.carA1).run();
  });

  test("history rows are permanent once closed; a car with records keeps its history", async () => {
    const fx = await seed();
    await moveOwner(fx.db, fx.ids.carA2, fx.ids.c, "2026-12-01", fx.ids.adminId);
    const [closed] = await carHistory(fx.db, fx.ids.carA2);
    assert.equal(closed.end_date, "2026-12-01");
    await rejects(fx.db.prepare(`UPDATE car_assignment_history SET end_date = '2026-12-02' WHERE id = ?`).bind(closed.id).run(), "history_is_permanent");
    await rejects(fx.db.prepare(`UPDATE car_assignment_history SET owner_id = ? WHERE id = ?`).bind(fx.ids.b, closed.id).run(), "history_is_permanent");
    await rejects(fx.db.prepare(`DELETE FROM car_assignment_history WHERE id = ?`).bind(closed.id).run(), "history_is_permanent");
    // The admin car delete maps the refusal to the existing car_has_ledger 409.
    const del = await call(as(fx, ADMIN), "DELETE", `/api/portal/admin/cars/${fx.ids.carA2}`);
    assert.equal(del.status, 409); // car_has_trips (existing pre-check) or car_has_ledger (history guard)
    assert.ok(["car_has_trips", "car_has_ledger"].includes((del.data as { reason: string }).reason));
  });

  test("a mistaken car with no records can still be deleted, history and all", async () => {
    const fx = await seed();
    const car = await addCar(fx.db, fx.ids.a, "X", "MISTAKE-1", "MISTAKE-VIN-000001");
    await moveOwner(fx.db, car, fx.ids.c, todayEastern(), fx.ids.adminId); // same-day correction: zero-length row
    const del = await call(as(fx, ADMIN), "DELETE", `/api/portal/admin/cars/${car}`);
    assert.equal(del.status, 200, del.text);
    assert.equal(await count(fx.db, `SELECT COUNT(*) AS n FROM car_assignment_history WHERE car_id = ?`, car), 0);
  });

  test("closing snapshots are permanent and freeze money rows in their window", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    await addSnapshot(fx.db, car, "owner", fx.ids.a, "2026-11-01", "2026-12-01", "2026-11", fx.ids.adminId);
    await rejects(fx.db.prepare(`UPDATE car_closing_snapshots SET reason = 'x'`).run(), "snapshot_is_permanent");
    await rejects(fx.db.prepare(`DELETE FROM car_closing_snapshots`).run(), "snapshot_is_permanent");
    await rejects(addTrip(fx.db, car, { id: "LATE-1", start: "2026-11-14", end: "2026-11-15", payout: 100 }), "period_closed");
    await rejects(fx.db.prepare(`UPDATE trips SET payout_cents = 1 WHERE external_trip_id = 'A-TRIP-2'`).run(), "period_closed");
    await rejects(fx.db.prepare(`DELETE FROM trips WHERE external_trip_id = 'A-TRIP-2'`).run(), "period_closed");
    await rejects(addExpense(fx.db, car, fx.ids.a, "2026-11-20", "fuel", 100, null), "period_closed");
    await rejects(fx.db.prepare(`DELETE FROM expenses WHERE car_id = ? AND entry_date = '2026-11-04'`).bind(car).run(), "period_closed");
    // Owner payouts are pooled: a November payout for owner A is frozen even on A's other car.
    await rejects(addPayout(fx.db, fx.ids.carA2, fx.ids.adminId, "2026-11", "2026-12-05", 100, null), "period_closed");
    // Outside the window, rows still flow.
    await addTrip(fx.db, car, { id: "DEC-1", start: "2026-12-14", end: "2026-12-15", payout: 100 });
    await addPayout(fx.db, fx.ids.carA2, fx.ids.adminId, "2026-12", "2027-01-05", 100, null);
    // The API maps the trigger to a 409 with the code.
    const res = await call(as(fx, ADMIN), "DELETE", `/api/portal/admin/cars/${car}/expenses/1`);
    assert.equal(res.status, 409);
    assert.equal((res.data as { reason: string }).reason, "period_closed");
  });

  test("a manager snapshot freezes that manager's window and pooled payouts", async () => {
    const fx = await seed();
    const mgr = await managerRowId(fx.db, fx.ids.mgrOnly);
    await addSnapshot(fx.db, fx.ids.carA1, "manager", mgr, "2026-11-01", "2026-12-01", "2026-11", fx.ids.adminId);
    await rejects(fx.db.prepare(`DELETE FROM car_manager_assignments WHERE car_id = ? AND manager_id = ?`).bind(fx.ids.carA1, mgr).run(), "history_is_permanent");
    await rejects(
      fx.db.prepare(`INSERT INTO manager_payouts (manager_id, date, amount_cents, created_by) VALUES (?, '2026-11-30', 100, ?)`).bind(mgr, fx.ids.adminId).run(),
      "period_closed"
    );
    await fx.db.prepare(`INSERT INTO manager_payouts (manager_id, date, amount_cents, created_by) VALUES (?, '2026-12-02', 100, ?)`).bind(mgr, fx.ids.adminId).run();
  });

  test("retirement needs a closed retire segment; a retired car takes no new rows and cannot be un-retired", async () => {
    const fx = await seed();
    const car = fx.ids.carA2;
    await rejects(fx.db.prepare(`UPDATE cars SET status = 'retired', retired_at = '2026-12-01' WHERE id = ?`).bind(car).run(), "retire_requires_history");
    await fx.db
      .prepare(`UPDATE car_assignment_history SET end_date = '2026-12-01', end_kind = 'retire', closed_by = ? WHERE car_id = ? AND end_date IS NULL`)
      .bind(fx.ids.adminId, car)
      .run();
    await fx.db.prepare(`UPDATE cars SET status = 'retired', retired_at = '2026-12-01', retired_reason = 'sold' WHERE id = ?`).bind(car).run();
    await rejects(addTrip(fx.db, car, { id: "RET-1", start: "2026-12-10", end: "2026-12-11", payout: 1 }), "car_retired");
    await rejects(addExpense(fx.db, car, fx.ids.a, "2026-12-10", "fuel", 1, null), "car_retired");
    await rejects(fx.db.prepare(`UPDATE cars SET status = 'active', retired_at = NULL WHERE id = ?`).bind(car).run(), "retire_requires_history");
    // Its records are all still there.
    assert.equal(await count(fx.db, `SELECT COUNT(*) AS n FROM trips WHERE car_id = ?`, car), 1);
  });

  test("owner repayments: append-only, reversal only of a matching entry, no account numbers", async () => {
    const fx = await seed();
    const insert = (amount: number, note: string, reverses: number | null = null, owner = fx.ids.a) =>
      fx.db
        .prepare(`INSERT INTO owner_repayments (owner_id, car_id, received_date, amount_cents, reverses_id, method_note, recorded_by) VALUES (?, ?, '2026-12-05', ?, ?, ?, ?)`)
        .bind(owner, fx.ids.carA1, amount, reverses, note, fx.ids.adminId)
        .run();
    const first = Number((await insert(5000, "Zelle")).meta.last_row_id);
    await rejects(fx.db.prepare(`UPDATE owner_repayments SET amount_cents = 1 WHERE id = ?`).bind(first).run(), "repayment_is_permanent");
    await rejects(fx.db.prepare(`DELETE FROM owner_repayments WHERE id = ?`).bind(first).run(), "repayment_is_permanent");
    await assert.rejects(insert(-5000, "negative without reversal"), /CHECK constraint/);
    await assert.rejects(insert(100, "acct 123456789"), /CHECK constraint/);
    await rejects(insert(-4000, "wrong amount", first), "repayment_reversal_mismatch");
    await rejects(insert(-5000, "wrong owner", first, fx.ids.b), "repayment_reversal_mismatch");
    await insert(-5000, "entered twice", first);
    await assert.rejects(insert(-5000, "second reversal", first), /UNIQUE/);
    assert.equal(await count(fx.db, `SELECT SUM(amount_cents) AS n FROM owner_repayments WHERE owner_id = ?`, fx.ids.a), 0);
  });
});

describe("migration 0023 backfill on a production-shaped fixture (7 cars)", () => {
  const CREATED = "2026-11-20T15:00:00.000Z";

  async function prodShaped(): Promise<{ db: MemoryD1; cars: number[]; mgr: number }> {
    const db = createMemoryD1({ through: "0021" });
    const admin = Number((await db.prepare(`SELECT id FROM owners WHERE is_admin = 1 ORDER BY id LIMIT 1`).first<{ id: number }>())?.id);
    const owners = [
      await addOwner(db, "Owner One", "one@example.test"),
      await addOwner(db, "Owner Two", "two@example.test"),
      await addOwner(db, "Owner Three", "three@example.test"),
      await addOwner(db, "Owner Four", "four@example.test"),
    ];
    const layout = [0, 0, 0, 1, 1, 2, 3]; // 3 / 2 / 1 / 1 cars
    const cars: number[] = [];
    for (const [i, o] of layout.entries()) cars.push(await addCar(db, owners[o], `P${i}`, `PLATE-${i}`, `PRODVIN-${String(i).padStart(9, "0")}`));
    await db.prepare(`UPDATE cars SET created_at = ?`).bind(CREATED).run();
    const mgr = await addManager(db, "Manager", null, admin);
    const assign = (car: number, start: string) =>
      db.prepare(`INSERT INTO car_manager_assignments (car_id, manager_id, start_date, created_by) VALUES (?, ?, ?, ?)`).bind(car, mgr, start, admin).run();
    // car0: trips from October, manager from 11/01 -> split. car1: first record 11/01 = manager start -> one row.
    await addTrip(db, cars[0], { id: "P0-OCT", start: "2026-10-20", end: "2026-10-22", payout: 1000 });
    await addTrip(db, cars[0], { id: "P0-NOV", start: "2026-11-05", end: "2026-11-07", payout: 1000 });
    await assign(cars[0], "2026-11-01");
    await addTrip(db, cars[1], { id: "P1-NOV", start: "2026-11-01", end: "2026-11-03", payout: 1000 });
    await assign(cars[1], "2026-11-01");
    // car2: expense 11/05, manager from 12/01 -> split from the 11/01 ledger start. car3: manager from creation day 11/20 -> split.
    await addExpense(db, cars[2], owners[0], "2026-11-05", "fuel", 500, null);
    await assign(cars[2], "2026-12-01");
    await assign(cars[3], "2026-11-20");
    // car4: manager 11/01, created 11/20 -> first is 11/01, one row.
    await assign(cars[4], "2026-11-01");
    // car5: no manager, a September trip. car6: nothing at all.
    await addTrip(db, cars[5], { id: "P5-SEP", start: "2026-09-15", end: "2026-09-18", payout: 1000 });
    return { db, cars, mgr };
  }

  function applyA1(db: MemoryD1): void {
    db.exec(loadMigrationSql("0022_car_history.sql"));
    db.exec(loadMigrationSql("0023_car_history_backfill.sql"));
  }

  test("one open segment per car, manager rows match, split where the manager came later", async () => {
    const { db, cars, mgr } = await prodShaped();
    applyA1(db);
    assert.equal(await count(db, `SELECT COUNT(*) AS n FROM car_assignment_history WHERE end_date IS NULL`), 7);
    assert.equal(await count(db, `SELECT COUNT(*) AS n FROM car_assignment_history WHERE end_date IS NULL AND manager_id = ?`, mgr), 5);
    assert.equal(await count(db, `SELECT COUNT(*) AS n FROM car_assignment_history`), 10);
    const rows = async (car: number) =>
      (await db.prepare(`SELECT start_date, end_date, manager_id, start_kind, end_kind FROM car_assignment_history WHERE car_id = ? ORDER BY start_date`).bind(car).all<Record<string, unknown>>()).results.map((r) => ({ ...r }));
    assert.deepEqual(await rows(cars[0]), [
      { start_date: "2026-10-20", end_date: "2026-11-01", manager_id: null, start_kind: "backfill", end_kind: "manager_transfer" },
      { start_date: "2026-11-01", end_date: null, manager_id: mgr, start_kind: "backfill", end_kind: null },
    ]);
    assert.deepEqual(await rows(cars[1]), [{ start_date: "2026-11-01", end_date: null, manager_id: mgr, start_kind: "backfill", end_kind: null }]);
    assert.deepEqual((await rows(cars[2])).map((r) => [r.start_date, r.end_date, r.manager_id]), [
      ["2026-11-01", "2026-12-01", null], // ledger start (11/01) is earlier than the 11/05 expense
      ["2026-12-01", null, mgr],
    ]);
    assert.deepEqual((await rows(cars[3])).map((r) => [r.start_date, r.end_date, r.manager_id]), [
      ["2026-11-01", "2026-11-20", null],
      ["2026-11-20", null, mgr],
    ]);
    assert.deepEqual((await rows(cars[4])).map((r) => [r.start_date, r.end_date, r.manager_id]), [["2026-11-01", null, mgr]]);
    assert.deepEqual((await rows(cars[5])).map((r) => [r.start_date, r.manager_id]), [["2026-09-15", null]]);
    assert.deepEqual((await rows(cars[6])).map((r) => [r.start_date, r.manager_id]), [["2026-11-01", null]]);
    // Owners match cars.owner_id on every open row.
    assert.equal(
      await count(db, `SELECT COUNT(*) AS n FROM car_assignment_history h JOIN cars c ON c.id = h.car_id WHERE h.end_date IS NULL AND h.owner_id <> c.owner_id`),
      0
    );
  });

  test("idempotent: a second run adds nothing", async () => {
    const { db } = await prodShaped();
    applyA1(db);
    db.exec(loadMigrationSql("0023_car_history_backfill.sql"));
    assert.equal(await count(db, `SELECT COUNT(*) AS n FROM car_assignment_history`), 10);
    assert.equal(await count(db, `SELECT cars_without_history AS n FROM car_history_backfill_runs ORDER BY id DESC LIMIT 1`), 0);
  });

  test("existing payouts get the storing car's owner", async () => {
    const { db, cars } = await prodShaped();
    await addPayout(db, cars[3], 1, "2026-11", "2026-12-05", 1000, null);
    applyA1(db);
    assert.equal(await count(db, `SELECT COUNT(*) AS n FROM payouts WHERE owner_id IS NULL`), 0);
    assert.equal(
      await count(db, `SELECT COUNT(*) AS n FROM payouts p JOIN cars c ON c.id = p.car_id WHERE p.owner_id = c.owner_id`),
      1
    );
  });

  test("guard: a closed manager assignment or an owner_since aborts before any write", async () => {
    for (const setup of ["closed", "owner_since"] as const) {
      const { db, cars } = await prodShaped();
      if (setup === "closed") await db.prepare(`UPDATE car_manager_assignments SET end_date = '2026-11-25' WHERE car_id = ?`).bind(cars[4]).run();
      else await db.prepare(`UPDATE cars SET owner_since = '2026-11-25' WHERE id = ?`).bind(cars[0]).run();
      db.exec(loadMigrationSql("0022_car_history.sql"));
      assert.throws(() => db.exec(loadMigrationSql("0023_car_history_backfill.sql")), /CHECK constraint/);
      assert.equal(await count(db, `SELECT COUNT(*) AS n FROM car_assignment_history`), 0, setup);
    }
  });
});

describe("admin car PATCH records the owner change", () => {
  test("history close + open, owner_since, legacy payouts pinned; a same-day correction stays on record", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    const today = todayEastern();
    const moved = await call(as(fx, ADMIN), "PATCH", `/api/portal/admin/cars/${car}`, { ownerId: fx.ids.c });
    assert.equal(moved.status, 200, moved.text);
    let rows = await carHistory(fx.db, car);
    assert.deepEqual(
      rows.map((r) => [Number(r.owner_id), r.start_date, r.end_date, r.start_kind, r.end_kind, r.closed_by === null ? null : Number(r.closed_by)]),
      [
        [fx.ids.a, "2026-11-01", today, "initial", "owner_transfer", fx.ids.adminId],
        [fx.ids.c, today, null, "owner_transfer", null, null],
      ]
    );
    assert.equal(Number(rows[1].created_by), fx.ids.adminId);
    assert.equal(await count(fx.db, `SELECT COUNT(*) AS n FROM payouts WHERE car_id = ? AND owner_id = ?`, car, fx.ids.a), 1);
    // Wrong owner picked: move it again the same day. The mistaken segment is kept, zero-length.
    assert.equal((await call(as(fx, ADMIN), "PATCH", `/api/portal/admin/cars/${car}`, { ownerId: fx.ids.b })).status, 200);
    rows = await carHistory(fx.db, car);
    assert.equal(rows.length, 3);
    assert.deepEqual([rows[1].start_date, rows[1].end_date], [today, today]);
    assert.equal(Number(rows[2].owner_id), fx.ids.b);
  });

  test("0022 applied but 0023 not yet: an owner change is refused (409 migration_pending)", async () => {
    const db = createMemoryD1({ through: "0021" });
    const owner = await addOwner(db, "Owner", "o@example.test");
    const other = await addOwner(db, "Other", "x@example.test");
    const car = await addCar(db, owner, "M", "MP-1", "MPVIN-0000000001");
    db.exec(loadMigrationSql("0022_car_history.sql"));
    const env = { DB: db, PORTAL_DEV_AUTH: "1", PORTAL_DEV_EMAIL: ADMIN };
    const res = await call(env, "PATCH", `/api/portal/admin/cars/${car}`, { ownerId: other });
    assert.equal(res.status, 409);
    assert.equal((res.data as { reason: string }).reason, "migration_pending");
    assert.equal((await call(env, "PATCH", `/api/portal/admin/cars/${car}`, { color: "Blue" })).status, 200);
  });
});

describe("payouts belong to the owner they were paid to (payouts.owner_id)", () => {
  test("a car changing owner keeps the old owner's payouts with the old owner", async () => {
    const fx = await seed();
    const admin = as(fx, ADMIN);
    // One legacy row (owner_id NULL, from the fixture) plus one recorded through the API (owner_id set).
    const paid = await call(admin, "POST", `/api/portal/admin/owners/${fx.ids.a}/payouts`, {
      periodMonth: "2026-11",
      paidDate: "2026-12-06",
      amountCents: 1500,
      note: "API payout",
    });
    assert.equal(paid.status, 201, paid.text);
    assert.equal(await count(fx.db, `SELECT COUNT(*) AS n FROM payouts WHERE owner_id = ?`, fx.ids.a), 1);
    const before = await call(as(fx, OWNER_A), "GET", "/api/portal/fleet/statement?month=2026-11");
    const beforePaid = (before.data?.payouts as { throughMonthCents: number }).throughMonthCents;
    assert.equal(beforePaid, 21500);

    // Both payouts sit on car A1 (A's lowest id). Move A1 to owner C.
    assert.equal((await call(admin, "PATCH", `/api/portal/admin/cars/${fx.ids.carA1}`, { ownerId: fx.ids.c })).status, 200);

    const a = await call(as(fx, OWNER_A), "GET", "/api/portal/fleet/statement?month=2026-11");
    assert.equal((a.data?.payouts as { throughMonthCents: number }).throughMonthCents, 21500);
    const c = await call(as(fx, OWNER_C), "GET", "/api/portal/fleet/statement?month=2026-11");
    assert.equal((c.data?.payouts as { throughMonthCents: number }).throughMonthCents, 0);
    assert.ok(!c.text.includes("SENTINEL-A-PAYNOTE") && !c.text.includes("API payout"));
    // Admin view of each owner agrees.
    const adminA = await call(admin, "GET", `/api/portal/admin/owners/${fx.ids.a}/fleet-statement?month=2026-11`);
    assert.equal(adminA.status, 200);
    assert.equal((adminA.data?.payouts as { throughMonthCents: number }).throughMonthCents, 21500);
    const adminC = await call(admin, "GET", `/api/portal/admin/owners/${fx.ids.c}/fleet-statement?month=2026-11`);
    assert.equal((adminC.data?.payouts as { throughMonthCents: number }).throughMonthCents, 0);
    // Owner analytics: A's paid total is unchanged, C has none.
    const aOverview = await call(as(fx, OWNER_A), "GET", "/api/portal/fleet/overview?month=2026-11");
    assert.equal((aOverview.data as { snapshot: { payout: { paidCents: number } } }).snapshot.payout.paidCents, 21500);
    const cOverview = await call(as(fx, OWNER_C), "GET", "/api/portal/fleet/overview?month=2026-11");
    assert.equal((cOverview.data as { snapshot: { payout: { paidCents: number } } }).snapshot.payout.paidCents, 0);
    // Deleting A's API payout still works from A's admin route even though its car is now C's.
    const id = (paid.data?.payout as { id: number }).id;
    assert.equal((await call(admin, "DELETE", `/api/portal/admin/owners/${fx.ids.a}/payouts/${id}`)).status, 200);
  });

  test("past owner: read-only window on the owner portal v1 pages (classic routes: see classic-owner-windows tests)", async () => {
    const fx = await seed();
    const car = fx.ids.carA1;
    assert.equal((await call(as(fx, ADMIN), "PATCH", `/api/portal/admin/cars/${car}`, { ownerId: fx.ids.c })).status, 200);
    const a = as(fx, OWNER_A);
    const detail = await call(a, "GET", `/api/portal/cars/${car}/detail?month=2026-11`);
    assert.equal(detail.status, 200);
    assert.ok(detail.text.includes("A-TRIP-2"));
    // The receipt on A's November expense stays openable by A (inside A's window), never by C.
    const file = await call(a, "GET", `/api/portal/files/${fx.ids.fileA}`);
    assert.notEqual(file.status, 404);
    assert.equal((await call(as(fx, OWNER_C), "GET", `/api/portal/files/${fx.ids.fileA}`)).status, 404);
    // A past owner cannot write: the purchase price PATCH is refused (409 read_only, A1b).
    const write = await call(a, "PATCH", `/api/portal/cars/${car}`, { purchasePriceCents: 100 });
    assert.equal(write.status, 409);
    assert.equal((write.data as { reason: string }).reason, "read_only");
  });
});

describe("partyCarWindows (the central access helper)", () => {
  test("past owner: read-only, only their window; new owner: from their start; manager windows", async () => {
    const fx = await seed();
    const mgr = await managerRowId(fx.db, fx.ids.mgrOnly);
    await moveOwner(fx.db, fx.ids.carA1, fx.ids.c, "2026-12-01", fx.ids.adminId);

    const a = await partyCarWindows(fx.db, "owner", fx.ids.a);
    assert.deepEqual(a, [
      { carId: fx.ids.carA1, start: "2026-11-01", end: "2026-12-01", readOnly: true },
      { carId: fx.ids.carA2, start: "2026-11-01", end: null, readOnly: false },
    ]);
    const c = await partyWindowsForCar(fx.db, "owner", fx.ids.c, fx.ids.carA1);
    assert.deepEqual(c, [{ carId: fx.ids.carA1, start: "2026-12-01", end: null, readOnly: false }]);
    assert.equal(dateInWindows(c, "2026-11-30"), false);
    assert.equal(dateInWindows(c, "2026-12-01"), true);
    assert.equal(writableWindow(a.filter((w) => w.carId === fx.ids.carA1)), null);
    assert.ok(writableWindow(c));
    // Manager windows come from the manager's dated assignments (the owner change does not touch them).
    assert.deepEqual(await partyCarWindows(fx.db, "manager", mgr), [
      { carId: fx.ids.carA1, start: "2026-11-01", end: null, readOnly: false },
      { carId: fx.ids.carB1, start: "2026-11-01", end: null, readOnly: false },
    ]);
  });

  test("merge rules: consecutive same-party segments join, zero-length drops, retired is read-only", () => {
    const base = { ledger_start_date: null, status: "active" };
    assert.deepEqual(
      mergePartyWindows([
        { car_id: 1, start_date: "2026-10-20", end_date: "2026-11-01", first_start: "2026-10-20", ...base },
        { car_id: 1, start_date: "2026-11-01", end_date: "2027-01-01", first_start: "2026-10-20", ...base },
        { car_id: 2, start_date: "2026-12-06", end_date: "2026-12-06", first_start: "2026-11-01", ...base },
        { car_id: 3, start_date: "2026-11-01", end_date: "2027-02-01", first_start: "2026-11-01", ledger_start_date: null, status: "retired" },
        { car_id: 4, start_date: "2026-11-01", end_date: null, first_start: "2026-11-01", ledger_start_date: "2027-03-01", status: "active" },
      ]),
      [
        { carId: 1, start: "2026-11-01", end: "2027-01-01", readOnly: true },
        { carId: 3, start: "2026-11-01", end: "2027-02-01", readOnly: true },
        { carId: 4, start: "2027-03-01", end: null, readOnly: false },
      ]
    );
  });

  test("manager windows: a past manager keeps a read-only window bounded by their assignment dates", async () => {
    const db = createMemoryD1({ through: "0021" });
    const owner = await addOwner(db, "Owner", "o@example.test");
    const m1 = await addManager(db, "M1", null, 1);
    const m2 = await addManager(db, "M2", null, 1);
    const car = await addCar(db, owner, "H", "HIST-1", "HISTVIN-000000001");
    await db.prepare(`INSERT INTO car_manager_assignments (car_id, manager_id, start_date, end_date, created_by) VALUES (?, ?, '2026-11-01', NULL, 1)`).bind(car, m1).run();
    db.exec(loadMigrationSql("0022_car_history.sql"));
    db.exec(loadMigrationSql("0023_car_history_backfill.sql"));
    // A manager transfer at 2027-01-01 (A2 writes this in one batch; here by hand): assignment + history.
    await db.prepare(`UPDATE car_manager_assignments SET end_date = '2027-01-01' WHERE car_id = ? AND end_date IS NULL`).bind(car).run();
    await db.prepare(`INSERT INTO car_manager_assignments (car_id, manager_id, start_date, created_by) VALUES (?, ?, '2027-01-01', 1)`).bind(car, m2).run();
    await db.prepare(`UPDATE car_assignment_history SET end_date = '2027-01-01', end_kind = 'manager_transfer', closed_by = 1 WHERE car_id = ? AND end_date IS NULL`).bind(car).run();
    await db.prepare(`INSERT INTO car_assignment_history (car_id, owner_id, manager_id, start_date, start_kind, created_by) VALUES (?, ?, ?, '2027-01-01', 'manager_transfer', 1)`).bind(car, owner, m2).run();
    assert.deepEqual(await partyCarWindows(db, "manager", m1), [{ carId: car, start: "2026-11-01", end: "2027-01-01", readOnly: true }]);
    assert.deepEqual(await partyCarWindows(db, "manager", m2), [{ carId: car, start: "2027-01-01", end: null, readOnly: false }]);
    // The owner's two segments (manager changed) merge into one open window.
    assert.deepEqual(await partyCarWindows(db, "owner", owner), [{ carId: car, start: "2026-11-01", end: null, readOnly: false }]);
    // Retiring the car makes even an open manager window read-only.
    await db.prepare(`UPDATE car_assignment_history SET end_date = '2027-02-01', end_kind = 'retire', closed_by = 1 WHERE car_id = ? AND end_date IS NULL`).bind(car).run();
    await db.prepare(`UPDATE cars SET status = 'retired', retired_at = '2027-02-01' WHERE id = ?`).bind(car).run();
    assert.deepEqual(await partyCarWindows(db, "manager", m2), [{ carId: car, start: "2027-01-01", end: null, readOnly: true }]);
  });

  test("retired car: the last owner keeps a read-only window", async () => {
    const fx = await seed();
    await fx.db.prepare(`UPDATE car_assignment_history SET end_date = '2026-12-01', end_kind = 'retire', closed_by = ? WHERE car_id = ? AND end_date IS NULL`).bind(fx.ids.adminId, fx.ids.carA2).run();
    await fx.db.prepare(`UPDATE cars SET status = 'retired', retired_at = '2026-12-01' WHERE id = ?`).bind(fx.ids.carA2).run();
    const w = await partyWindowsForCar(fx.db, "owner", fx.ids.a, fx.ids.carA2);
    assert.deepEqual(w, [{ carId: fx.ids.carA2, start: "2026-11-01", end: "2026-12-01", readOnly: true }]);
    assert.equal(writableWindow(w), null);
  });

  test("before 0022 it falls back to today's rules", async () => {
    const fx = await seed({ skip: ["0022_car_history.sql", "0023_car_history_backfill.sql"] });
    assert.deepEqual(await partyWindowsForCar(fx.db, "owner", fx.ids.a, fx.ids.carA1), [
      { carId: fx.ids.carA1, start: "2026-11-01", end: null, readOnly: false },
    ]);
    const mgr = await managerRowId(fx.db, fx.ids.mgrOnly);
    assert.deepEqual(await partyCarWindows(fx.db, "manager", mgr), [
      { carId: fx.ids.carA1, start: "2026-11-01", end: null, readOnly: false },
      { carId: fx.ids.carB1, start: "2026-11-01", end: null, readOnly: false },
    ]);
  });
});
