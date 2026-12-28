import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { listOwnedCars } from "../../lib/portal/db";
import { carUtilizationDetailFor, carUtilizationFor, fleetStatement } from "../../lib/portal/statement-store";
import { tripLengthDays } from "../../lib/portal/statement";
import {
  averageDailyRate,
  bookedDayCount,
  bookedDaySet,
  calendarLeadingPad,
  carUtilization,
  carUtilizationDetail,
  computeUtilization,
  lifetimeWindow,
  monthWindow,
  pooledUtilization,
  proratedIncomeCents,
  tripIncomeCents,
  type IncomeTrip,
  type UtilizationBlock,
  type UtilizationTrip,
} from "../../lib/portal/utilization";
import { devEnv, PANAMERICA, requireDb } from "./support";

// Synthetic data only.
const trip = (
  startDate: string,
  endDate: string | null,
  payoutCents: number,
  extra: Partial<IncomeTrip> = {}
): IncomeTrip => ({
  startDate,
  endDate,
  status: "Completed",
  countsAsIncome: true,
  payoutCents,
  ...extra,
});
const block = (startDate: string, endDate: string): UtilizationBlock => ({ startDate, endDate, kind: "service" });
const NOV = { start: "2026-11-01", end: "2026-11-30" };
const DEC = { start: "2026-12-01", end: "2026-12-31" };

describe("counted income", () => {
  test("payout minus tax minus delivery; missing tax and delivery are 0", () => {
    assert.equal(tripIncomeCents({ payoutCents: 10_000 }), 10_000);
    assert.equal(tripIncomeCents({ payoutCents: 10_000, taxCents: 600, deliveryCents: 1_500 }), 7_900);
    assert.equal(tripIncomeCents({ payoutCents: 10_000, taxCents: null, deliveryCents: null }), 10_000);
  });
});

describe("proration across a month boundary", () => {
  // Nov 28 - Dec 3 is 6 booked days on the calendar, but 5 rental days (nights): 3 in Nov, 2 in Dec.
  const spanning = trip("2026-11-28", "2026-12-03", 60_000);

  test("booked days split by day; ADR income splits by rental days", () => {
    assert.equal(bookedDayCount([spanning], NOV), 3);
    assert.equal(bookedDayCount([spanning], DEC), 3);
    assert.equal(proratedIncomeCents(spanning, NOV), 36_000);
    assert.equal(proratedIncomeCents(spanning, DEC), 24_000);
  });

  test("odd cents never get lost: adjacent windows sum to the trip income", () => {
    const odd = trip("2026-11-29", "2026-12-05", 10_001); // 6 rental days: 2 in Nov, 4 in Dec
    const nov = proratedIncomeCents(odd, NOV);
    const dec = proratedIncomeCents(odd, DEC);
    assert.equal(nov + dec, 10_001);
    assert.equal(nov, 3333);
    assert.equal(dec, 6668);
  });

  test("a window that does not touch the trip gets nothing", () => {
    assert.equal(proratedIncomeCents(spanning, { start: "2027-01-01", end: "2027-01-31" }), 0);
    assert.equal(proratedIncomeCents(spanning, { start: "2026-12-10", end: "2026-12-09" }), 0);
  });

  test("a trip with no end date is one day and keeps all its income", () => {
    assert.equal(proratedIncomeCents(trip("2026-11-05", null, 9_900), NOV), 9_900);
  });

  test("ADR divides by rental days (nights), the same length as the fee-tier trip length", () => {
    // Nov 3-5: 2 rental days; the calendar still counts 3 booked days (checkout day included).
    assert.equal(tripLengthDays("2026-11-03", "2026-11-05"), 2);
    assert.equal(bookedDayCount([trip("2026-11-03", "2026-11-05", 30_000)], NOV), 3);
    const adr = averageDailyRate([trip("2026-11-03", "2026-11-05", 30_000)], NOV);
    assert.equal(adr.bookedDays, 2);
    assert.equal(adr.cents, 15_000);
    assert.equal(adr.label, "$150.00");
  });
});

