import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { currentMonthEastern } from "../../lib/portal/ledger";
import { expandPaymentTrips, type PaymentInput } from "../../lib/portal/payout-statements";
import {
  buildStatements,
  feeForTrip,
  feeRateBps,
  isPromoMonth,
  managementFeeCents,
  type StatementTripInput,
} from "../../lib/portal/statement";
import {
  carStatement,
  fleetManagementFeesByMonth,
  fleetStatement,
} from "../../lib/portal/statement-store";
import { getCarById } from "../../lib/portal/db";
import { call, devEnv, PANAMERICA, requireDb } from "./support";

const MIGRATION = "0045_owner_promo_first_month.sql";
const MIGRATION_SHA256 = "4773dd2bc4af01752de2e73dcc1f10fe48b8587505506b0d5f2d24bec595c35f";

function migrationsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "../../migrations");
}

function trip(overrides: Partial<StatementTripInput> = {}): StatementTripInput {
  return {
    id: 1,
    platform: "turo",
    externalTripId: "T-1",
    startDate: "2026-12-01",
    endDate: "2026-12-05",
    status: "Completed",
    countsAsIncome: true,
    incomeCents: 100000,
    hasPending: false,
    pendingPayoutCents: null,
    ...overrides,
  };
}

describe("0045_owner_promo_first_month migration safety", () => {
  test("migration is strictly additive, has zero data rewrites, and matches pinned sha256", () => {
    const raw = readFileSync(join(migrationsDir(), MIGRATION));
    const sql = raw.toString("utf8");
    const hash = createHash("sha256").update(raw).digest("hex");
    assert.equal(hash, MIGRATION_SHA256);
    const statements = sql
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith("--") && line.trim().length > 0)
      .join("\n");
    assert.equal(statements.trim(), "ALTER TABLE owners ADD COLUMN promo_first_month TEXT;");
    assert.doesNotMatch(statements, /DROP|DELETE|UPDATE|INSERT/i);
  });

  test("existing seeded owners have promo_first_month = NULL", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    const row = await db
      .prepare("SELECT promo_first_month FROM owners WHERE id = 1")
      .first<{ promo_first_month: string | null }>();
    assert.equal(row?.promo_first_month ?? null, null);
  });
});

