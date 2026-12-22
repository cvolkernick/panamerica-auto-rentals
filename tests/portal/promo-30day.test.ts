import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { expandPaymentTrips, type PaymentInput } from "../../lib/portal/payout-statements";
import {
  addDays,
  buildStatements,
  feeForTrip,
  managementFeeCents,
  monthOverlapsPromoWindow,
  promoDaysForTrip,
  promoWindow,
  proratedManagementFeeCents,
  tripLengthDays,
  type StatementTripInput,
} from "../../lib/portal/statement";
import {
  carStatement,
  fleetManagementFeesByMonth,
  fleetStatement,
} from "../../lib/portal/statement-store";
import { getCarById } from "../../lib/portal/db";
import { buildManagerAccrual } from "../../lib/portal/managers";
import { handlePortal } from "../../lib/portal/handler";
import type { PortalEnv } from "../../lib/portal/env";
import { call, devEnv, PANAMERICA, requireDb } from "./support";

const MIGRATION = "0046_owner_promo_start_date.sql";
const MIGRATION_SHA256 = "6f43fcc11636c10f4cedf7da0cd519479f5e00c1c129e23812cdbc6c3d9d9922";

function migrationsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "../../migrations");
}

function trip(overrides: Partial<StatementTripInput> = {}): StatementTripInput {
  return {
    id: 1,
    platform: "turo",
    externalTripId: "T-1",
    startDate: "2027-01-10",
    endDate: "2027-01-14",
    status: "Completed",
    countsAsIncome: true,
    incomeCents: 100000,
    hasPending: false,
    pendingPayoutCents: null,
    ...overrides,
  };
}

// Window: 2027-01-10 .. 2027-02-08 (30 days), end exclusive 2027-02-09.
const START = "2027-01-10";
const ROLLING = { promoStartDate: START };

function fee(t: StatementTripInput, options: { promoStartDate?: string | null; promoFirstMonth?: string | null }) {
  return feeForTrip(t, options);
}

describe("0046_owner_promo_start_date migration safety", () => {
  test("migration is strictly additive, keeps promo_first_month, and matches pinned sha256", () => {
    const raw = readFileSync(join(migrationsDir(), MIGRATION));
    const hash = createHash("sha256").update(raw).digest("hex");
    assert.equal(hash, MIGRATION_SHA256);
    const statements = raw
      .toString("utf8")
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith("--") && line.trim().length > 0)
      .join("\n");
    assert.equal(statements.trim(), "ALTER TABLE owners ADD COLUMN promo_start_date TEXT;");
    assert.doesNotMatch(statements, /DROP|DELETE|UPDATE|INSERT/i);
  });

  test("existing seeded owners have promo_start_date = NULL", async () => {
    const db = requireDb(devEnv(PANAMERICA));
    const row = await db
      .prepare("SELECT promo_start_date, promo_first_month FROM owners WHERE id = 1")
      .first<{ promo_start_date: string | null; promo_first_month: string | null }>();
    assert.equal(row?.promo_start_date ?? null, null);
    assert.equal(row?.promo_first_month ?? null, null);
  });
});

