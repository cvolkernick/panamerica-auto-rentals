import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { PortalEnv } from "../../lib/portal/env";
import { buildManagerAccrual, withManagerLocks, type ManagerAccrual } from "../../lib/portal/managers";
import {
  applyMonthLocks,
  expandPaymentTrips,
  splitProportionally,
  WHEELBASE_PAYMENT_CUTOVER,
  type PaymentInput,
  type PaymentTripLine,
} from "../../lib/portal/payout-statements";
import { buildStatements, type StatementTripInput } from "../../lib/portal/statement";
import { createMemoryD1 } from "./memory-d1";
import { call, devEnv, PANAMERICA, requireDb } from "./support";

// Synthetic data only. Booking ids, plates, and amounts are made up.

function trip(overrides: Partial<StatementTripInput> = {}): StatementTripInput {
  return {
    id: 1,
    platform: "wheelbase",
    externalTripId: "94000001",
    startDate: "2026-11-25",
    endDate: "2026-12-15",
    status: "Returned",
    countsAsIncome: true,
    incomeCents: 94500,
    passThroughCents: 10500,
    hasPending: false,
    pendingPayoutCents: 0,
    ...overrides,
  };
}

function pay(id: number, depositDate: string | null, payoutCents: number, tripDays: number | null = null): PaymentInput {
  return { id, depositDate, txnDate: depositDate, payoutCents, tripDays };
}

const lines = (rows: StatementTripInput[]) => rows as PaymentTripLine[];

describe("FE-76 worked example (plan section 7, made-up numbers)", () => {
  // Nov 25 - Dec 14 (19 days), payout 1,000.00, tax 100.00. 600.00 deposited Nov 28, 400.00 deposited Dec 5.
  // Extended one day for 50.00 (deposited Dec 12): ends Dec 15, 20 days, payout 1,050.00, tax 105.00.
  const payments = new Map([["94000001", [pay(1, "2026-11-28", 60000, 19), pay(2, "2026-12-05", 40000, 19), pay(3, "2026-12-12", 5000, 20)]]]);

  test("November as it looked on Nov 30: 540.00 paid, 360.00 still to come, fee 81.00, net 459.00", () => {
    const early = trip({ endDate: "2026-12-14", incomeCents: 90000, passThroughCents: 10000 });
    const out = lines(
      expandPaymentTrips([early], new Map([["94000001", [pay(1, "2026-11-28", 60000, 19), pay(2, null, 40000, 19)]]]), {
        today: "2026-11-30",
      })
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].statementDate, "2026-11-28");
    assert.deepEqual(
      [out[0].payment.tripIncomeTotalCents, out[0].payment.paidEarlierCents, out[0].payment.paidThisMonthCents, out[0].payment.stillToComeCents],
      [90000, 0, 54000, 36000]
    );
    const [november] = buildStatements({ trips: out, expenses: [], payouts: [], lastMonth: "2026-11", currentMonth: "2026-11" });
    assert.equal(november.incomeCents, 54000);
    assert.equal(november.managementFeeCents, 8100);
    assert.equal(november.closingBalanceCents, 45900);
  });

  test("after the extension: Nov 540.00 / fee 81.00, Dec 405.00 / fee 60.75, true-up 0, both months add to 945.00", () => {
    const out = lines(expandPaymentTrips([trip()], payments, { today: "2026-12-20" }));
    assert.deepEqual(
      out.map((line) => [line.statementDate, line.incomeCents, line.feeCentsOverride, line.payment.paidEarlierCents, line.payment.stillToComeCents, line.payment.feeTrueUpCents]),
      [
        ["2026-11-28", 54000, 8100, 0, 40500, 0],
        ["2026-12-12", 40500, 6075, 54000, 0, 0],
      ]
    );
    const statements = buildStatements({ trips: out, expenses: [], payouts: [], lastMonth: "2026-12", currentMonth: "2026-12" });
    assert.deepEqual(
      statements.map((s) => [s.month, s.incomeCents, s.managementFeeCents, s.incomeCents - s.managementFeeCents]),
      [
        ["2026-11", 54000, 8100, 45900],
        ["2026-12", 40500, 6075, 34425],
      ]
    );
    assert.equal(statements[0].incomeCents + statements[1].incomeCents, 94500);
  });

  test("tax shares are 60.00 / 40.00 / 5.00", () => {
    assert.deepEqual(splitProportionally([60000, 40000, 5000], 10500), [6000, 4000, 500]);
  });
});