describe("first-month 50% promo pure math (statement.ts)", () => {
  test("feeRateBps halves all three tiers when promo is active", () => {
    assert.equal(feeRateBps(1, false), 2000);
    assert.equal(feeRateBps(6, false), 2000);
    assert.equal(feeRateBps(7, false), 1500);
    assert.equal(feeRateBps(21, false), 1500);
    assert.equal(feeRateBps(22, false), 1000);

    assert.equal(feeRateBps(1, true), 1000);
    assert.equal(feeRateBps(6, true), 1000);
    assert.equal(feeRateBps(7, true), 750);
    assert.equal(feeRateBps(21, true), 750);
    assert.equal(feeRateBps(22, true), 500);
  });

  test("integer-cent rounding with 750 bps (7.5%) rounds half-up identically", () => {
    assert.equal(managementFeeCents(10000, 750), 750);
    assert.equal(managementFeeCents(12345, 750), 926); // 925.875 -> 926
    assert.equal(managementFeeCents(100, 750), 8); // 7.5 -> 8
    assert.equal(managementFeeCents(10000, 1000), 1000);
    assert.equal(managementFeeCents(10000, 500), 500);
  });

  test("isPromoMonth validates YYYY-MM and exact calendar month match", () => {
    assert.equal(isPromoMonth("2026-12", "2026-12"), true);
    assert.equal(isPromoMonth("2027-01", "2026-12"), false);
    assert.equal(isPromoMonth("2026-12", null), false);
    assert.equal(isPromoMonth("2026-12", undefined), false);
    assert.equal(isPromoMonth("2026-12", "invalid"), false);
  });

  test("buildStatements applies 50% promo to all 3 tiers in promo month and standard rates in later months", () => {
    const trips: StatementTripInput[] = [
      // Promo month 2026-12: 4d (10%), 10d (7.5%), 25d (5%)
      trip({ id: 1, startDate: "2026-12-01", endDate: "2026-12-05", incomeCents: 50000 }),
      trip({ id: 2, startDate: "2026-12-06", endDate: "2026-12-16", incomeCents: 12345 }),
      trip({ id: 3, startDate: "2026-11-25", endDate: "2026-12-20", incomeCents: 200000 }),
      // Next month 2027-01: 4d (20%), 10d (15%), 25d (10%)
      trip({ id: 4, startDate: "2027-01-01", endDate: "2027-01-05", incomeCents: 50000 }),
      trip({ id: 5, startDate: "2027-01-06", endDate: "2027-01-16", incomeCents: 12345 }),
      trip({ id: 6, startDate: "2026-12-28", endDate: "2027-01-22", incomeCents: 200000 }),
    ];

    const stmts = buildStatements({
      trips,
      expenses: [],
      payouts: [],
      lastMonth: "2027-01",
      currentMonth: "2027-01",
      promoFirstMonth: "2026-12",
    });

    const dec = stmts.find((s) => s.month === "2026-12")!;
    assert.deepEqual(
      dec.trips.map((t) => [t.id, t.feeRateBps, t.feeCents]),
      [
        [1, 1000, 5000], // 10% of $500.00
        [2, 750, 926], // 7.5% of $123.45
        [3, 500, 10000], // 5% of $2,000.00
      ]
    );
    assert.equal(dec.managementFeeCents, 5000 + 926 + 10000);

    const jan = stmts.find((s) => s.month === "2027-01")!;
    assert.deepEqual(
      jan.trips.map((t) => [t.id, t.feeRateBps, t.feeCents]),
      [
        [4, 2000, 10000], // 20% of $500.00
        [5, 1500, 1852], // 15% of $123.45
        [6, 1000, 20000], // 10% of $2,000.00
      ]
    );
    assert.equal(jan.managementFeeCents, 10000 + 1852 + 20000);

    // Existing owner with promoFirstMonth = null gets standard rates in 2026-12 too
    const standard = buildStatements({
      trips,
      expenses: [],
      payouts: [],
      lastMonth: "2027-01",
      currentMonth: "2027-01",
      promoFirstMonth: null,
    });
    const decStd = standard.find((s) => s.month === "2026-12")!;
    assert.equal(decStd.managementFeeCents, 10000 + 1852 + 20000);
  });

  test("composes cleanly with 2027-01-01 extra-mileage carve-out", () => {
    const t = trip({
      id: 10,
      startDate: "2027-01-02",
      endDate: "2027-01-12", // 10 days -> 750 bps in promo month
      incomeCents: 115000, // $1,000 rental + $150 extra mileage
      extraMileageCents: 15000,
    });
    const fee = feeForTrip(t, { promoFirstMonth: "2027-01" });
    assert.equal(fee.feeRateBps, 750);
    // Fee base = $1,150 - $150 = $1,000 -> 7.5% = $75.00
    assert.equal(fee.feeCents, 7500);
  });
});