describe("rolling 30-day window math (statement.ts)", () => {
  test("window is 30 calendar days: start through start + 29", () => {
    assert.deepEqual(promoWindow(START), { startDate: START, endExclusive: "2027-02-09", lastDate: "2027-02-08" });
    assert.equal(promoWindow(null), null);
    assert.equal(promoWindow("2027-02-30"), null);
    assert.equal(addDays("2027-02-27", 3), "2027-03-02");
  });

  test("promoDays counts trip days startDate + 0 .. startDate + N - 1 inside the window", () => {
    // Whole trip inside
    assert.equal(promoDaysForTrip({ startDate: "2027-01-10", endDate: "2027-01-14" }, START), 4);
    // Last window day is start + 29 (inclusive); start + 30 is outside
    assert.equal(promoDaysForTrip({ startDate: "2027-02-08", endDate: "2027-02-09" }, START), 1);
    assert.equal(promoDaysForTrip({ startDate: "2027-02-09", endDate: "2027-02-10" }, START), 0);
    // Straddles the start: 01-07, 01-08, 01-09 outside; 01-10, 01-11 inside
    assert.equal(promoDaysForTrip({ startDate: "2027-01-07", endDate: "2027-01-12" }, START), 2);
    // Straddles the cutoff: 02-06, 02-07, 02-08 inside; 02-09, 02-10 outside
    assert.equal(promoDaysForTrip({ startDate: "2027-02-06", endDate: "2027-02-11" }, START), 3);
    // Same-day trip counts 1 day
    assert.equal(tripLengthDays("2027-01-10", "2027-01-10"), 1);
    assert.equal(promoDaysForTrip({ startDate: "2027-01-10", endDate: "2027-01-10" }, START), 1);
  });

  test("whole trip inside the window: exact 50% (10% / 7.5% / 5%)", () => {
    const short = fee(trip({ startDate: "2027-01-10", endDate: "2027-01-14", incomeCents: 100000 }), ROLLING); // 4d
    assert.equal(short.feeRateBps, 1000);
    assert.equal(short.feeCents, 10000);
    const mid = fee(trip({ startDate: "2027-01-12", endDate: "2027-01-22", incomeCents: 100000 }), ROLLING); // 10d
    assert.equal(mid.feeRateBps, 750);
    assert.equal(mid.feeCents, 7500);
    const long = fee(trip({ startDate: "2027-01-11", endDate: "2027-02-05", incomeCents: 100000 }), ROLLING); // 25d
    assert.equal(long.feeRateBps, 500);
    assert.equal(long.feeCents, 5000);
    // Trip ending exactly on the last window day: 30 days, all inside -> 5%
    const edge = fee(trip({ startDate: "2027-01-10", endDate: "2027-02-09", incomeCents: 100000 }), ROLLING);
    assert.equal(edge.days, 30);
    assert.equal(edge.feeCents, 5000);
    assert.equal(edge.promoDays, 30);
  });

  test("whole trip outside the window: standard (20% / 15% / 10%)", () => {
    const before = fee(trip({ startDate: "2027-01-02", endDate: "2027-01-06", incomeCents: 100000 }), ROLLING);
    assert.equal(before.feeRateBps, 2000);
    assert.equal(before.feeCents, 20000);
    assert.equal(before.promoDays, undefined);
    const after = fee(trip({ startDate: "2027-02-09", endDate: "2027-02-19", incomeCents: 100000 }), ROLLING); // 10d
    assert.equal(after.feeRateBps, 1500);
    assert.equal(after.feeCents, 15000);
    const longAfter = fee(trip({ startDate: "2027-03-01", endDate: "2027-03-26", incomeCents: 100000 }), ROLLING);
    assert.equal(longAfter.feeCents, 10000);
  });

  test("straddling the start date: exact day-prorated cents", () => {
    // 5 days 01-07..01-11: 2 inside. Tier <7 -> 20% / 10%. (2*1000 + 3*2000)/5 = 1600 bps.
    const t = fee(trip({ startDate: "2027-01-07", endDate: "2027-01-12", incomeCents: 100000 }), ROLLING);
    assert.equal(t.days, 5);
    assert.equal(t.promoDays, 2);
    assert.equal(t.promoTripDays, 5);
    assert.equal(t.feeRateBps, 1600);
    assert.equal(t.feeCents, 16000);
    // Odd cents: base 33333 -> floor((33333*8000 + 25000)/50000) = 5333.28 -> 5333
    const odd = fee(trip({ startDate: "2027-01-07", endDate: "2027-01-12", incomeCents: 33333 }), ROLLING);
    assert.equal(odd.feeCents, 5333);
  });

  test("straddling the day-30 cutoff: exact day-prorated cents", () => {
    // 5 days 02-06..02-10: 3 inside. (3*1000 + 2*2000)/5 = 1400 bps.
    const t = fee(trip({ startDate: "2027-02-06", endDate: "2027-02-11", incomeCents: 100000 }), ROLLING);
    assert.equal(t.promoDays, 3);
    assert.equal(t.feeRateBps, 1400);
    assert.equal(t.feeCents, 14000);
    // 10-day tier (15% / 7.5%): 02-04..02-13 -> 5 inside. (5*750 + 5*1500)/10 = 1125 bps.
    const mid = fee(trip({ startDate: "2027-02-04", endDate: "2027-02-14", incomeCents: 123457 }), ROLLING);
    assert.equal(mid.days, 10);
    assert.equal(mid.promoDays, 5);
    assert.equal(mid.feeRateBps, 1125);
    // floor((123457*11250 + 50000) / 100000) = 13888.9625 -> 13889
    assert.equal(mid.feeCents, 13889);
  });

  test("proration endpoints equal the plain standard and promo fees; half-up rounding", () => {
    for (const base of [1, 5, 50, 999, 12345, 100000, 333333]) {
      for (const days of [1, 3, 7, 10, 21, 22, 30, 45]) {
        assert.equal(proratedManagementFeeCents(base, days, 0, 2000, 1000), managementFeeCents(base, 2000));
        assert.equal(proratedManagementFeeCents(base, days, days, 1500, 750), managementFeeCents(base, 750));
      }
    }
    // Exactly half a cent rounds up: base 1, 1 of 2 days at 5000 bps -> 0.25? use weighted 2500: 1*2500/20000=0.125
    assert.equal(proratedManagementFeeCents(4, 2, 1, 5000, 0), 1); // 4 * 5000 / 20000 = 1
    assert.equal(proratedManagementFeeCents(2, 2, 1, 5000, 0), 1); // 0.5 -> 1
  });

  test("month overlap for the statement callout", () => {
    assert.equal(monthOverlapsPromoWindow("2026-12", START), false);
    assert.equal(monthOverlapsPromoWindow("2027-01", START), true);
    assert.equal(monthOverlapsPromoWindow("2027-02", START), true);
    assert.equal(monthOverlapsPromoWindow("2027-03", START), false);
  });

  test("legacy promo_first_month fallback when promo_start_date is NULL (zero retroactive change)", () => {
    const dec = trip({ startDate: "2026-12-03", endDate: "2026-12-08", incomeCents: 100000 });
    const jan = trip({ startDate: "2027-01-03", endDate: "2027-01-08", incomeCents: 100000 });
    // Nestor: legacy 2027-01, no start date -> January trips 50% off, exactly as before.
    assert.equal(fee(jan, { promoFirstMonth: "2027-01", promoStartDate: null }).feeCents, 10000);
    assert.equal(fee(dec, { promoFirstMonth: "2027-01", promoStartDate: null }).feeCents, 20000);
    // Legacy is by statement month (trip end), unchanged: starts Dec, ends Jan -> promo.
    const span = trip({ startDate: "2026-12-30", endDate: "2027-01-03", incomeCents: 100000 });
    assert.equal(fee(span, { promoFirstMonth: "2027-01" }).feeCents, 10000);
    // Neither set: standard.
    assert.equal(fee(jan, { promoFirstMonth: null, promoStartDate: null }).feeCents, 20000);
    assert.equal(fee(jan, {}).feeCents, 20000);
    // Start date set governs instead of the legacy month: 01-03..01-07 is before 01-10, so standard.
    assert.equal(fee(jan, { promoFirstMonth: "2027-01", promoStartDate: START }).feeCents, 20000);
    // ...and a December trip inside a window starting 2026-12-01 gets the promo despite legacy 2027-01.
    assert.equal(fee(dec, { promoFirstMonth: "2027-01", promoStartDate: "2026-12-01" }).feeCents, 10000);
  });

  test("buildStatements totals use the prorated fees", () => {
    const trips = [
      trip({ id: 1, startDate: "2027-01-07", endDate: "2027-01-12", incomeCents: 100000 }), // 16000
      trip({ id: 2, startDate: "2027-01-15", endDate: "2027-01-19", incomeCents: 50000 }), // 4d inside 10% = 5000
      trip({ id: 3, startDate: "2027-02-06", endDate: "2027-02-11", incomeCents: 100000 }), // 14000
    ];
    const stmts = buildStatements({ trips, expenses: [], payouts: [], lastMonth: "2027-02", currentMonth: "2027-02", ...ROLLING });
    const total = stmts.reduce((s, m) => s + m.managementFeeCents, 0);
    assert.equal(total, 16000 + 5000 + 14000);
  });
});

