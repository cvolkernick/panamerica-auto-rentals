import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { guardConflictCode } from "../../lib/portal/car-history";
import { closedPeriodLines } from "../../lib/portal/import-closed-periods";
import { call, putW9OnFile } from "./support";
import { addTrip, ADMIN, as, MGR_ONLY, OWNER_A, OWNER_C, seed } from "./owner-analytics-fixture";

// Car history slice A2: reconcile, transfer-owner / transfer-manager / retire, owner repayments, manager
// route history sync, import pre-filter. Synthetic data only. Effective date 2026-12-01 closes November.

type Fx = Awaited<ReturnType<typeof seed>>;
type Plan = {
  ok: boolean;
  blockers: { code: string; balanceCents?: number; endingOwedCents?: number }[];
  warnings: { code: string; trips?: { externalTripId: string }[] }[];
  snapshots: { role: string; poolBalanceCents: number; windowStart: string; windowEnd: string }[];
};

const DATE = "2026-12-01";

async function count(fx: Fx, sql: string, ...binds: unknown[]): Promise<number> {
  return Number((await fx.db.prepare(sql).bind(...binds).first<{ n: number }>())?.n);
}

function codes(plan: Plan): string[] {
  return plan.blockers.map((b) => b.code).sort();
}

async function reconcile(fx: Fx, carId: number, query: string): Promise<Plan> {
  const res = await call(as(fx, ADMIN), "GET", `/api/portal/admin/cars/${carId}/reconcile?${query}`);
  assert.equal(res.status, 200, res.text);
  return res.data as unknown as Plan;
}

/** Record whatever payout brings the owner's November balance to `target` (cents). */
async function payOwnerTo(fx: Fx, ownerId: number, carId: number, target = 0): Promise<void> {
  const plan = await reconcile(fx, carId, `action=transfer-owner&date=${DATE}&ownerId=${fx.ids.c}`);
  const balance = plan.blockers.find((b) => b.code === "owner_balance_not_zero")?.balanceCents ?? 0;
  const amount = balance - target;
  if (amount === 0) return;
  assert.ok(amount > 0, `need a positive payout, got ${amount}`);
  await putW9OnFile(as(fx, ADMIN), ownerId);
  const paid = await call(as(fx, ADMIN), "POST", `/api/portal/admin/owners/${ownerId}/payouts`, {
    periodMonth: "2026-11",
    paidDate: "2026-11-30",
    amountCents: amount,
    note: "test settle",
  });
  assert.equal(paid.status, 201, paid.text);
}

async function repay(fx: Fx, ownerId: number, amountCents: number, env = as(fx, ADMIN)) {
  return call(env, "POST", `/api/portal/admin/owners/${ownerId}/repayments`, {
    amountCents,
    receivedDate: "2026-12-03",
    methodNote: "Zelle",
  });
}

describe("reconcile (dry run)", () => {
  test("lists every blocker and writes nothing", async () => {
    const fx = await seed();
    const before = await count(fx, `SELECT COUNT(*) AS n FROM car_assignment_history`);
    const plan = await reconcile(fx, fx.ids.carA1, `action=retire&date=${DATE}`);
    assert.equal(plan.ok, false);
    // A1: owner A is owed November money, the manager has an unpaid share, and A-TRIP-5 (12/10) is after the date.
    assert.deepEqual(codes(plan), ["manager_balance_not_zero", "owner_balance_not_zero", "rows_after_retire_date"]);
    assert.ok((plan.blockers.find((b) => b.code === "owner_balance_not_zero")?.balanceCents ?? 0) > 0);
    assert.equal(await count(fx, `SELECT COUNT(*) AS n FROM car_assignment_history`), before);
    assert.equal(await count(fx, `SELECT COUNT(*) AS n FROM car_closing_snapshots`), 0);
  });

  test("validation and date blockers: month start only, not in the future, not the same owner", async () => {
    const fx = await seed();
    const admin = as(fx, ADMIN);
    const car = fx.ids.carA1;
    assert.equal((await call(admin, "GET", `/api/portal/admin/cars/${car}/reconcile?action=transfer-owner&date=2026-12-15&ownerId=${fx.ids.c}`)).status, 400);
    assert.equal((await call(admin, "GET", `/api/portal/admin/cars/${car}/reconcile?action=nope&date=${DATE}`)).status, 400);
    assert.equal((await call(admin, "GET", `/api/portal/admin/cars/${car}/reconcile?action=transfer-owner&date=${DATE}&ownerId=999`)).status, 400);
    const future = await reconcile(fx, car, `action=transfer-owner&date=2099-01-01&ownerId=${fx.ids.c}`);
    assert.ok(codes(future).includes("date_in_future"));
    const early = await reconcile(fx, car, `action=transfer-owner&date=2026-11-01&ownerId=${fx.ids.c}`);
    assert.ok(codes(early).includes("date_not_after_current_segment"));
    const same = await reconcile(fx, car, `action=transfer-owner&date=${DATE}&ownerId=${fx.ids.a}`);
    assert.ok(codes(same).includes("same_owner"));
  });

  test("a trip straddling the date warns and never blocks", async () => {
    const fx = await seed();
    await addTrip(fx.db, fx.ids.carA2, { id: "STRADDLE-1", start: "2026-11-29", end: "2026-12-02", payout: 1000 });
    await payOwnerTo(fx, fx.ids.a, fx.ids.carA2);
    const plan = await reconcile(fx, fx.ids.carA2, `action=transfer-owner&date=${DATE}&ownerId=${fx.ids.c}`);
    assert.deepEqual(plan.blockers, []);
    assert.equal(plan.ok, true);
    const warn = plan.warnings.find((w) => w.code === "trips_straddle_date");
    assert.ok(warn?.trips?.some((t) => t.externalTripId === "STRADDLE-1"));
    const done = await call(as(fx, ADMIN), "POST", `/api/portal/admin/cars/${fx.ids.carA2}/transfer-owner`, { date: DATE, ownerId: fx.ids.c });
    assert.equal(done.status, 200, done.text);
  });
});

