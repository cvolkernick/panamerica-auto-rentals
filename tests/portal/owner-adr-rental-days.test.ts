import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import {
  averageDailyRate,
  bookedDayCount,
  passThroughTaxCents,
  proratedIncomeCents,
  rentalDayRange,
  rentalDaySet,
  tripIncomeCents,
  type IncomeTrip,
} from "../../lib/portal/utilization";
import { ADR_HELP, ADR_LABEL } from "../../components/portal/owner-ui";

// Owner Portal ADR: rental-day denominator, month-boundary proration, partial Wheelbase payout tax,
// and the before/after figures for one owner's two cars (cars "A" and "B") in Nov and Dec 2026.
// Money values are the production trip amounts; no renter or owner names are used.

const day = (n: number) => new Date(n * 86_400_000).toISOString().slice(0, 10);

describe("rental-day denominator", () => {
  test("rental days are end - start (nights); same-day and missing end count as 1", () => {
    const len = (s: string, e: string | null) => {
      const r = rentalDayRange(s, e);
      return r.last - r.first + 1;
    };
    assert.equal(len("2026-12-11", "2026-12-16"), 5);
    assert.equal(len("2026-12-12", "2026-12-19"), 7);
    assert.equal(len("2026-12-25", "2026-12-25"), 1);
    assert.equal(len("2026-11-05", null), 1);
    assert.equal(len("2026-11-05", "2026-11-01"), 1);
  });

  test("a 5-day rental Dec 11-16 and a 7-day rental Dec 12-19 divide by 5 and 7, not 6 and 8", () => {
    const dec = { start: "2026-12-01", end: "2026-12-27" };
    const five = averageDailyRate([trip("2026-12-11", "2026-12-16", 25_000)], dec);
    assert.equal(five.bookedDays, 5);
    assert.equal(five.cents, 5_000);
    const seven = averageDailyRate([trip("2026-12-12", "2026-12-19", 35_000)], dec);
    assert.equal(seven.bookedDays, 7);
    assert.equal(seven.cents, 5_000);
  });

  test("same-day trip counts as one rental day", () => {
    const adr = averageDailyRate([trip("2026-12-25", "2026-12-25", 5_670)], { start: "2026-12-01", end: "2026-12-27" });
    assert.equal(adr.bookedDays, 1);
    assert.equal(adr.cents, 5_670);
  });

  test("checkout day of one trip and start of the next are not double counted", () => {
    const dec = { start: "2026-12-01", end: "2026-12-27" };
    const trips = [trip("2026-12-12", "2026-12-19", 24_696), trip("2026-12-19", "2026-12-21", 8_550)];
    assert.equal(bookedDayCount(trips, dec), 10); // calendar: Dec 12-21 inclusive
    assert.equal(rentalDaySet(trips, dec).size, 9); // rental days Dec 12-18 and Dec 19-20
  });

  test("calendar / utilization booked days stay inclusive of the checkout day", () => {
    const dec = { start: "2026-12-01", end: "2026-12-27" };
    assert.equal(bookedDayCount([trip("2026-12-11", "2026-12-16", 1)], dec), 6);
  });
});

describe("month-boundary proration by rental days", () => {
  // Nov 25 - Dec 9: 14 rental days. Nov 25-30 = 6, Dec 1-8 = 8, Dec 9 is checkout.
  const spanning = trip("2026-11-25", "2026-12-09", 73_848, { platform: "wheelbase", grossCents: 79_086 });

  test("splits by rental days and never double counts the checkout day", () => {
    const nov = proratedIncomeCents(spanning, { start: "2026-11-01", end: "2026-11-30" });
    const dec = proratedIncomeCents(spanning, { start: "2026-12-01", end: "2026-12-31" });
    assert.equal(nov, Math.floor((73_848 * 6) / 14));
    assert.equal(dec, 73_848 - Math.floor((73_848 * 6) / 14));
    assert.equal(nov + dec, 73_848);
    const adrNov = averageDailyRate([spanning], { start: "2026-11-01", end: "2026-11-30" });
    const adrDec = averageDailyRate([spanning], { start: "2026-12-01", end: "2026-12-31" });
    assert.equal(adrNov.bookedDays, 6);
    assert.equal(adrDec.bookedDays, 8);
  });

  test("a trip that checks out on the 1st puts no rental day in the new month", () => {
    const t = trip("2026-11-28", "2026-12-01", 30_000);
    assert.equal(proratedIncomeCents(t, { start: "2026-11-01", end: "2026-11-30" }), 30_000);
    assert.equal(proratedIncomeCents(t, { start: "2026-12-01", end: "2026-12-31" }), 0);
    assert.equal(averageDailyRate([t], { start: "2026-12-01", end: "2026-12-31" }).bookedDays, 0);
  });

  test("a window clipped at today only counts rental days through today", () => {
    const t = trip("2026-12-24", "2026-12-30", 30_000); // 6 rental days Dec 24-29
    const adr = averageDailyRate([t], { start: "2026-12-01", end: "2026-12-26" });
    assert.equal(adr.bookedDays, 3);
    assert.equal(adr.incomeCents, 15_000);
  });

  test("rental day numbers line up with dates", () => {
    const r = rentalDayRange("2026-12-30", "2027-01-02");
    assert.deepEqual([day(r.first), day(r.last)], ["2026-12-30", "2027-01-01"]);
  });
});