describe("Wheelbase multi-payment trips with the rolling window", () => {
  const paymentsFor = (id: string, rows: PaymentInput[]) => new Map<string, PaymentInput[]>([[id, rows]]);

  test("straddling trip paid in two deposits reconciles to the prorated trip fee with zero penny drift", () => {
    const wb = trip({
      id: 20,
      platform: "wheelbase",
      externalTripId: "WB-STRADDLE",
      startDate: "2027-02-06",
      endDate: "2027-02-11", // 5 days, 3 inside -> 1400 bps effective
      incomeCents: 100001,
      passThroughCents: 0,
    });
    const payments = paymentsFor("WB-STRADDLE", [
      { id: 1, depositDate: "2027-02-01", txnDate: "2027-02-01", payoutCents: 50001, tripDays: 5 },
      { id: 2, depositDate: "2027-02-10", txnDate: "2027-02-09", payoutCents: 50000, tripDays: 5 },
    ]);
    const expanded = expandPaymentTrips([wb], payments, { today: "2027-02-20", floor: "2026-11-01", ...ROLLING });
    const stmts = buildStatements({ trips: expanded, expenses: [], payouts: [], lastMonth: "2027-02", currentMonth: "2027-02", ...ROLLING });
    const total = stmts.reduce((s, m) => s + m.managementFeeCents, 0);
    const direct = feeForTrip(wb, ROLLING).feeCents;
    // floor((100001*7000 + 25000)/50000) = 14000.14 -> 14000
    assert.equal(direct, 14000);
    assert.equal(total, direct);
  });

  test("deposits in different months: total fee equals the prorated trip fee", () => {
    const wb = trip({
      id: 21,
      platform: "wheelbase",
      externalTripId: "WB-SPAN",
      startDate: "2027-01-07",
      endDate: "2027-02-02", // 26 days; inside 01-10..02-01 = 23 days
      incomeCents: 260003,
      passThroughCents: 0,
    });
    const payments = paymentsFor("WB-SPAN", [
      { id: 1, depositDate: "2027-01-07", txnDate: "2027-01-05", payoutCents: 130001, tripDays: 26 },
      { id: 2, depositDate: "2027-02-02", txnDate: "2027-02-01", payoutCents: 130002, tripDays: 26 },
    ]);
    const expanded = expandPaymentTrips([wb], payments, { today: "2027-02-20", floor: "2026-11-01", ...ROLLING });
    const stmts = buildStatements({ trips: expanded, expenses: [], payouts: [], lastMonth: "2027-02", currentMonth: "2027-02", ...ROLLING });
    const total = stmts.reduce((s, m) => s + m.managementFeeCents, 0);
    assert.equal(total, feeForTrip(wb, ROLLING).feeCents);
    // 26 days tier 10%/5%: (23*500 + 3*1000)/26 = 17307.69/26 -> 665.68 bps
    assert.equal(feeForTrip(wb, ROLLING).promoDays, 23);
  });

  test("legacy fallback on Wheelbase lines is unchanged when only promo_first_month is set", () => {
    const wb = trip({
      id: 22,
      platform: "wheelbase",
      externalTripId: "WB-LEGACY",
      startDate: "2027-01-03",
      endDate: "2027-01-08",
      incomeCents: 100000,
      passThroughCents: 0,
    });
    const payments = paymentsFor("WB-LEGACY", [
      { id: 1, depositDate: "2027-01-08", txnDate: "2027-01-07", payoutCents: 100000, tripDays: 5 },
    ]);
    const legacy = expandPaymentTrips([wb], payments, { today: "2027-01-20", floor: "2026-11-01", promoFirstMonth: "2027-01" });
    const legacyNull = expandPaymentTrips([wb], payments, {
      today: "2027-01-20",
      floor: "2026-11-01",
      promoFirstMonth: "2027-01",
      promoStartDate: null,
    });
    assert.deepEqual(legacyNull, legacy);
    const stmts = buildStatements({ trips: legacy, expenses: [], payouts: [], lastMonth: "2027-01", currentMonth: "2027-01", promoFirstMonth: "2027-01" });
    assert.equal(stmts[0].managementFeeCents, 10000);
  });
});