describe("transfer-owner", () => {
  test("blocked (409, full list) until the balance is $0; then one atomic batch with a closing snapshot", async () => {
    const fx = await seed();
    const admin = as(fx, ADMIN);
    const car = fx.ids.carA1;
    const blocked = await call(admin, "POST", `/api/portal/admin/cars/${car}/transfer-owner`, { date: DATE, ownerId: fx.ids.c });
    assert.equal(blocked.status, 409);
    assert.equal((blocked.data as { reason: string }).reason, "blocked");
    assert.deepEqual(codes(blocked.data as unknown as Plan), ["owner_balance_not_zero"]);
    assert.equal(await count(fx, `SELECT COUNT(*) AS n FROM car_closing_snapshots`), 0);

    await payOwnerTo(fx, fx.ids.a, car);
    const done = await call(admin, "POST", `/api/portal/admin/cars/${car}/transfer-owner`, { date: DATE, ownerId: fx.ids.c, reason: "sold to C" });
    assert.equal(done.status, 200, done.text);
    const owner = await fx.db.prepare(`SELECT owner_id FROM cars WHERE id = ?`).bind(car).first<{ owner_id: number }>();
    assert.equal(Number(owner?.owner_id), fx.ids.c);
    const snap = await fx.db
      .prepare(`SELECT role, party_id, window_start, window_end, closed_through_month, pool_balance_cents, length(content_sha256) AS l FROM car_closing_snapshots WHERE car_id = ?`)
      .bind(car)
      .first<Record<string, unknown>>();
    assert.deepEqual({ ...snap }, {
      role: "owner",
      party_id: fx.ids.a,
      window_start: "2026-11-01",
      window_end: DATE,
      closed_through_month: "2026-11",
      pool_balance_cents: 0,
      l: 64,
    });
    const open = await fx.db.prepare(`SELECT owner_id, start_date, start_kind FROM car_assignment_history WHERE car_id = ? AND end_date IS NULL`).bind(car).first<Record<string, unknown>>();
    assert.deepEqual({ ...open }, { owner_id: fx.ids.c, start_date: DATE, start_kind: "owner_transfer" });
    // November is frozen for this car now: a late November trip is refused by the database.
    await assert.rejects(addTrip(fx.db, car, { id: "LATE-NOV", start: "2026-11-20", end: "2026-11-21", payout: 100 }), (e: unknown) => guardConflictCode(e) === "period_closed");
    // A sees their window read-only; C sees nothing before 12/01.
    const a = await call(as(fx, OWNER_A), "GET", `/api/portal/cars/${car}/report?month=2026-11`);
    assert.equal(a.status, 200);
    const c = await call(as(fx, OWNER_C), "GET", `/api/portal/cars/${car}/report?month=2026-11`);
    assert.ok(!c.text.includes("SENTINEL-A-TRIP-1"));
  });

  test("negative balance: partial repayment still blocks, full repayment unblocks; no waiver path", async () => {
    const fx = await seed();
    const admin = as(fx, ADMIN);
    const car = fx.ids.carA1;
    await payOwnerTo(fx, fx.ids.a, car, -5000); // overpaid by $50: A owes 5,000
    let plan = await reconcile(fx, car, `action=transfer-owner&date=${DATE}&ownerId=${fx.ids.c}`);
    assert.equal(plan.blockers.find((b) => b.code === "owner_balance_not_zero")?.balanceCents, -5000);

    assert.equal((await repay(fx, fx.ids.a, 2000)).status, 201);
    plan = await reconcile(fx, car, `action=transfer-owner&date=${DATE}&ownerId=${fx.ids.c}`);
    assert.equal(plan.blockers.find((b) => b.code === "owner_balance_not_zero")?.balanceCents, -3000, "partial still blocks");
    assert.equal((await call(admin, "POST", `/api/portal/admin/cars/${car}/transfer-owner`, { date: DATE, ownerId: fx.ids.c })).status, 409);
    // No override field is honored.
    assert.equal((await call(admin, "POST", `/api/portal/admin/cars/${car}/transfer-owner`, { date: DATE, ownerId: fx.ids.c, override: true, waive: true })).status, 409);

    assert.equal((await repay(fx, fx.ids.a, 3000)).status, 201);
    plan = await reconcile(fx, car, `action=transfer-owner&date=${DATE}&ownerId=${fx.ids.c}`);
    assert.deepEqual(plan.blockers, []);
    assert.equal((await call(admin, "POST", `/api/portal/admin/cars/${car}/transfer-owner`, { date: DATE, ownerId: fx.ids.c })).status, 200);
    // The repayments show on A's fleet statement as ledger lines, and count in the balance.
    const fleet = await call(as(fx, OWNER_A), "GET", "/api/portal/fleet/statement?month=2026-12");
    const lines = (fleet.data as { repayments?: { all: { amountCents: number }[] } }).repayments?.all ?? [];
    assert.deepEqual(lines.map((l) => l.amountCents), [2000, 3000]);
    // C never sees A's repayments.
    const cFleet = await call(as(fx, OWNER_C), "GET", "/api/portal/fleet/statement?month=2026-12");
    assert.deepEqual((cFleet.data as { repayments?: { all: unknown[] } }).repayments?.all ?? [], []);
  });
});