describe("Wheelbase tax on partial payouts", () => {
  // Booking 17348337 (car A, Dec 11-16): payout $187.58, booking tax $59.81, subtotal $731.95.
  const partial = { payoutCents: 18_758, taxCents: 5_981, grossCents: 73_195, platform: "wheelbase" };

  test("partial payout: only the collected share of the booking tax comes off", () => {
    assert.equal(passThroughTaxCents(partial), 1_533); // round(5981 * 18758 / 73195)
    assert.equal(tripIncomeCents(partial), 17_225);
  });

  test("fully paid Wheelbase trips keep subtracting the full tax", () => {
    assert.equal(tripIncomeCents({ payoutCents: 31_468, taxCents: 2_835, grossCents: 30_002, platform: "wheelbase" }), 28_633);
    assert.equal(tripIncomeCents({ payoutCents: 58_555, taxCents: 5_274, grossCents: 55_680, platform: "wheelbase" }), 53_281);
    assert.equal(tripIncomeCents({ payoutCents: 80_998, taxCents: 7_150, grossCents: 79_086, platform: "wheelbase" }), 73_848);
    assert.equal(tripIncomeCents({ payoutCents: 32_063, taxCents: 3_450, grossCents: 30_000, platform: "wheelbase" }), 28_613);
  });

  test("without gross or platform, or on other platforms, tax is unchanged", () => {
    assert.equal(passThroughTaxCents({ payoutCents: 18_758, taxCents: 5_981 }), 5_981);
    assert.equal(passThroughTaxCents({ ...partial, platform: "turo" }), 5_981);
    assert.equal(passThroughTaxCents({ ...partial, grossCents: null }), 5_981);
    assert.equal(passThroughTaxCents({ payoutCents: -72, taxCents: 587, grossCents: 5_100, platform: "wheelbase" }), 587);
  });

  test("retained extras and reimbursements still come off", () => {
    assert.equal(tripIncomeCents({ ...partial, reimbursementCents: 12_777 }), 4_448);
  });
});

function trip(startDate: string, endDate: string | null, payoutCents: number, extra: Partial<IncomeTrip> = {}): IncomeTrip {
  return { startDate, endDate, status: "Completed", countsAsIncome: true, payoutCents, ...extra };
}

// ---- One owner's cars A (Wheelbase) and B (Wheelbase + Turo), production amounts ----
const wb = (startDate: string, endDate: string, status: string, payoutCents: number, taxCents: number, grossCents: number): IncomeTrip => ({
  startDate,
  endDate,
  status,
  countsAsIncome: true,
  payoutCents,
  taxCents,
  grossCents,
  platform: "wheelbase",
});
const carA: IncomeTrip[] = [
  wb("2026-11-05", "2026-11-12", "Returned", 31_468, 2_835, 30_002),
  wb("2026-11-13", "2026-11-25", "Returned", 58_555, 5_274, 55_680),
  wb("2026-12-11", "2026-12-16", "Returned", 18_758, 5_981, 73_195),
  wb("2026-12-19", "2026-12-26", "On Vacation", 32_063, 3_450, 30_000),
];
const carB: IncomeTrip[] = [
  wb("2026-11-25", "2026-12-09", "Returned", 80_998, 7_150, 79_086),
  trip("2026-12-12", "2026-12-19", 24_696, { platform: "turo" }),
  trip("2026-12-19", "2026-12-21", 8_550, { platform: "turo" }),
  trip("2026-12-22", "2026-12-24", 6_623, { platform: "turo" }),
  trip("2026-12-25", "2026-12-25", 5_670, { platform: "turo" }),
];

const NOV = { start: "2026-11-01", end: "2026-11-30" };
const DEC = { start: "2026-12-01", end: "2026-12-27" };