describe("average daily rate", () => {
  test("income per rental day, on counted income rather than gross", () => {
    const trips = [
      trip("2026-11-01", "2026-11-04", 40_000, { taxCents: 4_000, deliveryCents: 2_000 }), // 34,000 over 3 rental days
      trip("2026-11-10", "2026-11-11", 12_000), // 12,000 over 1 rental day
    ];
    const adr = averageDailyRate(trips, NOV);
    assert.equal(adr.incomeCents, 46_000);
    assert.equal(adr.bookedDays, 4);
    assert.equal(adr.cents, 11_500);
    assert.equal(adr.label, "$115.00");
  });

  test("in-progress trips are booked days for utilization but not for ADR", () => {
    const done = trip("2026-11-01", "2026-11-02", 20_000);
    const live = trip("2026-11-03", "2026-11-04", 5_000, { status: "In-progress", countsAsIncome: true });
    const liveNoIncome = trip("2026-11-05", "2026-11-06", 0, { status: "In-progress", countsAsIncome: false });
    const onVacation = trip("2026-11-07", "2026-11-08", 9_000, { status: "On Vacation" });
    const window = { start: "2026-11-01", end: "2026-11-10" };
    assert.equal(bookedDayCount([done, live, liveNoIncome, onVacation], window), 8);
    const adr = averageDailyRate([done, live, liveNoIncome, onVacation], window);
    assert.equal(adr.bookedDays, 1);
    assert.equal(adr.incomeCents, 20_000);
    assert.equal(adr.cents, 20_000);
  });

  test("cancellations, even paid ones, are not booked days and add no ADR income", () => {
    const paidCancel = trip("2026-11-05", "2026-11-06", 15_000, { status: "Guest cancellation" });
    const hostCancel = trip("2026-11-08", "2026-11-09", 3_000, { status: "Host cancellation" });
    const real = trip("2026-11-01", "2026-11-02", 20_000);
    assert.equal(bookedDayCount([paidCancel, hostCancel], NOV), 0);
    const adr = averageDailyRate([real, paidCancel, hostCancel], NOV);
    assert.equal(adr.bookedDays, 1);
    assert.equal(adr.incomeCents, 20_000);
  });

  test("trips that do not count as income, and Turo Booked, do not take part", () => {
    const noIncome = trip("2026-11-05", "2026-11-06", 0, { countsAsIncome: false });
    const upcoming = trip("2026-11-08", "2026-11-09", 8_000, { status: "Booked", countsAsIncome: false });
    const adr = averageDailyRate([noIncome, upcoming], NOV);
    assert.deepEqual(adr, { cents: null, label: "—", bookedDays: 0, incomeCents: 0 });
  });

  test("overlapping income trips share one day count", () => {
    const adr = averageDailyRate([trip("2026-11-01", "2026-11-03", 30_000), trip("2026-11-03", "2026-11-04", 20_000)], NOV);
    assert.equal(adr.bookedDays, 3); // rental days Nov 1-2 and Nov 3; checkout days excluded
    assert.equal(adr.incomeCents, 50_000);
  });

  test("wholly in the future or before the ledger start is an em dash", () => {
    const window = monthWindow("2027-01", null, "2026-12-02");
    assert.equal(averageDailyRate([trip("2027-01-05", "2027-01-06", 10_000)], window).label, "—");
  });
});