describe("owner repayments", () => {
  test("admin-only, validated, append-only; a correction is a new reversing entry", async () => {
    const fx = await seed();
    // Non-admin refused.
    assert.equal((await repay(fx, fx.ids.a, 1000, as(fx, OWNER_A))).status, 403);
    assert.equal((await repay(fx, fx.ids.a, 1000, as(fx, MGR_ONLY))).status, 403);
    // Validation: no account numbers, positive amount, no future date.
    const admin = as(fx, ADMIN);
    const bad = await call(admin, "POST", `/api/portal/admin/owners/${fx.ids.a}/repayments`, { amountCents: 100, receivedDate: "2026-12-03", methodNote: "acct 123456789" });
    assert.equal(bad.status, 400);
    assert.equal((await call(admin, "POST", `/api/portal/admin/owners/${fx.ids.a}/repayments`, { amountCents: -1, receivedDate: "2026-12-03", methodNote: "cash" })).status, 400);
    assert.equal((await call(admin, "POST", `/api/portal/admin/owners/${fx.ids.a}/repayments`, { amountCents: 1, receivedDate: "2099-01-01", methodNote: "cash" })).status, 400);

    const made = await repay(fx, fx.ids.a, 1500);
    assert.equal(made.status, 201);
    const id = (made.data as { repayment: { id: number } }).repayment.id;
    // Append-only at the database.
    await assert.rejects(fx.db.prepare(`UPDATE owner_repayments SET amount_cents = 1 WHERE id = ?`).bind(id).run(), (e: unknown) => guardConflictCode(e) === "repayment_is_permanent");
    await assert.rejects(fx.db.prepare(`DELETE FROM owner_repayments WHERE id = ?`).bind(id).run(), (e: unknown) => guardConflictCode(e) === "repayment_is_permanent");
    // No edit or delete routes.
    assert.equal((await call(admin, "DELETE", `/api/portal/admin/owners/${fx.ids.a}/repayments`)).status, 405);

    const reversed = await call(admin, "POST", `/api/portal/admin/owners/${fx.ids.a}/repayments/${id}/reverse`, { methodNote: "entered twice" });
    assert.equal(reversed.status, 201, reversed.text);
    assert.equal((reversed.data as { repayment: { amountCents: number; reversesId: number } }).repayment.amountCents, -1500);
    const again = await call(admin, "POST", `/api/portal/admin/owners/${fx.ids.a}/repayments/${id}/reverse`, { methodNote: "again" });
    assert.equal(again.status, 409);
    assert.equal((again.data as { reason: string }).reason, "already_reversed");
    // Reversing as a non-admin is refused too.
    assert.equal((await call(as(fx, OWNER_A), "POST", `/api/portal/admin/owners/${fx.ids.a}/repayments/${id}/reverse`, { methodNote: "x" })).status, 403);
    const list = await call(admin, "GET", `/api/portal/admin/owners/${fx.ids.a}/repayments`);
    assert.equal((list.data as { totalCents: number }).totalCents, 0);
  });
});

