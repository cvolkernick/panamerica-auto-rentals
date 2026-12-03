import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { PortalEnv } from "../../lib/portal/env";
import { earningsForMonth } from "../../lib/portal/manager-ledger";
import { buildManagerAccrual, tripsForCars } from "../../lib/portal/managers";
import { buildStatements, tripStatementMonth, type StatementTripInput } from "../../lib/portal/statement";
import { call, devEnv, PANAMERICA, requireDb } from "./support";

// Month attribution: a counted trip is on the statement for the month of its END date.
// Synthetic copies of the three real trips Chris signed off on (ids are made up).

async function seedCar(env: PortalEnv): Promise<number> {
  const result = await requireDb(env)
    .prepare(
      `INSERT INTO cars (owner_id, year, make, model, color, license_plate, vin) VALUES (1, 2022, 'Toyota', 'Corolla', 'White', '24EWUH', '1ENDDATE000000001')`
    )
    .bind()
    .run();
  return Number(result.meta.last_row_id);
}

async function seedTrip(
  env: PortalEnv,
  carId: number,
  platform: string,
  id: string,
  start: string,
  end: string,
  status: string,
  counts: number,
  payout: number,
  delivery = 0
) {
  await requireDb(env)
    .prepare(
      `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents, delivery_cents)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(carId, platform, id, start, end, status, counts, payout, delivery)
    .run();
}

async function seedThree(env: PortalEnv) {
  const carId = await seedCar(env);
  await seedTrip(env, carId, "turo", "62678278", "2026-10-26", "2026-11-01", "Completed", 1, 17496, 0);
  await seedTrip(env, carId, "wheelbase", "17204557", "2026-11-25", "2026-12-01", "On Vacation", 1, 20000, 0);
  await seedTrip(env, carId, "turo", "63486106", "2026-11-26", "2026-12-03", "Guest cancellation", 1, 24156, 10800);
  return carId;
}

type Statement = { statement: { incomeCents: number; trips: { id: number; startDate: string }[] } };
async function statementFor(env: PortalEnv, carId: number, month: string): Promise<Statement["statement"]> {
  const result = await call(env, "GET", `/api/portal/admin/cars/${carId}/statement?month=${month}`);
  assert.equal(result.status, 200, result.text);
  return (result.data as unknown as Statement).statement;
}

function pure(overrides: Partial<StatementTripInput> & { id: number; startDate: string }): StatementTripInput {
  return {
    platform: "turo",
    externalTripId: `T${overrides.id}`,
    endDate: overrides.startDate,
    status: "Completed",
    countsAsIncome: true,
    incomeCents: 10000,
    hasPending: false,
    pendingPayoutCents: null,
    ...overrides,
  };
}

describe("statement month follows the trip end date", () => {
  test("pure: month is the end month; null end falls back to start; running trips stay off", () => {
    assert.equal(tripStatementMonth({ startDate: "2026-10-26", endDate: "2026-11-01" }), "2026-11");
    assert.equal(tripStatementMonth({ startDate: "2026-11-26", endDate: null }), "2026-11");
    const statements = buildStatements({
      trips: [
        pure({ id: 1, startDate: "2026-11-26", endDate: "2026-12-03" }),
        pure({ id: 2, startDate: "2026-11-27", endDate: null }),
        // Booked, ends in a future month: not on any statement, opens no month.
        pure({ id: 3, startDate: "2027-01-05", endDate: "2027-01-09", countsAsIncome: false, status: "Booked" }),
      ],
      expenses: [],
      payouts: [],
      lastMonth: "2026-11",
      currentMonth: "2026-12",
    });
    assert.deepEqual(statements.map((s) => s.month), ["2026-11", "2026-12"]);
    assert.deepEqual(statements[0].trips.map((t) => t.id), [2]);
    assert.deepEqual(statements[1].trips.map((t) => t.id), [1]);
  });

  test("owner statements: 62678278 enters November; 17204557 and 63486106 move to December", async () => {
    const env = devEnv(PANAMERICA);
    const carId = await seedThree(env);
    const nov = await statementFor(env, carId, "2026-11");
    assert.deepEqual(nov.trips.map((t) => t.startDate), ["2026-10-26"]);
    assert.equal(nov.incomeCents, 17496);
    const dec = await statementFor(env, carId, "2026-12");
    assert.deepEqual(dec.trips.map((t) => t.startDate), ["2026-11-25", "2026-11-26"]);
    // 20000 + (24156 - 10800 delivery)
    assert.equal(dec.incomeCents, 20000 + 13356);
  });

  test("manager accrual and month list use the end month; assignment and rate stay on the start date", async () => {
    const env = devEnv(PANAMERICA);
    const carId = await seedThree(env);
    const tripsByCar = await tripsForCars(requireDb(env), [carId]);
    // Manager took the car 2026-10-20 and handed it over 2026-11-26, so trip 63486106 (start 11-26) is not theirs.
    const accrual = buildManagerAccrual({
      rates: [
        { share_bps: 1000, effective_from: "2026-10-01" },
        { share_bps: 5000, effective_from: "2026-11-01" },
      ],
      assignments: [{ id: 1, car_id: carId, start_date: "2026-10-20", end_date: "2026-11-26" }],
      tripsByCar,
    });
    // Trip ids are the insert order (1, 2). Trip 1 (62678278) starts 10-26: the rate on its start
    // date is 10%, not the 50% in effect on its end date. 20% of $174.96 = $34.99.
    // Trip 2 (17204557) starts 11-25 at 50%: 20% of $200.00 = $40.00.
    assert.deepEqual(accrual.trips.map((t) => [t.tripId, t.shareBps, t.feeCents]), [
      [1, 1000, 3499],
      [2, 5000, 4000],
    ]);
    assert.deepEqual(accrual.months.map((m) => m.month), ["2026-11", "2026-12"]);
    assert.deepEqual(earningsForMonth(accrual.trips, "2026-11").trips.map((t) => t.startDate), ["2026-10-26"]);
    assert.deepEqual(earningsForMonth(accrual.trips, "2026-12").trips.map((t) => t.startDate), ["2026-11-25"]);
  });
});