describe("FE-76 statement math", () => {
  test("tax is split in proportion, with the rounding on the last payment", () => {
    assert.deepEqual(splitProportionally([3333, 3333, 3334], 1000), [333, 333, 334]);
    assert.deepEqual(splitProportionally([100, 100, 100], 100), [33, 33, 34]);
    assert.equal(splitProportionally([5000, -1000, 7000], 777).reduce((a, b) => a + b, 0), 777);
  });

  test("cutover is November 1, 2026", () => {
    assert.equal(WHEELBASE_PAYMENT_CUTOVER, "2026-11-01");
  });

  test("a trip that ended before the cutover keeps the trip-end rule, even with payments on file", () => {
    const old = trip({ startDate: "2026-10-20", endDate: "2026-10-30", incomeCents: 9000, passThroughCents: 1000 });
    const out = expandPaymentTrips([old], new Map([["94000001", [pay(1, "2026-11-02", 10000)]]]), { today: "2026-12-20" });
    assert.deepEqual(out, [old]);
  });

  test("a payment deposited before the cutover counts in November, marked paid before cutover", () => {
    const t = trip({ startDate: "2026-10-28", endDate: "2026-11-05", incomeCents: 18000, passThroughCents: 2000 });
    const out = lines(
      expandPaymentTrips([t], new Map([["94000001", [pay(1, "2026-10-29", 10000, 8), pay(2, "2026-11-06", 10000, 8)]]]), { today: "2026-12-20" })
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].statementDate?.slice(0, 7), "2026-11");
    assert.equal(out[0].incomeCents, 18000);
    assert.equal(out[0].payment.paidBeforeCutoverCents, 9000);
  });

  test("Turo trips, trips with no stored payments, and trips that do not count are unchanged", () => {
    const turo = trip({ platform: "turo" });
    const none = trip({ externalTripId: "94000009" });
    const cancelled = trip({ countsAsIncome: false, status: "Owner Cancelled" });
    const map = new Map([["94000001", [pay(1, "2026-11-28", 60000)]]]);
    assert.deepEqual(expandPaymentTrips([turo, none], map, { today: "2026-12-20" }), [turo, none]);
    assert.deepEqual(expandPaymentTrips([cancelled], map, { today: "2026-12-20" }), [cancelled]);
  });

  test("an extension that moves the trip to a lower tier books a fee true-up when the trip ends", () => {
    // Imported at 5 days (20%), extended to 8 days (15%).
    const t = trip({ startDate: "2026-11-01", endDate: "2026-11-09", incomeCents: 20000, passThroughCents: 0 });
    const out = lines(
      expandPaymentTrips([t], new Map([["94000001", [pay(1, "2026-11-03", 10000, 5), pay(2, "2026-11-10", 10000, 8)]]]), { today: "2026-12-01" })
    );
    assert.equal(out.length, 1);
    // 20% x 100.00 + 15% x 100.00 = 35.00 charged; final 15% x 200.00 = 30.00; true-up -5.00.
    assert.equal(out[0].payment.feeTrueUpCents, -500);
    assert.equal(out[0].feeCentsOverride, 3000);
  });

  test("a clawback on a trip that still counts is a negative payment in its deposit month", () => {
    const t = trip({ startDate: "2026-11-01", endDate: "2026-11-05", incomeCents: 9000, passThroughCents: 0 });
    const out = lines(
      expandPaymentTrips([t], new Map([["94000001", [pay(1, "2026-11-02", 12000, 4), pay(2, "2026-12-02", -3000, 4)]]]), { today: "2026-12-20" })
    );
    assert.deepEqual(out.map((line) => [line.statementDate?.slice(0, 7), line.incomeCents]), [["2026-11", 12000], ["2026-12", -3000]]);
    // Nov 20% of 120.00 = 24.00; final 20% of 90.00 = 18.00, so a -6.00 true-up in December.
    assert.deepEqual(out.map((line) => line.feeCentsOverride), [2400, -600]);
  });
});