describe("Wheelbase payment lines & fee true-ups with promo (payout-statements.ts)", () => {
  test("promo-month Wheelbase trip extended across tiers trues up at promo rate", () => {
    const wb = trip({
      id: 20,
      platform: "wheelbase",
      externalTripId: "WB-PROMO-EXT",
      startDate: "2026-12-01",
      endDate: "2026-12-11", // Extended to 10 days -> final promo tier 750 bps (7.5%)
      incomeCents: 100000,
      passThroughCents: 0,
    });
    const payments = new Map<string, PaymentInput[]>([
      [
        "WB-PROMO-EXT",
        [
          // Deposit 1 imported when trip was 5 days -> charged at 1000 bps (10%) = $60.00
          { id: 1, depositDate: "2026-12-02", txnDate: "2026-12-01", payoutCents: 60000, tripDays: 5 },
          // Deposit 2 imported after extension to 10 days -> charged at 750 bps (7.5%) = $30.00
          { id: 2, depositDate: "2026-12-10", txnDate: "2026-12-09", payoutCents: 40000, tripDays: 10 },
        ],
      ],
    ]);
    const expanded = expandPaymentTrips([wb], payments, {
      today: "2026-12-20",
      floor: "2026-11-01",
      promoFirstMonth: "2026-12",
    });
    const stmts = buildStatements({
      trips: expanded,
      expenses: [],
      payouts: [],
      lastMonth: "2026-12",
      currentMonth: "2026-12",
      promoFirstMonth: "2026-12",
    });
    const dec = stmts.find((s) => s.month === "2026-12")!;
    // Total deposited = $1,000.00 at final promo rate 7.5% = $75.00 (charged $60 + $30 = $90, true-up = -$15.00)
    assert.equal(dec.managementFeeCents, 7500);
    assert.equal(dec.trips[0].feeRateBps, 750);
    assert.equal(dec.trips[0].payment?.feeTrueUpCents, -1500);
    assert.deepEqual(dec.trips[0].payment?.previousRateBps, [1000]);
  });

  test("Wheelbase trip spanning promo month and next month applies promo only to promo-month deposits", () => {
    const wb = trip({
      id: 21,
      platform: "wheelbase",
      externalTripId: "WB-SPAN",
      startDate: "2026-12-26",
      endDate: "2027-01-05", // 10 days -> 750 bps in 2026-12, 1500 bps in 2027-01
      incomeCents: 100000,
      passThroughCents: 0,
    });
    const payments = new Map<string, PaymentInput[]>([
      [
        "WB-SPAN",
        [
          { id: 1, depositDate: "2026-12-27", txnDate: "2026-12-26", payoutCents: 50000, tripDays: 10 },
          { id: 2, depositDate: "2027-01-06", txnDate: "2027-01-05", payoutCents: 50000, tripDays: 10 },
        ],
      ],
    ]);
    const expanded = expandPaymentTrips([wb], payments, {
      today: "2027-01-15",
      floor: "2026-11-01",
      promoFirstMonth: "2026-12",
    });
    const stmts = buildStatements({
      trips: expanded,
      expenses: [],
      payouts: [],
      lastMonth: "2027-01",
      currentMonth: "2027-01",
      promoFirstMonth: "2026-12",
    });
    const dec = stmts.find((s) => s.month === "2026-12")!;
    const jan = stmts.find((s) => s.month === "2027-01")!;
    assert.equal(dec.managementFeeCents, 3750); // 7.5% of $500
    assert.equal(dec.trips[0].feeRateBps, 750);
    assert.equal(jan.managementFeeCents, 7500); // 15% of $500
    assert.equal(jan.trips[0].feeRateBps, 1500);
    assert.equal(jan.trips[0].payment?.feeTrueUpCents, 0);
  });

  test("Wheelbase payment lines in 2027-01 compose promo rate with extra-mileage carve-out", () => {
    const wb = trip({
      id: 22,
      platform: "wheelbase",
      externalTripId: "WB-JAN-MILE",
      startDate: "2027-01-05",
      endDate: "2027-01-10", // 5 days -> 1000 bps (10%) in promo month
      incomeCents: 120000, // $1,000 rental + $200 extra mileage
      extraMileageCents: 20000,
      passThroughCents: 0,
    });
    const payments = new Map<string, PaymentInput[]>([
      [
        "WB-JAN-MILE",
        [
          { id: 1, depositDate: "2027-01-06", txnDate: "2027-01-05", payoutCents: 60000, tripDays: 5 },
          { id: 2, depositDate: "2027-01-11", txnDate: "2027-01-10", payoutCents: 60000, tripDays: 5 },
        ],
      ],
    ]);
    const expanded = expandPaymentTrips([wb], payments, {
      today: "2027-01-20",
      floor: "2026-11-01",
      promoFirstMonth: "2027-01",
    });
    const stmts = buildStatements({
      trips: expanded,
      expenses: [],
      payouts: [],
      lastMonth: "2027-01",
      currentMonth: "2027-01",
      promoFirstMonth: "2027-01",
    });
    const jan = stmts.find((s) => s.month === "2027-01")!;
    // Fee base = $1,200 - $200 = $1,000 -> 10% = $100.00
    assert.equal(jan.managementFeeCents, 10000);
    assert.equal(jan.extraMileageCents, 20000);
  });
});