describe("transfer-manager", () => {
  test("blocked while the outgoing manager is owed; a car with no manager takes one in one batch", async () => {
    const fx = await seed();
    const admin = as(fx, ADMIN);
    const mgr = Number((await fx.db.prepare(`SELECT id FROM managers WHERE account_id = ?`).bind(fx.ids.mgrOnly).first<{ id: number }>())?.id);
    // A1 has the manager with an unpaid November share.
    const blocked = await call(admin, "POST", `/api/portal/admin/cars/${fx.ids.carA1}/transfer-manager`, { date: DATE, managerId: null });
    assert.equal(blocked.status, 409);
    const plan = blocked.data as unknown as Plan;
    assert.ok(codes(plan).includes("manager_balance_not_zero"));
    assert.ok(!codes(plan).includes("owner_balance_not_zero"), "a manager change does not need the owner at $0");
    // Same manager is refused.
    const same = await reconcile(fx, fx.ids.carA1, `action=transfer-manager&date=${DATE}&managerId=${mgr}`);
    assert.ok(codes(same).includes("same_manager"));
    // managerId is required (null means none).
    assert.equal((await call(admin, "POST", `/api/portal/admin/cars/${fx.ids.carA2}/transfer-manager`, { date: DATE })).status, 400);

    // A2 has no manager: give it one.
    const done = await call(admin, "POST", `/api/portal/admin/cars/${fx.ids.carA2}/transfer-manager`, { date: DATE, managerId: mgr });
    assert.equal(done.status, 200, done.text);
    const seg = await fx.db.prepare(`SELECT manager_id, start_kind, start_date FROM car_assignment_history WHERE car_id = ? AND end_date IS NULL`).bind(fx.ids.carA2).first<Record<string, unknown>>();
    assert.deepEqual({ ...seg }, { manager_id: mgr, start_kind: "manager_transfer", start_date: DATE });
    const asg = await fx.db.prepare(`SELECT manager_id, start_date FROM car_manager_assignments WHERE car_id = ? AND end_date IS NULL`).bind(fx.ids.carA2).first<Record<string, unknown>>();
    assert.deepEqual({ ...asg }, { manager_id: mgr, start_date: DATE });
  });
});

describe("retire", () => {
  test("blocked by later rows and balances; then retired with history closed and the car frozen to new rows", async () => {
    const fx = await seed();
    const admin = as(fx, ADMIN);
    const car = fx.ids.carAdmin;
    const first = await reconcile(fx, car, `action=retire&date=${DATE}`);
    assert.deepEqual(codes(first), ["owner_balance_not_zero"]);
    const balance = first.blockers[0].balanceCents!;
    const paid = await call(admin, "POST", `/api/portal/admin/owners/${fx.ids.adminId}/payouts`, { periodMonth: "2026-11", paidDate: "2026-11-30", amountCents: balance, note: "settle" });
    assert.equal(paid.status, 201, paid.text);
    const done = await call(admin, "POST", `/api/portal/admin/cars/${car}/retire`, { date: DATE, reason: "sold at auction" });
    assert.equal(done.status, 200, done.text);
    const row = await fx.db.prepare(`SELECT status, retired_at, retired_reason FROM cars WHERE id = ?`).bind(car).first<Record<string, unknown>>();
    assert.deepEqual({ ...row }, { status: "retired", retired_at: DATE, retired_reason: "sold at auction" });
    assert.equal(await count(fx, `SELECT COUNT(*) AS n FROM car_assignment_history WHERE car_id = ? AND end_date IS NULL`, car), 0);
    await assert.rejects(addTrip(fx.db, car, { id: "AFTER-RETIRE", start: "2026-12-05", end: "2026-12-06", payout: 1 }), (e: unknown) => guardConflictCode(e) !== null);
    // Retiring again, transferring, or assigning a manager is refused.
    const again = await reconcile(fx, car, `action=retire&date=${DATE}`);
    assert.ok(codes(again).includes("car_retired"));
    const mgr = Number((await fx.db.prepare(`SELECT id FROM managers WHERE account_id = ?`).bind(fx.ids.mgrOnly).first<{ id: number }>())?.id);
    const assign = await call(admin, "POST", `/api/portal/admin/cars/${car}/managers`, { managerId: mgr, startDate: DATE });
    assert.equal(assign.status, 409);
    assert.equal((assign.data as { reason: string }).reason, "car_retired");
    // The last owner keeps read-only access.
    assert.equal((await call(admin, "GET", `/api/portal/cars/${car}/report?month=2026-11`)).status, 200);
  });

  test("a car with later rows is blocked (rows_after_retire_date)", async () => {
    const fx = await seed();
    const plan = await reconcile(fx, fx.ids.carA1, `action=retire&date=${DATE}`);
    assert.ok(codes(plan).includes("rows_after_retire_date"));
    assert.equal((await call(as(fx, ADMIN), "POST", `/api/portal/admin/cars/${fx.ids.carA1}/retire`, { date: DATE })).status, 409);
  });
});