describe("manager accrual uses the same prorated fee", () => {
  test("manager share is computed on the prorated management fee", () => {
    const t = trip({ id: 5, startDate: "2027-02-06", endDate: "2027-02-11", incomeCents: 100000 });
    const accrual = buildManagerAccrual({
      rates: [{ share_bps: 1000, effective_from: "2026-01-01" }],
      assignments: [{ id: 1, car_id: 1, start_date: "2026-01-01", end_date: null }],
      tripsByCar: new Map([[1, [t]]]),
      promoFirstMonthByCar: new Map([[1, { promoFirstMonth: null, promoStartDate: START }]]),
    });
    const total = accrual.months.reduce((s, m) => s + m.shareCents, 0);
    assert.equal(total, 1400); // 10% of the 14000 prorated fee
  });
});

async function insertTrip(
  db: ReturnType<typeof requireDb>,
  carId: number,
  platform: string,
  extId: string,
  start: string,
  end: string,
  payoutCents: number
) {
  await db
    .prepare(
      `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents, tax_cents, delivery_cents, has_pending)
       VALUES (?, ?, ?, ?, ?, 'Completed', 1, ?, 0, 0, 0)`
    )
    .bind(carId, platform, extId, start, end, payoutCents)
    .run();
}

async function createOwner(env: ReturnType<typeof devEnv>, name: string, email: string, extra: Record<string, unknown> = {}) {
  const res = await call(env, "POST", "/api/portal/admin/owners", { name, email, ...extra });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return (res.data as { owner: { id: number; promoFirstMonth: string | null; promoStartDate: string | null } }).owner;
}

