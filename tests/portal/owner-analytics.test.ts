import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  buildEarnings,
  buildExpenses,
  buildOverview,
  buildOwnerContext,
  buildUtilization,
  buildVehicleDetail,
  expenseBucket,
  platformGroup,
  tripStatusClass,
  type OwnerDataInput,
} from "../../lib/portal/owner-analytics";

// Synthetic data only.
const NOV = "2026-11";
const TODAY = "2026-12-06";

const trip = (
  id: number,
  carId: number,
  platform: string,
  start: string,
  end: string,
  status: string,
  payoutCents: number,
  countsAsIncome = true
) => ({
  id,
  carId,
  platform,
  externalTripId: `t${id}`,
  startDate: start,
  endDate: end,
  status,
  countsAsIncome,
  payoutCents,
  taxCents: null,
  deliveryCents: null,
});

const input: OwnerDataInput = {
  cars: [
    { id: 1, year: 2024, make: "T", model: "One", color: "White", licensePlate: "P1", ledgerStart: "2026-10-01" },
    { id: 2, year: 2023, make: "T", model: "Two", color: "Black", licensePlate: "P2", ledgerStart: "2026-10-01" },
  ],
  trips: [
    trip(1, 1, "turo", "2026-10-05", "2026-10-08", "Completed", 40000),
    trip(2, 1, "turo", "2026-11-05", "2026-11-09", "Completed", 60000),
    trip(3, 2, "wheelbase", "2026-11-05", "2026-11-09", "Returned", 60000),
  ],
  expenses: [
    { id: 1, carId: 1, entryDate: "2026-10-10", category: "maintenance", amountCents: 5000, note: null, receipt: null },
    { id: 2, carId: 1, entryDate: "2026-11-10", category: "maintenance", amountCents: 100000, note: "big repair", receipt: null },
  ],
  payouts: [],
};