describe("manager assign route keeps history in step", () => {
  test("assigning a manager through the existing route opens a manager_transfer segment in the same batch", async () => {
    const fx = await seed();
    const mgr = Number((await fx.db.prepare(`SELECT id FROM managers WHERE account_id = ?`).bind(fx.ids.mgrOnly).first<{ id: number }>())?.id);
    const res = await call(as(fx, ADMIN), "POST", `/api/portal/admin/cars/${fx.ids.carA2}/managers`, { managerId: mgr, startDate: "2026-11-20" });
    assert.equal(res.status, 201, res.text);
    const rows = await fx.db
      .prepare(`SELECT manager_id, start_date, end_date, start_kind FROM car_assignment_history WHERE car_id = ? ORDER BY start_date, id`)
      .bind(fx.ids.carA2)
      .all<Record<string, unknown>>();
    assert.deepEqual(rows.results.map((r) => ({ ...r })), [
      { manager_id: null, start_date: "2026-11-01", end_date: "2026-11-20", start_kind: "initial" },
      { manager_id: mgr, start_date: "2026-11-20", end_date: null, start_kind: "manager_transfer" },
    ]);
  });
});

describe("import pre-filter for closed periods", () => {
  test("lines in a closed window are left out before any write; open-period lines go through", async () => {
    const fx = await seed();
    await payOwnerTo(fx, fx.ids.a, fx.ids.carA1);
    assert.equal((await call(as(fx, ADMIN), "POST", `/api/portal/admin/cars/${fx.ids.carA1}/transfer-owner`, { date: DATE, ownerId: fx.ids.c })).status, 200);
    const skipped = await closedPeriodLines(fx.db, "turo", [
      { id: 1, row_number: 2, external_trip_id: "NEW-NOV", start_date: "2026-11-10", end_date: "2026-11-12", car_id: fx.ids.carA1 },
      { id: 2, row_number: 3, external_trip_id: "NEW-DEC", start_date: "2026-12-02", end_date: "2026-12-04", car_id: fx.ids.carA1 },
      // A stored November trip moved to December would still touch the closed window: skipped.
      { id: 3, row_number: 4, external_trip_id: "A-TRIP-2", start_date: "2026-12-10", end_date: "2026-12-12", car_id: fx.ids.carA1 },
      { id: 4, row_number: 5, external_trip_id: "B-NOV", start_date: "2026-11-10", end_date: "2026-11-12", car_id: fx.ids.carB1 },
    ]);
    assert.deepEqual(skipped.map((s) => [s.externalTripId, s.reason]), [["NEW-NOV", "period_closed"], ["A-TRIP-2", "period_closed"]]);
  });

  test("before 0022 nothing is skipped", async () => {
    const fx = await seed({ skip: ["0022_car_history.sql", "0023_car_history_backfill.sql", "0049_owner_level_payouts.sql"] });
    const skipped = await closedPeriodLines(fx.db, "turo", [
      { id: 1, row_number: 2, external_trip_id: "X", start_date: "2026-11-10", end_date: "2026-11-12", car_id: fx.ids.carA1 },
    ]);
    assert.deepEqual(skipped, []);
  });
});

describe("before 0022", () => {
  test("transfer routes answer 409 migration_pending", async () => {
    const fx = await seed({ skip: ["0022_car_history.sql", "0023_car_history_backfill.sql", "0049_owner_level_payouts.sql"] });
    const res = await call(as(fx, ADMIN), "GET", `/api/portal/admin/cars/${fx.ids.carA1}/reconcile?action=retire&date=${DATE}`);
    assert.equal(res.status, 409);
    assert.equal((res.data as { reason: string }).reason, "migration_pending");
    assert.equal((await repay(fx, fx.ids.a, 100)).status, 409);
  });
});