describe("Admin Owner API validation & defaults", () => {
  test("POST defaults to current calendar month, accepts explicit YYYY-MM or null/blank, rejects invalid", async () => {
    const env = devEnv(PANAMERICA);
    const current = currentMonthEastern();

    // Default when omitted -> current calendar month
    const defRes = await call(env, "POST", "/api/portal/admin/owners", {
      name: "Default Promo Owner",
      email: "default.promo@example.com",
    });
    assert.equal(defRes.status, 201);
    assert.equal((defRes.data as { owner: { promoFirstMonth: string | null } }).owner.promoFirstMonth, current);

    // Explicit null -> null
    const nullRes = await call(env, "POST", "/api/portal/admin/owners", {
      name: "No Promo Owner",
      email: "no.promo@example.com",
      promoFirstMonth: null,
    });
    assert.equal(nullRes.status, 201);
    assert.equal((nullRes.data as { owner: { promoFirstMonth: string | null } }).owner.promoFirstMonth, null);

    // Explicit blank string -> null
    const blankRes = await call(env, "POST", "/api/portal/admin/owners", {
      name: "Blank Promo Owner",
      email: "blank.promo@example.com",
      promoFirstMonth: "   ",
    });
    assert.equal(blankRes.status, 201);
    assert.equal((blankRes.data as { owner: { promoFirstMonth: string | null } }).owner.promoFirstMonth, null);

    // Explicit YYYY-MM -> stored
    const explicitRes = await call(env, "POST", "/api/portal/admin/owners", {
      name: "January Promo Owner",
      email: "jan.promo@example.com",
      promoFirstMonth: "2027-01",
    });
    assert.equal(explicitRes.status, 201);
    const explicitOwner = (explicitRes.data as { owner: { id: number; promoFirstMonth: string | null } }).owner;
    assert.equal(explicitOwner.promoFirstMonth, "2027-01");

    // PATCH updates and clears promoFirstMonth
    const patchSet = await call(env, "PATCH", `/api/portal/admin/owners/${explicitOwner.id}`, {
      promoFirstMonth: "2026-12",
    });
    assert.equal(patchSet.status, 200);
    assert.equal((patchSet.data as { owner: { promoFirstMonth: string | null } }).owner.promoFirstMonth, "2026-12");

    const patchClear = await call(env, "PATCH", `/api/portal/admin/owners/${explicitOwner.id}`, {
      promoFirstMonth: null,
    });
    assert.equal(patchClear.status, 200);
    assert.equal((patchClear.data as { owner: { promoFirstMonth: string | null } }).owner.promoFirstMonth, null);

    // Invalid formats return 400
    for (const bad of ["2026-13", "2026-00", "2026-1", "Dec 2026", 202612]) {
      const badCreate = await call(env, "POST", "/api/portal/admin/owners", {
        name: "Bad",
        email: "bad@example.com",
        promoFirstMonth: bad,
      });
      assert.equal(badCreate.status, 400, `create with ${String(bad)} should 400`);
      assert.ok((badCreate.data as { fields?: Record<string, string> })?.fields?.promoFirstMonth);

      const badPatch = await call(env, "PATCH", `/api/portal/admin/owners/${explicitOwner.id}`, {
        promoFirstMonth: bad,
      });
      assert.equal(badPatch.status, 400, `patch with ${String(bad)} should 400`);
      assert.ok((badPatch.data as { fields?: Record<string, string> })?.fields?.promoFirstMonth);
    }
  });
});