let vinSeq = 0;
async function createCar(env: ReturnType<typeof devEnv>, ownerId: number, plate: string) {
  vinSeq += 1;
  const res = await call(env, "POST", "/api/portal/admin/cars", {
    ownerId,
    year: 2020,
    make: "Toyota",
    model: "Corolla",
    color: "Blue",
    licensePlate: plate,
    vin: `JTDBR32E72000${String(vinSeq).padStart(4, "0")}`,
  });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return (res.data as { car: { id: number } }).car.id;
}

describe("Admin and team owner create/edit: promoStartDate", () => {
  test("admin POST: omitted promoStartDate defaults to null; valid date stored; invalid 400", async () => {
    const env = devEnv(PANAMERICA);
    const omitted = await createOwner(env, "Blank Start", "blank.start@example.com", { promoFirstMonth: null });
    assert.equal(omitted.promoStartDate, null);
    const set = await createOwner(env, "Set Start", "set.start@example.com", { promoStartDate: "2027-01-10" });
    assert.equal(set.promoStartDate, "2027-01-10");
    assert.equal(set.promoFirstMonth, null);
    const blank = await createOwner(env, "Blank String", "blank.string@example.com", { promoStartDate: "" });
    assert.equal(blank.promoStartDate, null);
    for (const bad of ["2027-02-30", "2027-1-05", "2027-01", "01/10/2027", 20270110, "2027-13-01"]) {
      const res = await call(env, "POST", "/api/portal/admin/owners", {
        name: "Bad",
        email: "bad.start@example.com",
        promoStartDate: bad,
      });
      assert.equal(res.status, 400, `create with ${String(bad)} should 400`);
      assert.ok((res.data as { fields?: Record<string, string> })?.fields?.promoStartDate);
    }
    // PATCH sets, keeps when omitted, clears with null, rejects invalid
    const patched = await call(env, "PATCH", `/api/portal/admin/owners/${omitted.id}`, { promoStartDate: "2027-03-01" });
    assert.equal(patched.status, 200);
    assert.equal((patched.data as { owner: { promoStartDate: string | null } }).owner.promoStartDate, "2027-03-01");
    const renamed = await call(env, "PATCH", `/api/portal/admin/owners/${omitted.id}`, { name: "Blank Start 2" });
    assert.equal((renamed.data as { owner: { promoStartDate: string | null } }).owner.promoStartDate, "2027-03-01");
    const cleared = await call(env, "PATCH", `/api/portal/admin/owners/${omitted.id}`, { promoStartDate: null });
    assert.equal((cleared.data as { owner: { promoStartDate: string | null } }).owner.promoStartDate, null);
    const badPatch = await call(env, "PATCH", `/api/portal/admin/owners/${omitted.id}`, { promoStartDate: "2027-02-29" });
    assert.equal(badPatch.status, 400);
  });

  test("admin owner list shows promoStartDate", async () => {
    const env = devEnv(PANAMERICA);
    await createOwner(env, "List Start", "list.start@example.com", { promoStartDate: "2027-04-02" });
    const list = await call(env, "GET", "/api/portal/admin/owners");
    const owners = (list.data as { owners: { email: string; promoStartDate: string | null }[] }).owners;
    assert.equal(owners.find((o) => o.email === "list.start@example.com")?.promoStartDate, "2027-04-02");
  });
});