describe("car detail bundle", () => {
  const input = { ledgerStart: "2026-11-01", month: "2026-11", today: "2026-12-06" };
  const trips = [
    trip("2026-11-01", "2026-11-03", 30_000),
    trip("2026-11-10", "2026-11-12", 36_000),
    trip("2026-11-28", "2026-12-03", 60_000),
    trip("2026-11-20", "2026-11-21", 7_000, { status: "Guest cancellation" }),
  ];

  test("past month: tiles and calendar line up", () => {
    const detail = carUtilizationDetail(trips, [], input);
    assert.equal(detail.windowStart, "2026-11-01");
    assert.equal(detail.windowEnd, "2026-11-30");
    assert.equal(detail.utilization.bookedDays, 9); // 3 + 3 + 3
    assert.equal(detail.utilization.availableDays, 30);
    assert.equal(detail.utilization.percentLabel, "30.0%");
    assert.equal(detail.serviceDays, 0);
    assert.equal(detail.idleDays, 21);
    assert.equal(detail.days.length, 30);
    const booked = detail.days.filter((day) => day.state === "booked").map((day) => day.date);
    assert.deepEqual(booked, [
      "2026-11-01", "2026-11-02", "2026-11-03",
      "2026-11-10", "2026-11-11", "2026-11-12",
      "2026-11-28", "2026-11-29", "2026-11-30",
    ]);
    assert.equal(detail.days.filter((day) => day.state === "available").length, 21);
    // ADR uses rental days: 2 + 2 + 3 (Nov 28-30 of the Nov 28 - Dec 3 trip, 5 rental days).
    assert.equal(detail.adrBookedDays, 7);
    assert.equal(detail.adrIncomeCents, 30_000 + 36_000 + 36_000);
    assert.equal(detail.adrCents, 14_571);
    assert.equal(detail.adrLabel, "$145.71");
  });

  test("service blocks show on the calendar but leave utilization, denominator and ADR alone", () => {
    const without = carUtilizationDetail(trips, [], input);
    const withBlock = carUtilizationDetail(trips, [block("2026-11-17", "2026-11-18")], input);
    assert.deepEqual(withBlock.utilization, without.utilization);
    assert.equal(withBlock.utilization.availableDays, 30);
    assert.equal(withBlock.serviceDays, 2);
    assert.equal(withBlock.idleDays, without.idleDays - 2);
    assert.equal(withBlock.adrCents, without.adrCents);
    assert.deepEqual(
      withBlock.days.filter((day) => day.state === "service").map((day) => day.date),
      ["2026-11-17", "2026-11-18"]
    );
  });

  test("a trip and a block on the same day: the day is booked", () => {
    const detail = carUtilizationDetail(trips, [block("2026-11-02", "2026-11-05")], input);
    assert.equal(detail.serviceDays, 2); // Nov 4-5; Nov 2-3 are booked
    const byDate = new Map(detail.days.map((day) => [day.date, day.state]));
    assert.equal(byDate.get("2026-11-02"), "booked");
    assert.equal(byDate.get("2026-11-03"), "booked");
    assert.equal(byDate.get("2026-11-04"), "service");
  });

  test("blocks outside the window or before the ledger start add nothing", () => {
    const detail = carUtilizationDetail([], [block("2026-10-20", "2026-10-31"), block("2026-12-20", "2026-12-22")], input);
    assert.equal(detail.serviceDays, 0);
    assert.ok(detail.days.every((day) => day.state === "available"));
  });

  test("a block that crosses the month edge is clipped to the month", () => {
    const detail = carUtilizationDetail([], [block("2026-10-30", "2026-11-02")], input);
    assert.equal(detail.serviceDays, 2);
  });

  test("current month: days after today are future and not in the denominator", () => {
    const detail = carUtilizationDetail(
      [trip("2026-12-01", "2026-12-20", 100_000, { status: "In-progress", countsAsIncome: false })],
      [],
      { ledgerStart: "2026-11-01", month: "2026-12", today: "2026-12-06" }
    );
    assert.equal(detail.windowEnd, "2026-12-06");
    assert.equal(detail.utilization.availableDays, 6);
    assert.equal(detail.utilization.bookedDays, 6);
    assert.equal(detail.days.length, 31);
    assert.equal(detail.days.filter((day) => day.state === "booked").length, 6);
    assert.equal(detail.days.filter((day) => day.state === "future").length, 25);
    assert.equal(detail.adrLabel, "—");
  });

  test("ledger start mid-month: earlier days are out of the window", () => {
    const detail = carUtilizationDetail([trip("2026-11-10", "2026-11-12", 9_000)], [], {
      ledgerStart: "2026-11-21",
      month: "2026-11",
      today: "2026-12-06",
    });
    assert.equal(detail.utilization.availableDays, 10);
    assert.equal(detail.days.filter((day) => day.state === "out_of_window").length, 20);
    assert.equal(detail.days.filter((day) => day.state === "booked").length, 0);
    assert.equal(detail.adrLabel, "—");
  });

  test("future month and month before the ledger: em dashes, nothing booked", () => {
    const future = carUtilizationDetail([trip("2027-01-05", "2027-01-06", 10_000)], [], { ...input, month: "2027-01" });
    assert.equal(future.utilization.percentLabel, "—");
    assert.equal(future.idleDays, 0);
    assert.ok(future.days.every((day) => day.state === "future"));
    const before = carUtilizationDetail([trip("2026-10-05", "2026-10-06", 10_000)], [], { ...input, month: "2026-10" });
    assert.equal(before.utilization.availableDays, 0);
    assert.equal(before.adrLabel, "—");
    assert.ok(before.days.every((day) => day.state === "out_of_window"));
  });

  test("calendar covers every civil day, in order, including leap February", () => {
    const feb = carUtilizationDetail([], [], { ledgerStart: "2026-11-01", month: "2028-02", today: "2028-03-01" });
    assert.equal(feb.days.length, 29);
    assert.equal(feb.days[0].date, "2028-02-01");
    assert.equal(feb.days[28].date, "2028-02-29");
  });

  test("leading pad for a week grid: Nov 2026 starts on a Sunday, Dec on a Tuesday", () => {
    assert.equal(calendarLeadingPad("2026-11"), 0);
    assert.equal(calendarLeadingPad("2026-11", 1), 6);
    assert.equal(calendarLeadingPad("2026-12"), 2);
    assert.equal(calendarLeadingPad("2026-12", 1), 1);
  });
});