describe("FE-76 trip counts, tax on a partial import, true-up month, rates", () => {
  const assignments = [{ id: 1, car_id: 7, start_date: "2026-11-01", end_date: null }];
  const rates = [{ share_bps: 2500, effective_from: "2026-11-01" }];
  const workedPayments = new Map([["94000001", [pay(1, "2026-11-28", 60000, 19), pay(2, "2026-12-05", 40000, 19), pay(3, "2026-12-12", 5000, 20)]]]);

  test("a trip paid in two months counts once, in the month it ends (manager accrual and the line flag)", () => {
    const out = lines(expandPaymentTrips([trip()], workedPayments, { today: "2026-12-20" }));
    assert.deepEqual(out.map((line) => [line.statementDate, line.payment.countsAsTrip]), [["2026-11-28", false], ["2026-12-12", true]]);
    const accrual = buildManagerAccrual({ rates, assignments, tripsByCar: new Map([[7, out]]) });
    assert.equal(accrual.tripCount, 1);
    assert.deepEqual(accrual.months.map((m) => [m.month, m.tripCount, m.feeCents]), [["2026-11", 0, 8100], ["2026-12", 1, 6075]]);
    assert.deepEqual(accrual.cars.map((c) => [c.carId, c.tripCount]), [[7, 1]]);
  });

  test("a trip with no line in its end month is counted once, in its last month with money", () => {
    // Paid in full in November, ends December 15: no December line (nothing to true up), so November counts it.
    const out = lines(expandPaymentTrips([trip()], new Map([["94000001", [pay(1, "2026-11-28", 105000, 20)]]]), { today: "2026-12-20" }));
    assert.deepEqual(out.map((line) => [line.statementDate, line.payment.countsAsTrip]), [["2026-11-28", true]]);
  });

  test("tax on a partial import: the stored payment takes its own share, not all of the tax", () => {
    // Trip payout 1,050.00 with 105.00 tax, but only the 600.00 payment is stored.
    const out = lines(expandPaymentTrips([trip()], new Map([["94000001", [pay(1, "2026-11-28", 60000, 19)]]]), { today: "2026-12-20" }));
    assert.equal(out.length, 1);
    assert.equal(out[0].incomeCents, 54000); // 600.00 - 60.00 tax, not 600.00 - 105.00
    assert.equal(out[0].payment.tripIncomeTotalCents, 94500);
    assert.equal(out[0].payment.stillToComeCents, 40500);
  });

  test("the fee true-up lands in the later of the end month and the last deposit month", () => {
    // Ends in November, last deposit in December: December. Both payments were charged at 20% (5 days booked).
    const early = lines(
      expandPaymentTrips(
        [trip({ startDate: "2026-11-20", endDate: "2026-11-30", incomeCents: 20000, passThroughCents: 0 })],
        new Map([["94000001", [pay(1, "2026-11-22", 10000, 5), pay(2, "2026-12-10", 10000, 5)]]]),
        { today: "2026-12-20" }
      )
    );
    assert.deepEqual(early.map((l) => [l.statementDate?.slice(0, 7), l.payment.feeTrueUpCents]), [["2026-11", 0], ["2026-12", -1000]]);
    // Ends in December, every deposit in November: December, on a line with no income.
    const late = lines(
      expandPaymentTrips(
        [trip({ startDate: "2026-11-20", endDate: "2026-12-05", incomeCents: 20000, passThroughCents: 0 })],
        new Map([["94000001", [pay(1, "2026-11-22", 10000, 5), pay(2, "2026-11-25", 10000, 5)]]]),
        { today: "2026-12-20" }
      )
    );
    assert.deepEqual(late.map((l) => [l.statementDate?.slice(0, 7), l.incomeCents, l.payment.feeTrueUpCents]), [["2026-11", 20000, 0], ["2026-12", 0, -1000]]);
  });

  test("each line shows the tier charged then; the true-up month shows the final tier and what it was", () => {
    const out = lines(
      expandPaymentTrips(
        [trip({ startDate: "2026-11-20", endDate: "2026-12-05", incomeCents: 20000, passThroughCents: 0 })],
        new Map([["94000001", [pay(1, "2026-11-22", 10000, 5), pay(2, "2026-11-25", 10000, 5)]]]),
        { today: "2026-12-20" }
      )
    );
    assert.deepEqual(out.map((l) => [l.feeRateBpsOverride, l.payment.previousRateBps]), [[2000, null], [1500, [2000]]]);
    // A trip still running shows the tier of its latest payment and no "was".
    const running = lines(
      expandPaymentTrips([trip({ endDate: "2027-01-31" })], new Map([["94000001", [pay(1, "2026-11-28", 60000, 19)]]]), { today: "2026-12-01" })
    );
    assert.deepEqual([running[0].feeRateBpsOverride, running[0].payment.previousRateBps], [1500, null]);
  });
});