describe("End-to-end: multi-car owner, statements, fleet, financials, analytics, legacy, locks", () => {
  test("multi-car owner: every car uses the owner's 30-day window; views reconcile to the penny", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    const owner = await createOwner(env, "Rolling Owner", "rolling.owner@example.com", {
      promoFirstMonth: null,
      promoStartDate: START,
    });
    assert.equal(owner.promoStartDate, START);
    const car1 = await createCar(env, owner.id, "ROLL1");
    const car2 = await createCar(env, owner.id, "ROLL2");

    // Car 1: straddle start (16000) + inside 4d (5000 on $500)
    await insertTrip(db, car1, "turo", "R1-STRADDLE-START", "2027-01-07", "2027-01-12", 100000);
    await insertTrip(db, car1, "turo", "R1-INSIDE", "2027-01-15", "2027-01-19", 50000);
    // Car 1: Wheelbase straddling cutoff, two deposits in different months
    await insertTrip(db, car1, "wheelbase", "R1-WB", "2027-02-06", "2027-02-11", 100001);
    await db
      .prepare(
        `INSERT INTO wheelbase_payments (booking_id, fingerprint, type_raw, deposit_date, txn_date, payout_cents, trip_days)
         VALUES ('R1-WB', 'fp-r1-wb-1', 'Rental Charge', '2027-02-01', '2027-02-01', 50001, 5),
                ('R1-WB', 'fp-r1-wb-2', 'Remainder Charge', '2027-02-10', '2027-02-09', 50000, 5)`
      )
      .run();
    // Car 2 (second car of same owner): inside 10d 7.5% = 7500; after window 10d 15% = 15000
    await insertTrip(db, car2, "turo", "R2-INSIDE", "2027-01-20", "2027-01-30", 100000);
    await insertTrip(db, car2, "turo", "R2-AFTER", "2027-02-10", "2027-02-20", 100000);

    const c1 = (await getCarById(db, car1))!;
    const c2 = (await getCarById(db, car2))!;
    const s1Jan = await carStatement(db, c1, "2027-01", "2027-02");
    const s1Feb = await carStatement(db, c1, "2027-02", "2027-02");
    const s2Jan = await carStatement(db, c2, "2027-01", "2027-02");
    const s2Feb = await carStatement(db, c2, "2027-02", "2027-02");
    assert.equal(s1Jan.statement.managementFeeCents, 16000 + 5000);
    assert.equal(s1Feb.statement.managementFeeCents, 14000);
    assert.equal(s2Jan.statement.managementFeeCents, 7500);
    assert.equal(s2Feb.statement.managementFeeCents, 15000);

    // Callout fields: window shown on January and February statements, not March.
    assert.equal(s1Jan.promoApplied, true);
    assert.deepEqual(s1Jan.promoWindow, { startDate: "2027-01-10", lastDate: "2027-02-08" });
    assert.equal(s1Feb.promoApplied, true);
    const s2Mar = await carStatement(db, c2, "2027-03", "2027-03");
    assert.equal(s2Mar.promoApplied, false);
    // Per-trip markers for the Rate column
    const straddle = s1Jan.statement.trips.find((t) => t.externalTripId === "R1-STRADDLE-START")!;
    assert.equal(straddle.promoDays, 2);
    assert.equal(straddle.promoTripDays, 5);
    assert.equal(straddle.feeRateBps, 1600);

    const fleetJan = await fleetStatement(db, [c1, c2], "2027-01", "2027-02", owner.id);
    assert.equal(fleetJan.promoApplied, true);
    assert.deepEqual(fleetJan.promoWindow, { startDate: "2027-01-10", lastDate: "2027-02-08" });
    assert.equal(fleetJan.totals.panamericaShareCents, 21000 + 7500);
    const fleetFeb = await fleetStatement(db, [c1, c2], "2027-02", "2027-02", owner.id);
    assert.equal(fleetFeb.totals.panamericaShareCents, 14000 + 15000);

    const byMonth = await fleetManagementFeesByMonth(db, "2027-02");
    assert.deepEqual(byMonth, [
      { month: "2027-01", feeCents: 28500 },
      { month: "2027-02", feeCents: 29000 },
    ]);

    const ownerEnv = devEnv("rolling.owner@example.com", { DB: db });
    const ownerStmt = await call(ownerEnv, "GET", `/api/portal/cars/${car1}/statement?month=2027-01`);
    assert.equal(ownerStmt.status, 200);
    assert.deepEqual((ownerStmt.data as { promoWindow: unknown }).promoWindow, {
      startDate: "2027-01-10",
      lastDate: "2027-02-08",
    });
    const ownerFleet = await call(ownerEnv, "GET", "/api/portal/fleet/statement?month=2027-02");
    if (ownerFleet.status === 200) {
      assert.equal((ownerFleet.data as { promoApplied: boolean }).promoApplied, true);
    }
    const overviewJan = await call(ownerEnv, "GET", "/api/portal/fleet/overview?month=2027-01");
    assert.equal(overviewJan.status, 200);
    assert.equal((overviewJan.data as { kpis: { feeCents: number } }).kpis.feeCents, 28500);
    const overviewFeb = await call(ownerEnv, "GET", "/api/portal/fleet/overview?month=2027-02");
    assert.equal((overviewFeb.data as { kpis: { feeCents: number } }).kpis.feeCents, 29000);
  });

  test("legacy owner with only promo_first_month = 2027-01 (Nestor) keeps calendar-month behavior", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    const owner = await createOwner(env, "Legacy Nestor", "legacy.nestor@example.com", { promoFirstMonth: "2027-01" });
    assert.equal(owner.promoStartDate, null);
    const car = await createCar(env, owner.id, "LEG1");
    await insertTrip(db, car, "turo", "L-DEC", "2026-12-03", "2026-12-08", 100000); // 20% = 20000
    await insertTrip(db, car, "turo", "L-JAN", "2027-01-03", "2027-01-08", 100000); // promo 10% = 10000
    await insertTrip(db, car, "turo", "L-SPAN", "2027-01-28", "2027-02-03", 100000); // ends Feb: 15%? 6 days -> 20% = 20000
    const row = (await getCarById(db, car))!;
    const dec = await carStatement(db, row, "2026-12", "2027-02");
    const jan = await carStatement(db, row, "2027-01", "2027-02");
    const feb = await carStatement(db, row, "2027-02", "2027-02");
    assert.equal(dec.statement.managementFeeCents, 20000);
    assert.equal(dec.promoApplied, false);
    assert.equal(jan.statement.managementFeeCents, 10000);
    assert.equal(jan.promoApplied, true);
    assert.equal(jan.promoWindow, null);
    assert.equal(jan.promoFirstMonth, "2027-01");
    assert.equal(feb.statement.managementFeeCents, 20000);
    assert.equal(feb.promoApplied, false);
  });

  test("locked historical month is held at the paid amount if promoStartDate is later set over it", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    const owner = await createOwner(env, "Locked Owner", "locked.rolling@example.com", { promoFirstMonth: null });
    const car = await createCar(env, owner.id, "LOCKR1");
    await insertTrip(db, car, "turo", "LR-NOV", "2026-11-05", "2026-11-10", 100000); // 20% -> net 80000
    await db
      .prepare(
        `INSERT INTO statement_month_locks (subject_kind, subject_id, month, locked_cents, created_by)
         VALUES ('car', ?, '2026-11', 80000, 1)`
      )
      .bind(car)
      .run();
    const patch = await call(env, "PATCH", `/api/portal/admin/owners/${owner.id}`, { promoStartDate: "2026-11-01" });
    assert.equal(patch.status, 200);
    const row = (await getCarById(db, car))!;
    const nov = await carStatement(db, row, "2026-11", "2026-12");
    const dec = await carStatement(db, row, "2026-12", "2026-12");
    assert.equal(nov.statement.closingBalanceCents, 80000);
    assert.equal(nov.statement.adjustments?.[0]?.kind, "held_at_paid");
    assert.equal(dec.statement.adjustments?.[0]?.kind, "adjustment_for");
    assert.equal(dec.statement.adjustments?.[0]?.cents, 10000);
  });

  test("before migration 0046 (column absent) reads and writes still work, promo start reads null", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    await db.prepare("ALTER TABLE owners DROP COLUMN promo_start_date").run();
    const owner = await createOwner(env, "Pre 46", "pre46@example.com", { promoFirstMonth: "2027-01", promoStartDate: "2027-01-10" });
    assert.equal(owner.promoStartDate, null);
    assert.equal(owner.promoFirstMonth, "2027-01");
    const list = await call(env, "GET", "/api/portal/admin/owners");
    assert.equal(list.status, 200);
    const car = await createCar(env, owner.id, "PRE46");
    await insertTrip(db, car, "turo", "P46-JAN", "2027-01-03", "2027-01-08", 100000);
    const row = (await getCarById(db, car))!;
    const jan = await carStatement(db, row, "2027-01", "2027-01");
    assert.equal(jan.statement.managementFeeCents, 10000);
  });
});