/** Pooled across cars, the same way owner analytics pools ADR (sum income / sum days, per car). */
function pooled(cars: IncomeTrip[][], window: { start: string; end: string }) {
  let incomeCents = 0;
  let bookedDays = 0;
  for (const car of cars) {
    const adr = averageDailyRate(car, window);
    incomeCents += adr.incomeCents;
    bookedDays += adr.bookedDays;
  }
  return { incomeCents, bookedDays, cents: bookedDays ? Math.round(incomeCents / bookedDays) : null };
}

/** The previous ADR: inclusive booked days and the full stored tax. */
function before(cars: IncomeTrip[][], window: { start: string; end: string }) {
  const n = (s: string) => Math.round(Date.parse(s + "T00:00:00Z") / 86_400_000);
  let incomeCents = 0;
  let days = 0;
  for (const car of cars) {
    const set = new Set<number>();
    for (const t of car) {
      if (!t.countsAsIncome || !["returned", "completed"].includes((t.status ?? "").toLowerCase())) continue;
      const first = n(t.startDate);
      const last = t.endDate ? n(t.endDate) : first;
      const lo = Math.max(first, n(window.start));
      const hi = Math.min(last, n(window.end));
      if (lo > hi) continue;
      for (let d = lo; d <= hi; d++) set.add(d);
      const income = t.payoutCents - (t.taxCents ?? 0);
      const total = last - first + 1;
      incomeCents += Math.floor((income * (hi - first + 1)) / total) - Math.floor((income * (lo - first)) / total);
    }
    days += set.size;
  }
  return { incomeCents, bookedDays: days, cents: days ? Math.round(incomeCents / days) : null };
}

describe("owner with cars A and B: Nov and Dec 2026 before and after", () => {
  test("December before: $1,026.25 / 29 inclusive days = $35.39", () => {
    assert.deepEqual(before([carA, carB], DEC), { incomeCents: 102_625, bookedDays: 29, cents: 3_539 });
    assert.deepEqual(before([carA], DEC), { incomeCents: 12_777, bookedDays: 6, cents: 2_130 });
  });

  test("after: rental days and partial-payout tax", () => {
    assert.deepEqual(pooled([carA], NOV), { incomeCents: 81_914, bookedDays: 19, cents: 4_311 });
    assert.deepEqual(pooled([carB], NOV), { incomeCents: 31_649, bookedDays: 6, cents: 5_275 });
    assert.deepEqual(pooled([carA, carB], NOV), { incomeCents: 113_563, bookedDays: 25, cents: 4_543 });

    assert.deepEqual(pooled([carA], DEC), { incomeCents: 17_225, bookedDays: 5, cents: 3_445 });
    assert.deepEqual(pooled([carB], DEC), { incomeCents: 87_738, bookedDays: 20, cents: 4_387 });
    assert.deepEqual(pooled([carA, carB], DEC), { incomeCents: 104_963, bookedDays: 25, cents: 4_199 });
  });

  test("before figures for November", () => {
    assert.deepEqual(before([carA], NOV), { incomeCents: 81_914, bookedDays: 21, cents: 3_901 });
    assert.deepEqual(before([carB], NOV), { incomeCents: 29_539, bookedDays: 6, cents: 4_923 });
    assert.deepEqual(before([carA, carB], NOV), { incomeCents: 111_453, bookedDays: 27, cents: 4_128 });
  });

  test("December once the Dec 19-26 trip is Returned", () => {
    const returnedA = carA.map((t) => ((t.status ?? "") === "On Vacation" ? { ...t, status: "Returned" } : t));
    assert.deepEqual(pooled([returnedA], DEC), { incomeCents: 45_838, bookedDays: 12, cents: 3_820 });
    assert.deepEqual(pooled([returnedA, carB], DEC), { incomeCents: 133_576, bookedDays: 32, cents: 4_174 });
  });
});

describe("ADR label and help text", () => {
  test("label says payout per rental day and help says net of fees and tax, in-progress excluded", () => {
    assert.equal(ADR_LABEL, "Avg payout / rental day");
    assert.match(ADR_HELP, /net of platform fees and pass-through tax/);
    assert.match(ADR_HELP, /in progress are not counted/);
    const view = readFileSync(new URL("../../app/owner/utilization/utilization-view.tsx", import.meta.url), "utf8");
    assert.match(view, /label=\{ADR_LABEL\}/);
    assert.match(view, /title=\{ADR_HELP\}/);
    assert.match(view, /in-progress trips excluded/);
    assert.doesNotMatch(view, /label="Average daily rate"/);
  });
});