describe("FE-76 month locks", () => {
  test("a locked month stays at the amount paid and the difference posts to the next month", () => {
    const adjustments = applyMonthLocks(
      [
        { month: "2026-11", cents: 2025 },
        { month: "2026-12", cents: 1350 },
      ],
      [{ month: "2026-11", lockedCents: 3375 }]
    );
    assert.deepEqual(
      adjustments.map((a) => [a.month, a.forMonth, a.cents, a.label]),
      [
        ["2026-11", "2026-11", 1350, "Held at amount paid for November"],
        ["2026-12", "2026-11", -1350, "Adjustment for November"],
      ]
    );
  });

  test("a lock that matches the recomputed amount adds nothing", () => {
    assert.deepEqual(applyMonthLocks([{ month: "2026-11", cents: 500 }], [{ month: "2026-11", lockedCents: 500 }]), []);
  });

  test("manager accrual: locked month shows the paid share, December carries the difference, total unchanged", () => {
    // One trip paid across two months: counted once, in the month it ends (see the trip count test below).
    const accrual: ManagerAccrual = {
      tripCount: 1,
      feeCents: 13500,
      accruedCents: 3375,
      months: [
        { month: "2026-11", tripCount: 0, feeCents: 8100, shareCents: 2025 },
        { month: "2026-12", tripCount: 1, feeCents: 5400, shareCents: 1350 },
      ],
      cars: [],
      trips: [],
    };
    const locked = withManagerLocks(accrual, [{ month: "2026-11", lockedCents: 3375 }]);
    assert.deepEqual(locked.months.map((m) => [m.month, m.shareCents, m.adjustmentCents]), [["2026-11", 3375, 1350], ["2026-12", 0, -1350]]);
    assert.equal(locked.months.reduce((sum, m) => sum + m.shareCents, 0), 3375);
  });

  test("buildStatements adds lock lines to income and lists them", () => {
    const [nov, dec] = buildStatements({
      trips: [],
      expenses: [],
      payouts: [],
      lastMonth: "2026-12",
      currentMonth: "2026-12",
      adjustments: applyMonthLocks([{ month: "2026-11", cents: 45900 }], [{ month: "2026-11", lockedCents: 50000 }]),
    });
    assert.equal(nov.incomeCents, 4100);
    assert.equal(dec.incomeCents, -4100);
    assert.equal(dec.adjustments?.[0].label, "Adjustment for November");
  });
});

// --- End to end: one Wheelbase trip with two payments, a manager, and locks entered by an admin ----------