describe("End-to-end reconciliation across statements, fleet summary, business financials, analytics & locks", () => {
  test("multi-car owner promo reconciles to the exact penny across all views; later-month cars get standard rates", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);

    // Create owner with promoFirstMonth = 2026-12
    const created = await call(env, "POST", "/api/portal/admin/owners", {
      name: "Nestor Soto-Gonzalez",
      email: "nestor.test@example.com",
      promoFirstMonth: "2026-12",
    });
    assert.equal(created.status, 201);
    const ownerId = (created.data as { owner: { id: number } }).owner.id;

    // Create 2 cars in promo month 2026-12, plus a 3rd car added in 2027-01
    const c1 = await call(env, "POST", "/api/portal/admin/cars", {
      ownerId,
      year: 2019,
      make: "BMW",
      model: "330i xDrive",
      color: "White",
      licensePlate: "2KN944",
      vin: "3MW5R7J52K8B00248",
    });
    const c2 = await call(env, "POST", "/api/portal/admin/cars", {
      ownerId,
      year: 2022,
      make: "Toyota",
      model: "Camry",
      color: "Silver",
      licensePlate: "PROMO2",
      vin: "4T1G11AK5NU000002",
    });
    const c3 = await call(env, "POST", "/api/portal/admin/cars", {
      ownerId,
      year: 2023,
      make: "Honda",
      model: "Civic",
      color: "Blue",
      licensePlate: "PROMO3",
      vin: "2HGFE2F59PH000003",
    });
    assert.equal(c1.status, 201);
    assert.equal(c2.status, 201);
    assert.equal(c3.status, 201);
    const car1Id = (c1.data as { car: { id: number } }).car.id;
    const car2Id = (c2.data as { car: { id: number } }).car.id;
    const car3Id = (c3.data as { car: { id: number } }).car.id;

    // Seed trips in 2026-12 (promo month) across car1 and car2, plus a Wheelbase trip with payments
    const insertTrip = async (
      carId: number,
      platform: string,
      extId: string,
      start: string,
      end: string,
      payoutCents: number
    ) => {
      await db
        .prepare(
          `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents, tax_cents, delivery_cents, has_pending)
           VALUES (?, ?, ?, ?, ?, 'Completed', 1, ?, 0, 0, 0)`
        )
        .bind(carId, platform, extId, start, end, payoutCents)
        .run();
    };

    // Car 1 in 2026-12: 5-day Turo ($500 -> 10% = $50.00) + 10-day Wheelbase ($1,000 -> 7.5% = $75.00)
    await insertTrip(car1Id, "turo", "T-C1-DEC", "2026-12-01", "2026-12-06", 50000);
    await insertTrip(car1Id, "wheelbase", "WB-C1-DEC", "2026-12-07", "2026-12-17", 100000);
    await db
      .prepare(
        `INSERT INTO wheelbase_payments (booking_id, fingerprint, type_raw, deposit_date, txn_date, payout_cents, trip_days)
         VALUES ('WB-C1-DEC', 'fp-wb-c1-dec-1', 'Rental Charge', '2026-12-10', '2026-12-08', 60000, 5),
                ('WB-C1-DEC', 'fp-wb-c1-dec-2', 'Remainder Charge', '2026-12-17', '2026-12-16', 40000, 10)`
      )
      .run();

    // Car 2 in 2026-12: 25-day Turo ($2,000 -> 5% = $100.00)
    await insertTrip(car2Id, "turo", "T-C2-DEC", "2026-11-25", "2026-12-20", 200000);

    // Car 1 & newly added Car 3 in 2027-01 (non-promo month -> standard rates!)
    await insertTrip(car1Id, "turo", "T-C1-JAN", "2027-01-02", "2027-01-06", 50000); // 4d -> 20% = $100.00
    await insertTrip(car3Id, "turo", "T-C3-JAN", "2027-01-05", "2027-01-15", 100000); // 10d -> 15% = $150.00

    const car1Row = (await getCarById(db, car1Id))!;
    const car2Row = (await getCarById(db, car2Id))!;
    const car3Row = (await getCarById(db, car3Id))!;

    // 1. Per-car statements in 2026-12
    const s1Dec = await carStatement(db, car1Row, "2026-12", "2027-01");
    const s2Dec = await carStatement(db, car2Row, "2026-12", "2027-01");
    assert.equal(s1Dec.promoApplied, true);
    assert.equal(s1Dec.promoFirstMonth, "2026-12");
    assert.equal(s1Dec.statement.managementFeeCents, 5000 + 7500); // $125.00
    assert.equal(s2Dec.promoApplied, true);
    assert.equal(s2Dec.statement.managementFeeCents, 10000); // $100.00

    // 2. Per-car statements in 2027-01 (no promo, including newly added Car 3)
    const s1Jan = await carStatement(db, car1Row, "2027-01", "2027-01");
    const s3Jan = await carStatement(db, car3Row, "2027-01", "2027-01");
    assert.equal(s1Jan.promoApplied, false);
    assert.equal(s1Jan.statement.managementFeeCents, 10000); // 20% of $500
    assert.equal(s3Jan.promoApplied, false);
    assert.equal(s3Jan.statement.managementFeeCents, 15000); // 15% of $1,000

    // 3. Fleet summary reconciles to exact penny
    const fleetDec = await fleetStatement(db, [car1Row, car2Row, car3Row], "2026-12", "2027-01", ownerId);
    assert.equal(fleetDec.promoApplied, true);
    assert.equal(fleetDec.totals.panamericaShareCents, 12500 + 10000);
    assert.equal(fleetDec.totals.ownerNetCents, 350000 - 22500);

    const fleetJan = await fleetStatement(db, [car1Row, car2Row, car3Row], "2027-01", "2027-01", ownerId);
    assert.equal(fleetJan.promoApplied, false);
    assert.equal(fleetJan.totals.panamericaShareCents, 10000 + 15000);

    // 4. fleetManagementFeesByMonth reconciles to exact penny
    const byMonth = await fleetManagementFeesByMonth(db, "2027-01");
    assert.deepEqual(byMonth, [
      { month: "2026-12", feeCents: 22500 },
      { month: "2027-01", feeCents: 25000 },
    ]);

    // 5. Owner API statement view exposes promoApplied + promoFirstMonth without leaking feeTiers
    const ownerEnv = devEnv("nestor.test@example.com", { DB: db });
    const ownerStmtRes = await call(ownerEnv, "GET", `/api/portal/cars/${car1Id}/statement?month=2026-12`);
    assert.equal(ownerStmtRes.status, 200);
    assert.equal((ownerStmtRes.data as { promoApplied: boolean }).promoApplied, true);
    assert.equal((ownerStmtRes.data as { promoFirstMonth: string }).promoFirstMonth, "2026-12");
    assert.equal("feeTiers" in (ownerStmtRes.data ?? {}), false);
    assert.equal(
      (ownerStmtRes.data as { statement: { managementFeeCents: number } }).statement.managementFeeCents,
      12500
    );

    // 6. Owner analytics overview reconciles to exact penny
    const overviewRes = await call(ownerEnv, "GET", "/api/portal/fleet/overview?month=2026-12");
    assert.equal(overviewRes.status, 200);
    const kpis = (overviewRes.data as { kpis: { ownerNetCents: number; feeCents: number } }).kpis;
    assert.equal(kpis.feeCents, 22500);
    assert.equal(kpis.ownerNetCents, 350000 - 22500);
  });

  test("locked historical month is never retroactively rewritten if promoFirstMonth is later set to it", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);

    // Existing owner with NULL promoFirstMonth
    const created = await call(env, "POST", "/api/portal/admin/owners", {
      name: "Historical Owner",
      email: "historical@example.com",
      promoFirstMonth: null,
    });
    const ownerId = (created.data as { owner: { id: number } }).owner.id;
    const carRes = await call(env, "POST", "/api/portal/admin/cars", {
      ownerId,
      year: 2021,
      make: "Mazda",
      model: "CX-5",
      color: "Gray",
      licensePlate: "HIST1",
      vin: "JM3KFBCM0M0000001",
    });
    const carId = (carRes.data as { car: { id: number } }).car.id;

    // Trip in 2026-11: 5 days, $1,000 income -> standard 20% fee ($200) -> net $800
    await db
      .prepare(
        `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents, tax_cents, delivery_cents, has_pending)
         VALUES (?, 'turo', 'T-HIST-NOV', '2026-11-05', '2026-11-10', 'Completed', 1, 100000, 0, 0, 0)`
      )
      .bind(carId)
      .run();

    // Lock 2026-11 at the paid amount ($800.00 = 80000 cents)
    await db
      .prepare(
        `INSERT INTO statement_month_locks (subject_kind, subject_id, month, locked_cents, created_by)
         VALUES ('car', ?, '2026-11', 80000, 1)`
      )
      .bind(carId)
      .run();

    // Later someone sets promoFirstMonth = 2026-11 on this owner
    await call(env, "PATCH", `/api/portal/admin/owners/${ownerId}`, { promoFirstMonth: "2026-11" });

    const carRow = (await getCarById(db, carId))!;
    const nov = await carStatement(db, carRow, "2026-11", "2026-12");
    const dec = await carStatement(db, carRow, "2026-12", "2026-12");

    // 2026-11 closing net stays held at 80000 (not retroactively rewritten)
    assert.equal(nov.statement.closingBalanceCents, 80000);
    assert.equal(nov.statement.adjustments?.[0]?.kind, "held_at_paid");
    // Difference (+10000) carries into 2026-12 as adjustment_for
    assert.equal(dec.statement.adjustments?.[0]?.kind, "adjustment_for");
    assert.equal(dec.statement.adjustments?.[0]?.cents, 10000);
  });
});