describe("existing callers keep their outputs (regression)", () => {
  const plain = (startDate: string, endDate: string | null, status = "Completed"): UtilizationTrip => ({
    startDate,
    endDate,
    status,
  });
  const sample = [
    plain("2026-10-29", "2026-11-03"),
    plain("2026-11-03", "2026-11-05"),
    plain("2026-11-08", "2026-11-09", "Guest cancellation"),
    plain("2026-11-20", "2026-12-20", "In-progress"),
    plain("2026-12-10", "2026-12-12", "Booked"),
  ];
  const callerInput = { ledgerStart: "2026-11-01", month: "2026-11", today: "2026-11-30" };

  test("carUtilization output is exactly what it was", () => {
    assert.deepEqual(carUtilization(sample, callerInput), {
      lifetime: {
        bookedDays: 16,
        availableDays: 30,
        ratio: 16 / 30,
        percentLabel: "53.3%",
        windowStart: "2026-11-01",
        windowEnd: "2026-11-30",
      },
      month: {
        bookedDays: 16,
        availableDays: 30,
        ratio: 16 / 30,
        percentLabel: "53.3%",
        windowStart: "2026-11-01",
        windowEnd: "2026-11-30",
      },
    });
  });

  test("computeUtilization and pooledUtilization output is exactly what it was", () => {
    assert.deepEqual(computeUtilization(sample, lifetimeWindow("2026-11-21", "2026-11-30")), {
      bookedDays: 10,
      availableDays: 10,
      ratio: 1,
      percentLabel: "100.0%",
      windowStart: "2026-11-21",
      windowEnd: "2026-11-30",
    });
    const a = computeUtilization([plain("2026-11-01", "2026-11-15")], lifetimeWindow("2026-11-01", "2026-11-30"));
    const b = computeUtilization([plain("2026-11-26", "2026-11-30")], lifetimeWindow("2026-11-26", "2026-11-30"));
    assert.deepEqual(pooledUtilization([a, b]), {
      bookedDays: 20,
      availableDays: 35,
      ratio: 20 / 35,
      percentLabel: "57.1%",
    });
  });

  test("the new bundle's utilization equals the old month figure, for any block list", () => {
    const withMoney = sample.map((item): IncomeTrip => ({ ...item, countsAsIncome: true, payoutCents: 1_000 }));
    const old = carUtilization(sample, callerInput).month;
    for (const blocks of [[], [block("2026-11-10", "2026-11-14")], [block("2026-11-01", "2026-11-30")]]) {
      assert.deepEqual(carUtilizationDetail(withMoney, blocks, callerInput).utilization, old);
    }
    assert.equal(bookedDaySet(sample, monthWindow("2026-11", "2026-11-01", "2026-11-30")).size, old.bookedDays);
  });

  test("carUtilizationFor and the fleet summary read the same on a seeded D1", async () => {
    const { db, ownerId, car, add } = await seed();
    const a = await car("RGA111", null);
    await add(a, "2026-10-29", "2026-11-03", "Completed", 1_000);
    await add(a, "2026-11-03", "2026-11-05", "Completed", 1_000);
    await add(a, "2026-11-08", "2026-11-09", "Guest cancellation", 1_000);
    await add(a, "2026-11-20", "2026-12-20", "In-progress", 0, 0);
    const today = "2026-11-30";
    const util = await carUtilizationFor(db, a, "2026-11", today);
    assert.equal(util.lifetime.bookedDays, 5 + 11);
    assert.equal(util.lifetime.availableDays, 30);
    assert.equal(util.lifetime.percentLabel, "53.3%");
    assert.deepEqual(util.month, util.lifetime);
    const cars = await listOwnedCars(db, ownerId);
    const fleet = await fleetStatement(db, cars, "2026-11", "2026-12");
    const row = fleet.cars.find((item) => item.utilization.lifetime.availableDays > 0);
    assert.ok(row);
  });
});

