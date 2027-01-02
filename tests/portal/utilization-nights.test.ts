import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  averageDailyRate,
  bookedDayCount,
  carUtilizationDetail,
  clippedTripNights,
  computeUtilization,
  monthWindow,
  proratedIncomeCents,
  tripIncomeCents,
  withReservedDays,
  type IncomeTrip,
  type UtilizationTrip,
} from "../../lib/portal/utilization";

const trip = (startDate: string, endDate: string | null, status = "Completed"): UtilizationTrip => ({
  startDate,
  endDate,
  status,
});

const income = (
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

const DEC = { start: "2026-12-01", end: "2026-12-31" };
const JAN = { start: "2027-01-01", end: "2027-01-31" };

describe("utilization counts rented nights", () => {
  test("trip Dec 19 to Jan 2 gives 13 nights in December and 1 in January", () => {
    const spanning = trip("2026-12-19", "2027-01-02");
    assert.deepEqual(clippedTripNights(spanning.startDate, spanning.endDate, DEC), [
      "2026-12-19",
      "2026-12-20",
      "2026-12-21",
      "2026-12-22",
      "2026-12-23",
      "2026-12-24",
      "2026-12-25",
      "2026-12-26",
      "2026-12-27",
      "2026-12-28",
      "2026-12-29",
      "2026-12-30",
      "2026-12-31",
    ]);
    assert.equal(bookedDayCount([spanning], DEC), 13);
    assert.deepEqual(clippedTripNights(spanning.startDate, spanning.endDate, JAN), ["2027-01-01"]);
    assert.equal(bookedDayCount([spanning], JAN), 1);
  });

  test("Dec 11-16 is 5 nights and December with Dec 19-Jan 2 is 18/31; Dec 16 is not booked", () => {
    const short = trip("2026-12-11", "2026-12-16");
    const spanning = trip("2026-12-19", "2027-01-02");
    assert.equal(bookedDayCount([short], DEC), 5);
    const u = computeUtilization([short, spanning], monthWindow("2026-12", "2026-12-01", "2027-01-02"));
    assert.equal(u.bookedDays, 18);
    assert.equal(u.availableDays, 31);
    assert.equal(u.percentLabel, "58.1%");

    const detail = carUtilizationDetail(
      [income("2026-12-11", "2026-12-16", 25_000), income("2026-12-19", "2027-01-02", 40_000)],
      [],
      { ledgerStart: "2026-12-01", month: "2026-12", today: "2027-01-02" }
    );
    const byDate = new Map(detail.days.map((day) => [day.date, day.state]));
    assert.equal(byDate.get("2026-12-11"), "booked");
    assert.equal(byDate.get("2026-12-15"), "booked");
    assert.equal(byDate.get("2026-12-16"), "available");
    assert.equal(detail.utilization.bookedDays, 18);
    assert.equal(detail.utilization.availableDays, 31);
  });

  test("Dec 3-7 gives 4 nights", () => {
    assert.equal(bookedDayCount([trip("2026-12-03", "2026-12-07")], DEC), 4);
    assert.deepEqual(clippedTripNights("2026-12-03", "2026-12-07", DEC), [
      "2026-12-03",
      "2026-12-04",
      "2026-12-05",
      "2026-12-06",
    ]);
  });

  test("overlapping Dec 11-16 and Dec 14-18 give 7 nights", () => {
    assert.equal(
      bookedDayCount([trip("2026-12-11", "2026-12-16"), trip("2026-12-14", "2026-12-18")], DEC),
      7
    );
  });

  test("a trip ending on the 1st contributes 0 to that month", () => {
    assert.equal(bookedDayCount([trip("2026-11-28", "2026-12-01")], DEC), 0);
    assert.deepEqual(clippedTripNights("2026-11-28", "2026-12-01", DEC), []);
  });

  test("same-day trip gives 1", () => {
    assert.equal(bookedDayCount([trip("2026-12-25", "2026-12-25")], DEC), 1);
    assert.deepEqual(clippedTripNights("2026-12-25", "2026-12-25", DEC), ["2026-12-25"]);
  });

  test("Cancelled and Booked give 0; In-progress counts", () => {
    assert.equal(bookedDayCount([trip("2026-12-03", "2026-12-07", "Cancelled")], DEC), 0);
    assert.equal(bookedDayCount([trip("2026-12-03", "2026-12-07", "Guest cancellation")], DEC), 0);
    assert.equal(bookedDayCount([trip("2026-12-03", "2026-12-07", "Booked")], DEC), 0);
    assert.equal(bookedDayCount([trip("2026-12-03", "2026-12-07", "In-progress")], DEC), 4);
  });

  test("the current month stops at today", () => {
    const window = monthWindow("2026-12", "2026-12-01", "2026-12-06");
    assert.deepEqual(window, { start: "2026-12-01", end: "2026-12-06" });
    const u = computeUtilization([trip("2026-12-01", "2026-12-20", "In-progress")], window);
    assert.equal(u.bookedDays, 6);
    assert.equal(u.availableDays, 6);
    assert.equal(u.windowEnd, "2026-12-06");
  });

  test("reserved future days also exclude checkout", () => {
    const detail = carUtilizationDetail([], [], {
      ledgerStart: "2026-12-01",
      month: "2026-12",
      today: "2026-12-06",
    });
    const calendar = withReservedDays(detail, [trip("2026-12-10", "2026-12-12", "Booked")]);
    const byDate = new Map(calendar.days.map((day) => [day.date, day.state]));
    assert.equal(byDate.get("2026-12-10"), "reserved");
    assert.equal(byDate.get("2026-12-11"), "reserved");
    assert.equal(byDate.get("2026-12-12"), "future");
    assert.equal(calendar.reservedDays, 2);
    assert.equal(calendar.utilization.bookedDays, 0);
  });

  test("money and ADR are unchanged", () => {
    const five = income("2026-12-11", "2026-12-16", 25_000);
    const adr = averageDailyRate([five], DEC);
    assert.equal(adr.bookedDays, 5);
    assert.equal(adr.incomeCents, 25_000);
    assert.equal(adr.cents, 5_000);
    assert.equal(tripIncomeCents(five), 25_000);
    assert.equal(proratedIncomeCents(five, DEC), 25_000);

    const spanning = income("2026-12-19", "2027-01-02", 42_000);
    assert.equal(proratedIncomeCents(spanning, DEC) + proratedIncomeCents(spanning, JAN), 42_000);
    assert.equal(averageDailyRate([spanning], DEC).bookedDays, 13);
    assert.equal(averageDailyRate([spanning], JAN).bookedDays, 1);
    assert.equal(averageDailyRate([spanning], DEC).incomeCents, proratedIncomeCents(spanning, DEC));
  });
});