describe("owner analytics: pure model", () => {
  test("deltas compare with the prior month; the first ledger month has none", () => {
    const nov = buildOverview(buildOwnerContext(input, NOV, TODAY));
    assert.equal(nov.kpis.revenueCents, 120000);
    assert.equal(nov.previous?.month, "2026-10");
    assert.equal(nov.previous?.revenueDelta?.cents, 80000);
    assert.equal(nov.previous?.revenueDelta?.percent, 200);
    assert.equal(nov.previous?.tripsDelta, 1);
    assert.equal(buildOverview(buildOwnerContext(input, "2026-10", TODAY)).previous, null);
  });

  test("a car shortfall shows a negative owner net and no payout is due; status reads Pending", () => {
    const nov = buildOverview(buildOwnerContext(input, NOV, TODAY));
    const car1 = nov.vehicles.find((row) => row.carId === 1);
    assert.ok(car1 && car1.ownerNetCents < 0);
    // Payouts pool across cars and carry forward: car 1 owes -52,000 for Nov (and +27,000 carried from Oct), car 2 nets +48,000.
    assert.equal(nov.snapshot.payout.amountDueCents, 23000);
    assert.equal(nov.snapshot.payout.status, "pending");
  });

  test("payout status is only Paid or Pending", () => {
    const paid: OwnerDataInput = {
      ...input,
      expenses: [],
      payouts: [{ id: 1, carId: 1, periodMonth: NOV, paidDate: "2026-12-05", amountCents: 1 }],
    };
    // Net to date through Nov: car 1 = Oct 32,000 + Nov 48,000, car 2 = Nov 48,000 (20% fee on short trips) = 128,000; pay all of it
    const full = { ...paid, payouts: [{ ...paid.payouts[0], amountCents: 128000 }] };
    assert.equal(buildOverview(buildOwnerContext(full, NOV, TODAY)).snapshot.payout.status, "paid");
    const partial = { ...paid, payouts: [{ ...paid.payouts[0], amountCents: 1000 }] };
    const view = buildOverview(buildOwnerContext(partial, NOV, TODAY)).snapshot.payout;
    assert.equal(view.status, "pending");
    assert.equal(view.paidCents, 1000);
    assert.equal(view.amountDueCents, 127000);
    // The open month is Pending too.
    assert.equal(buildOverview(buildOwnerContext(input, "2026-12", TODAY)).snapshot.payout.status, "pending");
  });

  test("the chart series is the last six months with data up to the selected month", () => {
    const wide: OwnerDataInput = { ...input, cars: input.cars.map((c) => ({ ...c, ledgerStart: "2026-01-01" })) };
    const overview = buildOverview(buildOwnerContext(wide, NOV, TODAY));
    assert.deepEqual(overview.series.map((p) => p.month), ["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"]);
    assert.deepEqual(buildOverview(buildOwnerContext(input, NOV, TODAY)).series.map((p) => p.month), ["2026-10", "2026-11"]);
  });

  test("the open month is flagged and utilization stops at today", () => {
    const dec = buildOverview(buildOwnerContext(input, "2026-12", TODAY));
    assert.equal(dec.open, true);
    assert.equal(dec.kpis.utilization.availableDays, 12); // 6 days x 2 cars
    const nov = buildOverview(buildOwnerContext(input, NOV, TODAY));
    assert.equal(nov.open, false);
    assert.equal(nov.kpis.utilization.availableDays, 60);
  });

  test("upcoming reservations show as reserved after today; cancelled ones do not; utilization is unchanged", () => {
    const withBooked: OwnerDataInput = {
      ...input,
      trips: [
        ...input.trips,
        trip(10, 1, "turo", "2026-12-10", "2026-12-12", "Booked", 0, false),
        trip(11, 1, "turo", "2026-12-20", "2026-12-22", "Guest cancellation", 0, false),
        trip(12, 1, "turo", "2026-12-05", "2026-12-08", "In-progress", 0, false),
      ],
    };
    const util = buildUtilization(buildOwnerContext(withBooked, "2026-12", TODAY));
    const days = util.heatmap.find((h) => h.carId === 1)?.days ?? [];
    const state = (d: string) => days.find((x) => x.date === d)?.state;
    assert.equal(state("2026-12-11"), "reserved");
    assert.equal(state("2026-12-12"), "future"); // checkout is not reserved
    assert.equal(state("2026-12-21"), "future"); // cancelled
    assert.equal(state("2026-12-06"), "booked"); // in-progress counts as booked through today
    assert.equal(state("2026-12-07"), "reserved"); // the rest of the running trip
    assert.equal(state("2026-12-08"), "future"); // checkout of the running trip
    assert.equal(state("2026-12-15"), "future");
    assert.equal(util.leadingPad, 2); // 2026-12-01 is a Tuesday, Sunday-start grid
    const base = buildUtilization(buildOwnerContext(input, "2026-12", TODAY));
    assert.equal(util.kpis.utilization.availableDays, base.kpis.utilization.availableDays);
    assert.equal(util.kpis.serviceDays, 0);
  });

  test("no cars is an empty zero model for every view", () => {
    const owner = buildOwnerContext({ cars: [], trips: [], expenses: [], payouts: [] }, NOV, TODAY);
    const overview = buildOverview(owner);
    assert.equal(overview.hasCars, false);
    assert.deepEqual(overview.months, []);
    assert.deepEqual(overview.vehicles, []);
    assert.equal(overview.kpis.revenueCents, 0);
    assert.equal(overview.kpis.adrCents, null);
    assert.equal(buildExpenses(owner).items.length, 0);
    assert.equal(buildEarnings(owner).kpis.ownerNetPerBookedDayCents, null);
    assert.equal(buildUtilization(owner).kpis.bestUtilized, null);
    assert.equal(buildVehicleDetail(owner, 1), null);
  });

  test("a car outside the owner's set has no detail view; one car has no rank", () => {
    const owner = buildOwnerContext(input, NOV, TODAY);
    assert.equal(buildVehicleDetail(owner, 3), null);
    assert.ok(buildVehicleDetail(owner, 1));
    const one: OwnerDataInput = { ...input, cars: [input.cars[0]], trips: input.trips.filter((t) => t.carId === 1) };
    assert.equal(buildVehicleDetail(buildOwnerContext(one, NOV, TODAY), 1)?.kpis.rank, null);
  });

  test("labels: platform groups, expense buckets and trip status classes", () => {
    assert.deepEqual(platformGroup("TURO"), { key: "turo", label: "Turo" });
    assert.deepEqual(platformGroup("wheelbase"), { key: "direct", label: "Direct" });
    assert.deepEqual(platformGroup("Direct"), { key: "direct", label: "Direct" });
    assert.deepEqual(platformGroup("direct"), { key: "direct", label: "Direct" });
    assert.deepEqual(platformGroup("manual"), { key: "other", label: "Other" });
    assert.deepEqual(platformGroup("Other"), { key: "other", label: "Other" });
    assert.equal(expenseBucket("fuel"), "fuel");
    assert.equal(expenseBucket("commission"), "other");
    assert.equal(expenseBucket("parking"), "other");
    assert.equal(tripStatusClass("Completed"), "completed");
    assert.equal(tripStatusClass("Returned"), "completed");
    assert.equal(tripStatusClass("On Vacation"), "in_progress");
    assert.equal(tripStatusClass("Guest cancellation"), "cancelled");
    assert.equal(tripStatusClass("Booked"), "other");
  });

  test("best utilized breaks a tie by booked days, then by car id", () => {
    const tie: OwnerDataInput = {
      cars: input.cars,
      trips: [
        trip(1, 2, "turo", "2026-11-01", "2026-11-02", "Completed", 1000),
        trip(2, 1, "turo", "2026-11-01", "2026-11-02", "Completed", 1000),
      ],
      expenses: [],
      payouts: [],
    };
    assert.equal(buildUtilization(buildOwnerContext(tie, NOV, TODAY)).kpis.bestUtilized?.carId, 1);
  });

  test("no response field carries a tier percentage, a guest name, or pending deposits", () => {
    const text = JSON.stringify([
      buildOverview(buildOwnerContext(input, NOV, TODAY)),
      buildEarnings(buildOwnerContext(input, NOV, TODAY)),
      buildExpenses(buildOwnerContext(input, NOV, TODAY)),
      buildVehicleDetail(buildOwnerContext(input, NOV, TODAY), 1),
    ]);
    for (const banned of ["feeRate", "bps", "guest", "pending", "tier"]) {
      assert.ok(!new RegExp(banned, "i").test(text.replace(/"status":"pending"/g, "")), banned);
    }
  });
});