async function seed() {
  const env = devEnv(PANAMERICA);
  const db = requireDb(env);
  const owner = await db.prepare(`SELECT id FROM owners WHERE email = ?`).bind(PANAMERICA).first<{ id: number }>();
  let ownerId = owner?.id;
  if (!ownerId) {
    const r = await db.prepare(`INSERT INTO owners (name, email, is_admin) VALUES ('Owner', ?, 1)`).bind(PANAMERICA).run();
    ownerId = Number(r.meta.last_row_id);
  }
  const car = async (plate: string, ledger: string | null) => {
    const r = await db
      .prepare(
        `INSERT INTO cars (owner_id, year, make, model, color, license_plate, vin, ledger_start_date)
         VALUES (?, 2023, 'Test', 'Car', 'Black', ?, ?, ?)`
      )
      .bind(ownerId, plate, `VIN${plate}`.padEnd(17, "0").slice(0, 17), ledger)
      .run();
    return Number(r.meta.last_row_id);
  };
  let n = 0;
  const add = (
    carId: number,
    start: string,
    end: string | null,
    status: string,
    payout: number,
    countsAsIncome = 1,
    tax: number | null = null,
    delivery: number | null = null
  ) =>
    db
      .prepare(
        `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents, tax_cents, delivery_cents)
         VALUES (?, 'turo', ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(carId, `D${(n += 1)}`, start, end, status, countsAsIncome, payout, tax, delivery)
      .run();
  return { env, db, ownerId, car, add };
}

describe("store loader (in-memory D1, read-only)", () => {
  test("reads trips, applies counted income and the ledger start, takes injected blocks", async () => {
    const { db, car, add } = await seed();
    const a = await car("DTL111", null);
    await add(a, "2026-11-01", "2026-11-04", "Completed", 40_000, 1, 4_000, 2_000); // 34,000 income, 4 days
    await add(a, "2026-11-10", "2026-11-11", "Completed", 12_000);
    await add(a, "2026-11-20", "2026-11-21", "Guest cancellation", 5_000); // paid cancel, income, not booked
    await add(a, "2026-11-28", "2026-12-03", "Completed", 60_000);
    await add(a, "2026-12-05", "2026-12-09", "In-progress", 0, 0); // clipped at today (Dec 6)
    await add(a, "2026-12-20", "2026-12-22", "Booked", 0, 0); // future, ignored
    const nov = await carUtilizationDetailFor(db, a, "2026-11", "2026-12-06", [block("2026-11-15", "2026-11-16")]);
    assert.equal(nov.utilization.bookedDays, 4 + 2 + 3);
    assert.equal(nov.utilization.availableDays, 30);
    assert.equal(nov.serviceDays, 2);
    assert.equal(nov.adrIncomeCents, 34_000 + 12_000 + 36_000);
    assert.equal(nov.adrBookedDays, 7);
    assert.equal(nov.adrCents, 11_714);
    const dec = await carUtilizationDetailFor(db, a, "2026-12", "2026-12-06");
    assert.equal(dec.utilization.availableDays, 6);
    assert.equal(dec.utilization.bookedDays, 3 + 2); // Dec 1-3 and Dec 5-6
    assert.equal(dec.adrBookedDays, 2); // Dec 1-2 of the Nov 28 - Dec 3 trip; Dec 3 is checkout
    assert.equal(dec.adrIncomeCents, 24_000);
    assert.equal(dec.serviceDays, 0);
    // The month figure matches what every existing caller already reads.
    const old = await carUtilizationFor(db, a, "2026-12", "2026-12-06");
    assert.deepEqual(dec.utilization, old.month);
    assert.deepEqual(nov.utilization, (await carUtilizationFor(db, a, "2026-11", "2026-12-06")).month);
  });

  test("a car with a later ledger start only counts from that day", async () => {
    const { db, car, add } = await seed();
    const b = await car("DTL222", "2026-11-21");
    await add(b, "2026-11-10", "2026-11-12", "Completed", 9_000);
    await add(b, "2026-11-22", "2026-11-23", "Completed", 8_000);
    const detail = await carUtilizationDetailFor(db, b, "2026-11", "2026-11-30");
    assert.equal(detail.utilization.availableDays, 10);
    assert.equal(detail.utilization.bookedDays, 2);
    assert.equal(detail.adrIncomeCents, 8_000);
    assert.equal(detail.adrCents, 8_000); // 1 rental day (Nov 22)
  });

  test("a car with no trips: nothing booked, ADR em dash", async () => {
    const { db, car } = await seed();
    const c = await car("DTL333", null);
    const detail = await carUtilizationDetailFor(db, c, "2026-11", "2026-11-30");
    assert.equal(detail.utilization.percentLabel, "0.0%");
    assert.equal(detail.adrLabel, "—");
    assert.equal(detail.idleDays, 30);
  });
});