async function seed(env: PortalEnv) {
  const db = requireDb(env);
  const car = await db
    .prepare("INSERT INTO cars (owner_id, year, make, model, color, license_plate, vin) VALUES (1, 2024, 'Testmake', 'Testmodel', 'White', 'TEST401', '1TSTCAR0000000401')")
    .bind()
    .run();
  const carId = Number(car.meta.last_row_id);
  // Nov 2 - Nov 12 (10 days, 15%). Payout 1,000.00, tax 100.00. 600.00 deposited Nov 5, 400.00 deposited Dec 3.
  await db
    .prepare(
      "INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents, tax_cents) VALUES (?, 'wheelbase', '94000101', '2026-11-02', '2026-11-12', 'Returned', 1, 100000, 10000)"
    )
    .bind(carId)
    .run();
  for (const [print, deposit, cents] of [["fp-a", "2026-11-05", 60000], ["fp-b", "2026-12-03", 40000]] as const) {
    await db
      .prepare("INSERT INTO wheelbase_payments (booking_id, fingerprint, type_raw, txn_date, deposit_date, payout_cents, trip_days) VALUES ('94000101', ?, 'Full Reservation Charge', ?, ?, ?, 10)")
      .bind(print, deposit, deposit, cents)
      .run();
  }
  const created = await call(env, "POST", "/api/portal/admin/managers", {
    name: "Test Manager", email: "manager.test@example.com", shareBps: 2500, effectiveFrom: "2026-11-01",
  });
  assert.equal(created.status, 201, created.text);
  const managerId = (created.data?.manager as { id: number }).id;
  const assigned = await call(env, "POST", "/api/portal/admin/cars/" + carId + "/managers", { managerId, startDate: "2026-11-01" });
  assert.ok(assigned.status < 300, assigned.text);
  return { carId, managerId };
}

type Ledger = { summary: { shareCents: number }; adjustments: { cents: number; label: string }[] };