describe("Team API: POST /api/portal/team/owners promoStartDate", () => {
  const FULL = "f".repeat(24) + "-full-team-token-0123456789";
  async function post(env: PortalEnv, body: unknown) {
    const response = await handlePortal(
      new Request("http://127.0.0.1/api/portal/team/owners", {
        method: "POST",
        headers: { authorization: `Bearer ${FULL}`, "x-agent-name": "Forge test", "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      env
    );
    return { status: response.status, data: (await response.json()) as { owner: { promoStartDate: string | null; promoFirstMonth: string | null } } };
  }

  test("omitted defaults to null; valid stored; invalid 400; promoFirstMonth still accepted", async () => {
    const env = devEnv(PANAMERICA, { PORTAL_TEAM_TOKEN: FULL } as Partial<PortalEnv>);
    const omitted = await post(env, { name: "Team Blank", email: "team.blank@example.com" });
    assert.equal(omitted.status, 201, JSON.stringify(omitted.data));
    assert.equal(omitted.data.owner.promoStartDate, null);
    assert.equal(omitted.data.owner.promoFirstMonth, null);
    const set = await post(env, { name: "Team Set", email: "team.set@example.com", promoStartDate: "2027-01-15" });
    assert.equal(set.status, 201, JSON.stringify(set.data));
    assert.equal(set.data.owner.promoStartDate, "2027-01-15");
    const legacy = await post(env, { name: "Team Legacy", email: "team.legacy@example.com", promoFirstMonth: "2027-01" });
    assert.equal(legacy.data.owner.promoFirstMonth, "2027-01");
    assert.equal(legacy.data.owner.promoStartDate, null);
    for (const bad of ["2027-02-30", "2027-01", "15/01/2027", 5]) {
      const res = await post(env, { name: "Team Bad", email: "team.bad@example.com", promoStartDate: bad });
      assert.equal(res.status, 400, `team create with ${String(bad)} should 400`);
    }
  });
});
