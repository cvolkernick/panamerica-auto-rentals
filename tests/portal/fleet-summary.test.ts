import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { summarizeFleet, type FleetCarInput } from "../../lib/portal/fleet-summary";
import { createImportPreview } from "../../lib/portal/import/service";
import type { PlatformMapper } from "../../lib/portal/import/types";
import { wheelbaseMapper } from "../../lib/portal/import/wheelbase";
import type { PortalEnv } from "../../lib/portal/env";
import { call, DEALER, devEnv, PANAMERICA, requireDb, startLedgerEarly } from "./support";

// Synthetic data only: made-up plates, VINs, booking ids, and amounts.

function carInput(id: number, income: number, expense: number, fee: number, closing: number): FleetCarInput {
  return {
    car: { id, year: 2024, make: "Test", model: `Car${id}`, licensePlate: `T${id}` },
    statement: {
      incomeCents: income,
      extraMileageCents: 0,
      expenseCents: expense,
      managementFeeCents: fee,
      closingBalanceCents: closing,
      open: false,
    },
  };
}

describe("summarizeFleet (pure)", () => {
  test("totals are plain sums; due = fleet net to date minus payouts", () => {
    const summary = summarizeFleet({
      month: "2026-11",
      cars: [carInput(1, 100000, 20000, 20000, 60000), carInput(2, 50000, 80000, 10000, -40000)],
      payouts: [
        { id: 1, periodMonth: "2026-11", paidDate: "2026-12-02", amountCents: 5000, note: null },
        { id: 2, periodMonth: "2026-12", paidDate: "2026-12-03", amountCents: 99999, note: null },
      ],
    });
    assert.deepEqual(summary.totals, {
      grossCents: 150000,
      extraMileageCents: 0,
      expenseCents: 100000,
      panamericaShareCents: 30000,
      ownerNetCents: 20000,
      netToDateCents: 20000,
    });
    assert.deepEqual(summary.cars.map((row) => row.ownerNetCents), [60000, -40000]);
    // The December payout is after the selected month and does not count.
    assert.equal(summary.payouts.throughMonthCents, 5000);
    assert.equal(summary.payouts.thisMonthCents, 5000);
    assert.equal(summary.balanceCents, 15000);
    assert.equal(summary.amountDueCents, 15000);
  });

  test("a fleet shortfall shows a negative balance and zero due", () => {
    const summary = summarizeFleet({
      month: "2026-11",
      cars: [carInput(1, 0, 30000, 0, -30000)],
      payouts: [],
    });
    assert.equal(summary.balanceCents, -30000);
    assert.equal(summary.amountDueCents, 0);
  });

  test("no cars is an empty zero summary", () => {
    const summary = summarizeFleet({ month: "2026-11", cars: [], payouts: [] });
    assert.deepEqual(summary.cars, []);
    assert.equal(summary.totals.ownerNetCents, 0);
    assert.equal(summary.amountDueCents, 0);
  });
});

/** Stub rows: id,vin,start,end,payoutCents,taxCents,status */
const stubMapper: PlatformMapper = {
  platform: "stub",
  label: "Stub",
  canParse() {
    return false;
  },
  parse(input) {
    const lines = (input.file?.text ?? "").trim().split("\n").slice(1);
    return {
      ok: true,
      value: {
        trips: lines.map((line, index) => {
          const [externalTripId, vin, startDate, endDate, payout, tax, status] = line.split(",");
          const payoutCents = Number(payout);
          return {
            rowNumber: index + 2,
            externalTripId,
            externalVehicleId: null,
            vin,
            plate: null,
            plateCandidates: [],
            startAt: `${startDate} 10:00:00`,
            endAt: `${endDate} 10:00:00`,
            startDate,
            endDate,
            status: status || "Completed",
            grossCents: payoutCents,
            platformFeesCents: 0,
            payoutCents,
            taxCents: tax ? Number(tax) : null,
            pendingPayoutCents: 0,
            hasPending: false,
            countsAsIncome: (status || "Completed") !== "Booked",
            error: null,
          };
        }),
        reviewItems: [],
      },
    };
  },
};