describe("FE-76 end to end", () => {
  test("statements and manager share count by deposit month from the cutover", async () => {
    const env = devEnv(PANAMERICA);
    const { carId, managerId } = await seed(env);
    const nov = await call(env, "GET", "/api/portal/admin/cars/" + carId + "/statement?month=2026-11");
    assert.equal(nov.status, 200, nov.text);
    const statement = (nov.data as { statement: { incomeCents: number; managementFeeCents: number } }).statement;
    assert.deepEqual([statement.incomeCents, statement.managementFeeCents], [54000, 8100]);
    const novShare = (await call(env, "GET", "/api/portal/admin/managers/" + managerId + "/ledger?month=2026-11")).data as Ledger;
    const decShare = (await call(env, "GET", "/api/portal/admin/managers/" + managerId + "/ledger?month=2026-12")).data as Ledger;
    assert.equal(novShare.summary.shareCents, 2025);
    assert.equal(decShare.summary.shareCents, 1350);
  });

  test("lock and adjustment: dry run by default, strict apply, idempotent, December carries the difference", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    const { carId, managerId } = await seed(env);
    const body = { kind: "manager", subjectId: managerId, month: "2026-11", lockedCents: 3375 };
    const dry = await call(env, "POST", "/api/portal/admin/statement-locks", body);
    assert.equal(dry.status, 200, dry.text);
    assert.equal(dry.data?.dryRun, true);
    assert.equal(dry.data?.computedCents, 2025);
    assert.equal(dry.data?.differenceCents, -1350);
    assert.equal(dry.data?.adjustmentLabel, "Adjustment for November");
    const truthy = await call(env, "POST", "/api/portal/admin/statement-locks", { ...body, apply: "true" });
    assert.equal(truthy.data?.dryRun, true);
    const count = async () => Number((await db.prepare("SELECT COUNT(*) AS n FROM statement_month_locks").bind().first<{ n: number }>())?.n);
    assert.equal(await count(), 0);
    const applied = await call(env, "POST", "/api/portal/admin/statement-locks", { ...body, apply: true });
    assert.equal(applied.data?.applied, true, applied.text);
    const again = await call(env, "POST", "/api/portal/admin/statement-locks", { ...body, apply: true });
    assert.equal(again.data?.unchanged, true);
    const other = await call(env, "POST", "/api/portal/admin/statement-locks", { ...body, lockedCents: 1, apply: true });
    assert.equal(other.status, 409);
    assert.equal(await count(), 1);
    const nov = (await call(env, "GET", "/api/portal/admin/managers/" + managerId + "/ledger?month=2026-11")).data as Ledger;
    const dec = (await call(env, "GET", "/api/portal/admin/managers/" + managerId + "/ledger?month=2026-12")).data as Ledger;
    assert.equal(nov.summary.shareCents, 3375);
    assert.equal(dec.summary.shareCents, 0);
    assert.deepEqual(dec.adjustments.map((a) => [a.label, a.cents]), [["Adjustment for November", -1350]]);
    // The car (owner side) can be locked the same way.
    const car = await call(env, "POST", "/api/portal/admin/statement-locks", { kind: "car", subjectId: carId, month: "2026-11", lockedCents: 76500, apply: true });
    assert.equal(car.data?.applied, true, car.text);
    const carNov = (await call(env, "GET", "/api/portal/admin/cars/" + carId + "/statement?month=2026-11")).data as { statement: { incomeCents: number; managementFeeCents: number } };
    assert.equal(carNov.statement.incomeCents - carNov.statement.managementFeeCents, 76500);
  });

  test("the lock route validates and refuses the current month", async () => {
    const env = devEnv(PANAMERICA);
    const { managerId } = await seed(env);
    assert.equal((await call(env, "POST", "/api/portal/admin/statement-locks", { kind: "x", subjectId: managerId, month: "2026-11" })).status, 400);
    assert.equal((await call(env, "POST", "/api/portal/admin/statement-locks", { kind: "manager", subjectId: managerId, month: "2026-11", apply: true })).status, 400);
    assert.equal((await call(env, "GET", "/api/portal/admin/statement-locks")).status, 405);
    assert.equal((await call(env, "POST", "/api/portal/admin/statement-locks", { kind: "manager", subjectId: 999, month: "2026-11" })).status, 404);
  });

  test("before migration 0028: statements work and apply reports migration pending", async () => {
    const env = devEnv(PANAMERICA, { DB: createMemoryD1({ through: "0027" }) });
    const { managerId } = await seed(env);
    const res = await call(env, "POST", "/api/portal/admin/statement-locks", { kind: "manager", subjectId: managerId, month: "2026-11", lockedCents: 1, apply: true });
    assert.equal(res.status, 409);
    assert.equal(res.data?.error, "migration_pending");
    const nov = (await call(env, "GET", "/api/portal/admin/managers/" + managerId + "/ledger?month=2026-11")).data as Ledger;
    assert.equal(nov.summary.shareCents, 2025);
  });
});

describe("FE-76 statement-locks access", () => {
  async function asRoles(env: PortalEnv) {
    const made = await call(env, "POST", "/api/portal/admin/owners", { name: "Plain Owner", email: "plain.owner@example.com" });
    assert.equal(made.status, 201, made.text);
    return {
      anon: { ...env, PORTAL_DEV_AUTH: undefined, PORTAL_DEV_EMAIL: undefined } as PortalEnv,
      owner: { ...env, PORTAL_DEV_EMAIL: "plain.owner@example.com" } as PortalEnv,
    };
  }

  test("no session gets 401 and a non-admin owner gets 403; neither writes a lock", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    const { managerId } = await seed(env);
    const roles = await asRoles(env);
    const body = { kind: "manager", subjectId: managerId, month: "2026-11", lockedCents: 3375, apply: true };
    assert.equal((await call(roles.anon, "POST", "/api/portal/admin/statement-locks", body)).status, 401);
    assert.equal((await call(roles.owner, "POST", "/api/portal/admin/statement-locks", body)).status, 403);
    assert.equal(Number((await db.prepare("SELECT COUNT(*) AS n FROM statement_month_locks").bind().first<{ n: number }>())?.n), 0);
    // The admin still can.
    assert.equal((await call(env, "POST", "/api/portal/admin/statement-locks", body)).status, 200);
  });
});