async function importStub(env: PortalEnv, rows: string[]) {
  const text = `Stub ID,VIN,Start,End,Payout,Tax,Status\n${rows.join("\n")}\n`;
  const preview = await createImportPreview(
    requireDb(env),
    1,
    { platform: "stub", file: { filename: "stub.csv", text, bytes: text.length }, reservations: null, transactions: null },
    [stubMapper]
  );
  assert.equal(preview.ok, true);
  if (!preview.ok) return;
  const committed = await call(env, "POST", `/api/portal/admin/imports/${preview.payload.import.id}/commit`);
  assert.equal(committed.status, 200, committed.text);
}

/** The payout the real Wheelbase mapper produces for a trip with an Owner Refund taken out. */
function wheelbasePayoutWithOwnerRefund(): number {
  const reservations = [
    "Booking ID,Status,Vehicle Internal ID,Start,End,Start Time,End Time,Subtotal",
    "91000011,Returned,Rio-TEST111,2026-11-20,2026-11-27,36000,36000,280.00",
  ].join("\n");
  const transactions = [
    "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit",
    "2026-11-20,2026-11-21,#91000011 - Test Guest,Full Reservation Charge,$300.00,$9.00,$0.00,$291.00,$0.00",
    "2026-11-25,2026-11-25,#91000011 - Test Guest,Owner Refund,($100.00),($3.00),$0.00,$0.00,$0.00",
  ].join("\n");
  const parsed = wheelbaseMapper.parse({
    reservations: { filename: "b.csv", text: reservations, bytes: reservations.length },
    transactions: { filename: "t.csv", text: transactions, bytes: transactions.length },
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) throw new Error("parse");
  const payout = parsed.value.trips[0].payoutCents;
  assert.equal(typeof payout, "number");
  return payout as number;
}

function carBody(ownerId: number, n: number) {
  return {
    ownerId,
    year: 2024,
    make: "Testmake",
    model: `Model${n}`,
    color: "White",
    licensePlate: `FLT${n}`,
    vin: `1TSTFLEET0000000${n}`,
  };
}

async function addCar(env: PortalEnv, ownerId: number, n: number): Promise<number> {
  const created = await call(env, "POST", "/api/portal/admin/cars", carBody(ownerId, n));
  assert.equal(created.status, 201, created.text);
  const id = (created.data?.car as { id: number }).id;
  await startLedgerEarly(env, id);
  return id;
}

type CarStatementApi = {
  statement: {
    incomeCents: number;
    expenseCents: number;
    managementFeeCents: number;
    closingBalanceCents: number;
  };
};
type FleetApi = {
  cars: {
    carId: number;
    grossCents: number;
    expenseCents: number;
    panamericaShareCents: number;
    ownerNetCents: number;
    netToDateCents: number;
  }[];
  totals: {
    grossCents: number;
    expenseCents: number;
    panamericaShareCents: number;
    ownerNetCents: number;
    netToDateCents: number;
  };
  payouts: { throughMonthCents: number; thisMonthCents: number; thisMonth: unknown[]; all: unknown[] };
  balanceCents: number;
  amountDueCents: number;
};

async function fleetOf(env: PortalEnv, month: string, ownerId?: number): Promise<FleetApi> {
  const path = ownerId
    ? `/api/portal/admin/owners/${ownerId}/fleet-statement?month=${month}`
    : `/api/portal/fleet/statement?month=${month}`;
  const result = await call(env, "GET", path);
  assert.equal(result.status, 200, result.text);
  return result.data as unknown as FleetApi;
}

async function carOf(env: PortalEnv, carId: number, month: string, owner: boolean): Promise<CarStatementApi> {
  const path = owner ? `/api/portal/cars/${carId}/statement?month=${month}` : `/api/portal/admin/cars/${carId}/statement?month=${month}`;
  const result = await call(env, "GET", path);
  assert.equal(result.status, 200, result.text);
  return result.data as unknown as CarStatementApi;
}

describe("fleet summary API", () => {
  test("fleet totals equal the sum of the per-car statements to the cent (refund, mixed fee tiers, expenses)", async () => {
    const env = devEnv(PANAMERICA);
    const a = await addCar(env, 1, 1);
    const b = await addCar(env, 1, 2);
    const c = await addCar(env, 1, 3);
    const refundPayout = wheelbasePayoutWithOwnerRefund();
    assert.equal(refundPayout, 29100 - 9700);
    await importStub(env, [
      // Car A: a 3-day trip (20%) and an Owner-Refund-reduced 7-day trip (15%).
      "A1,1TSTFLEET00000001,2026-11-03,2026-11-06,45050,,Completed",
      `A2,1TSTFLEET00000001,2026-11-10,2026-11-17,${refundPayout},,Completed`,
      // Car B: a 25-day trip (10%) with tax pass-through; a booked (uncounted) trip.
      "B1,1TSTFLEET00000002,2026-11-02,2026-11-27,120707,707,Completed",
      "B2,1TSTFLEET00000002,2026-11-28,2026-11-30,99999,,Booked",
      // Car C: expenses only, so a shortfall in November.
      "C0,1TSTFLEET00000003,2026-10-05,2026-10-08,5000,,Completed",
    ]);
    for (const [carId, amountCents, note] of [
      [a, 12345, "Tires"],
      [b, 2001, "Detail"],
      [c, 30000, "Road-ready"],
    ] as const) {
      const made = await call(env, "POST", `/api/portal/admin/cars/${carId}/expenses`, {
        entryDate: "2026-11-12",
        category: "maintenance",
        amountCents,
        note,
      });
      assert.equal(made.status, 201, made.text);
    }

    for (const viewer of [env, env]) {
      const fleet = await fleetOf(viewer, "2026-11");
      assert.equal(fleet.cars.length, 3);
      const per = await Promise.all([a, b, c].map((id) => carOf(viewer, id, "2026-11", true)));
      let gross = 0;
      let expense = 0;
      let fee = 0;
      let net = 0;
      let toDate = 0;
      fleet.cars.forEach((row, index) => {
        const s = per[index].statement;
        assert.equal(row.grossCents, s.incomeCents);
        assert.equal(row.expenseCents, s.expenseCents);
        assert.equal(row.panamericaShareCents, s.managementFeeCents);
        assert.equal(row.ownerNetCents, s.incomeCents - s.expenseCents - s.managementFeeCents);
        assert.equal(row.netToDateCents, s.closingBalanceCents);
        gross += s.incomeCents;
        expense += s.expenseCents;
        fee += s.managementFeeCents;
        net += s.incomeCents - s.expenseCents - s.managementFeeCents;
        toDate += s.closingBalanceCents;
      });
      assert.deepEqual(fleet.totals, {
        grossCents: gross,
        extraMileageCents: 0,
        expenseCents: expense,
        panamericaShareCents: fee,
        ownerNetCents: net,
        netToDateCents: toDate,
      });
      assert.equal(fleet.totals.ownerNetCents, fleet.totals.grossCents - fleet.totals.expenseCents - fleet.totals.panamericaShareCents);
    }

    const fleet = await fleetOf(env, "2026-11");
    // Hand-checked figures. A1 45050 @20% = 9010; A2 19400 @15% = 2910; B1 120000 @10% = 12000.
    assert.equal(fleet.cars[0].panamericaShareCents, 9010 + 2910);
    assert.equal(fleet.cars[0].grossCents, 45050 + 19400);
    assert.equal(fleet.cars[1].grossCents, 120000);
    assert.equal(fleet.cars[1].panamericaShareCents, 12000);
    assert.equal(fleet.totals.grossCents, 45050 + 19400 + 120000);
    // Car C's October trip is before the ledger start? No: ledger start is 2000-01-01 here, so it counts in October.
    const carC = await carOf(env, c, "2026-11", true);
    assert.equal(carC.statement.closingBalanceCents, 5000 - 1000 - 30000);

    // One payout for the whole fleet: due = sum of car nets to date minus payouts.
    const paid = await call(env, "POST", "/api/portal/admin/owners/1/payouts", {
      periodMonth: "2026-11",
      paidDate: "2026-12-01",
      amountCents: 40000,
    });
    assert.equal(paid.status, 201, paid.text);
    const after = await fleetOf(env, "2026-11");
    assert.equal(after.payouts.throughMonthCents, 40000);
    assert.equal(after.payouts.thisMonthCents, 40000);
    assert.equal(after.balanceCents, after.totals.netToDateCents - 40000);
    assert.equal(after.amountDueCents, Math.max(0, after.totals.netToDateCents - 40000));
    // The per-car statements do not move when a payout is recorded.
    const carAAfter = await carOf(env, a, "2026-11", true);
    assert.equal(carAAfter.statement.closingBalanceCents, after.cars[0].netToDateCents);
  });

  test("a car with a shortfall nets against the other cars in the one payout", async () => {
    const env = devEnv(PANAMERICA);
    const a = await addCar(env, 1, 1);
    const b = await addCar(env, 1, 2);
    await importStub(env, ["A1,1TSTFLEET00000001,2026-11-03,2026-11-06,100000,,Completed"]);
    await call(env, "POST", `/api/portal/admin/cars/${b}/expenses`, {
      entryDate: "2026-11-04",
      category: "maintenance",
      amountCents: 30000,
    });
    const fleet = await fleetOf(env, "2026-11");
    const carA = await carOf(env, a, "2026-11", false);
    const carB = await carOf(env, b, "2026-11", false);
    assert.equal(carA.statement.closingBalanceCents, 80000);
    assert.equal(carB.statement.closingBalanceCents, -30000);
    assert.equal(fleet.amountDueCents, 50000);
  });

  test("a single-car owner still gets a summary", async () => {
    const env = devEnv(PANAMERICA);
    const a = await addCar(env, 1, 1);
    await importStub(env, ["A1,1TSTFLEET00000001,2026-11-03,2026-11-06,10000,,Completed"]);
    const fleet = await fleetOf(env, "2026-11");
    const car = await carOf(env, a, "2026-11", true);
    assert.equal(fleet.cars.length, 1);
    assert.equal(fleet.totals.ownerNetCents, car.statement.closingBalanceCents);
    assert.equal(fleet.amountDueCents, 8000);
  });

  test("an empty month is all zeros, and an owner with no cars gets an empty summary", async () => {
    const env = devEnv(PANAMERICA);
    await addCar(env, 1, 1);
    await importStub(env, ["A1,1TSTFLEET00000001,2026-11-03,2026-11-06,10000,,Completed"]);
    const before = await fleetOf(env, "2020-01");
    assert.deepEqual(before.totals, {
      grossCents: 0,
      extraMileageCents: 0,
      expenseCents: 0,
      panamericaShareCents: 0,
      ownerNetCents: 0,
      netToDateCents: 0,
    });
    assert.equal(before.amountDueCents, 0);
    assert.equal(before.payouts.all.length, 0);
    await call(env, "POST", "/api/portal/admin/owners", { name: "Dealer Partner", email: DEALER });
    const dealer = { ...env, PORTAL_DEV_EMAIL: DEALER };
    const none = await fleetOf(dealer, "2026-11");
    assert.deepEqual(none.cars, []);
    assert.equal(none.amountDueCents, 0);
    // No car to hold a payout.
    const refused = await call(env, "POST", "/api/portal/admin/owners/2/payouts", {
      periodMonth: "2026-11",
      paidDate: "2026-12-01",
      amountCents: 100,
    });
    assert.equal(refused.status, 400);
    const bad = await call(env, "GET", "/api/portal/fleet/statement?month=2026-13");
    assert.equal(bad.status, 400);
  });

  test("owner A never sees owner B's cars; an admin viewing an owner sees the same as that owner", async () => {
    const env = devEnv(PANAMERICA);
    await call(env, "POST", "/api/portal/admin/owners", { name: "Dealer Partner", email: DEALER });
    const mine = await addCar(env, 1, 1);
    const theirs1 = await addCar(env, 2, 2);
    const theirs2 = await addCar(env, 2, 3);
    await importStub(env, [
      "A1,1TSTFLEET00000001,2026-11-03,2026-11-06,10000,,Completed",
      "B1,1TSTFLEET00000002,2026-11-03,2026-11-06,20000,,Completed",
      "C1,1TSTFLEET00000003,2026-11-05,2026-11-08,30000,,Completed",
    ]);
    await call(env, "POST", "/api/portal/admin/owners/2/payouts", {
      periodMonth: "2026-11",
      paidDate: "2026-12-01",
      amountCents: 1000,
    });
    const dealer = { ...env, PORTAL_DEV_EMAIL: DEALER };
    const dealerFleet = await fleetOf(dealer, "2026-11");
    assert.deepEqual(dealerFleet.cars.map((row) => row.carId).sort(), [theirs1, theirs2].sort());
    assert.equal(JSON.stringify(dealerFleet).includes(`FLT1`), false);
    const adminSeesDealer = await fleetOf(env, "2026-11", 2);
    // Money matches; the owner payload is a redacted allowlist (no payout createdAt).
    assert.deepEqual(adminSeesDealer.totals, dealerFleet.totals);
    assert.deepEqual(
      adminSeesDealer.cars.map((row) => ({
        carId: row.carId,
        grossCents: row.grossCents,
        expenseCents: row.expenseCents,
        panamericaShareCents: row.panamericaShareCents,
        ownerNetCents: row.ownerNetCents,
        netToDateCents: row.netToDateCents,
      })),
      dealerFleet.cars.map((row) => ({
        carId: row.carId,
        grossCents: row.grossCents,
        expenseCents: row.expenseCents,
        panamericaShareCents: row.panamericaShareCents,
        ownerNetCents: row.ownerNetCents,
        netToDateCents: row.netToDateCents,
      })),
    );
    assert.equal(adminSeesDealer.balanceCents, dealerFleet.balanceCents);
    assert.equal(adminSeesDealer.amountDueCents, dealerFleet.amountDueCents);
    assert.equal(adminSeesDealer.payouts.throughMonthCents, dealerFleet.payouts.throughMonthCents);
    const adminPayout = (adminSeesDealer.payouts.all[0] ?? {}) as { createdAt?: string };
    const ownerPayout = (dealerFleet.payouts.all[0] ?? {}) as { createdAt?: string };
    assert.equal(typeof adminPayout.createdAt, "string");
    assert.equal("createdAt" in ownerPayout, false);
    const adminOwn = await fleetOf(env, "2026-11");
    assert.deepEqual(adminOwn.cars.map((row) => row.carId), [mine]);
    assert.equal(adminOwn.payouts.throughMonthCents, 0);
    // Owners cannot use the admin view, record payouts, or read a car they do not own.
    assert.equal((await call(dealer, "GET", "/api/portal/admin/owners/1/fleet-statement?month=2026-11")).status, 403);
    assert.equal((await call(dealer, "GET", "/api/portal/admin/owners/2/fleet-statement?month=2026-11")).status, 403);
    assert.equal((await call(dealer, "POST", "/api/portal/fleet/statement", {})).status, 404);
    assert.equal((await call(dealer, "GET", `/api/portal/cars/${mine}/statement?month=2026-11`)).status, 404);
    assert.equal((await call(env, "GET", "/api/portal/admin/owners/99/fleet-statement?month=2026-11")).status, 404);
  });

  test("payouts are not on any per-car statement, in the API or in the per-car screens", async () => {
    const env = devEnv(PANAMERICA);
    const a = await addCar(env, 1, 1);
    await importStub(env, ["A1,1TSTFLEET00000001,2026-11-03,2026-11-06,10000,,Completed"]);
    await call(env, "POST", "/api/portal/admin/owners/1/payouts", {
      periodMonth: "2026-11",
      paidDate: "2026-12-01",
      amountCents: 500,
    });
    for (const owner of [true, false]) {
      const text = JSON.stringify(await carOf(env, a, "2026-11", owner));
      assert.equal(/payouts|payoutDue|paidCents|endingBalance|overpaid|payout due/i.test(text), false);
    }
    for (const file of ["app/admin/statement-sheet.tsx", "app/admin/car-statement.tsx"]) {
      const source = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
      assert.equal(/payout/i.test(source), false, file);
    }
    const fleetSource = readFileSync(new URL("../../app/owner/fleet-summary.tsx", import.meta.url), "utf8");
    assert.equal(/Net amount due, all cars/.test(fleetSource), true);
    assert.equal(/data-owner-payouts-table/.test(fleetSource), true);
    assert.equal(/Payouts through/.test(fleetSource), true);
  });
});
