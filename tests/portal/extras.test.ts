import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { PortalEnv } from "../../lib/portal/env";
import {
  businessFinancials,
  businessSummary,
  fleetRenterReimbursementsByMonth,
  fleetRetainedExtrasByMonth,
} from "../../lib/portal/business-financials";
import { TURO_HEADERS, turoExtrasCents, turoMapper } from "../../lib/portal/import/turo";
import { wheelbaseMapper } from "../../lib/portal/import/wheelbase";
import { buildManagerAccrual, tripsForCars } from "../../lib/portal/managers";
import { tollFuelChargesCents } from "../../lib/portal/money-store";
import {
  extrasOf,
  ownerIncomeOf,
  passThroughOf,
  selectReimbursement,
  tripMoneyColumns,
  wheelbaseRetainedExtrasCents,
} from "../../lib/portal/reimbursements";
import { createMemoryD1, loadMigrationSql } from "./memory-d1";
import { call, csvFile, devEnv, PANAMERICA, requireDb, uploadImport } from "./support";

// Synthetic data only: no real owners, renters, cars, plates, VINs or booking ids.

function csvEscape(value: string): string {
  if (/[",\n]/.test(value)) return '"' + value.replace(/"/g, '""') + '"';
  return value;
}

function turoCsv(rows: Record<string, string>[]): string {
  return [TURO_HEADERS.join(","), ...rows.map((row) => TURO_HEADERS.map((h) => csvEscape(row[h] ?? "")).join(","))].join("\n");
}

// Total earnings $500.00 includes $108.00 Delivery, $43.00 tolls + gas reimbursements and $30.00 Extras (prepaid refuel).
function turoRow(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    "Reservation ID": "X100",
    Vehicle: "2022 Test Model 3 (TEST001)",
    "Vehicle name": "2022 Test Model 3",
    "Vehicle id": "10001",
    VIN: "1TSTCAR0000000001",
    "Trip start": "2026-11-01 11:00 AM",
    "Trip end": "2026-11-04 03:30 PM",
    "Trip status": "Completed",
    "Trip price": "$300.00",
    Delivery: "$108.00",
    Extras: "$30.00",
    "Tolls & tickets": "$18.00",
    "Gas reimbursement": "$25.00",
    "Total earnings": "$500.00",
    ...overrides,
  };
}

async function importCommit(env: PortalEnv, csv: string) {
  const form = new FormData();
  form.set("platform", "turo");
  form.set("file", csvFile("trip_earnings_export.csv", csv));
  const up = await uploadImport(env, form);
  assert.equal(up.status, 201);
  const id = (up.data as unknown as { import: { id: number } }).import.id;
  assert.equal((await call(env, "POST", "/api/portal/admin/imports/" + id + "/commit")).status, 200);
}

async function setup() {
  const env = devEnv(PANAMERICA);
  const created = await call(env, "POST", "/api/portal/admin/cars", {
    ownerId: 1, year: 2022, make: "Testmake", model: "Testmodel", color: "White", licensePlate: "TEST001", vin: "1TSTCAR0000000001",
  });
  return { env, carId: (created.data?.car as { id: number }).id };
}

async function extrasOfTrip(env: PortalEnv, externalId: string): Promise<number | null> {
  const row = await requireDb(env)
    .prepare("SELECT extras_cents FROM trips WHERE external_trip_id = ?")
    .bind(externalId)
    .first<{ extras_cents: number }>();
  return row ? Number(row.extras_cents) : null;
}

const ALL = { kind: "all" as const, label: "All time", month: null, start: null, end: null };

describe("0035 migration", () => {
  test("is additive: two columns, no row changes, with a rollback note", () => {
    const sql = loadMigrationSql("0035_trip_extras.sql");
    assert.match(sql, /ALTER TABLE trips ADD COLUMN extras_cents INTEGER NOT NULL DEFAULT 0;/);
    assert.match(sql, /ALTER TABLE trip_import_rows ADD COLUMN extras_cents INTEGER;/);
    assert.match(sql, /Rollback/);
    const statements = sql.split("\n").filter((line) => !line.startsWith("--")).join("\n");
    assert.doesNotMatch(statements, /DROP|DELETE|UPDATE|INSERT/i);
  });

  test("tripMoneyColumns: false before 0034, 0034 before 0035, 0035 after", async () => {
    assert.equal(await tripMoneyColumns(createMemoryD1({ through: "0033" })), false);
    assert.equal(await tripMoneyColumns(createMemoryD1({ through: "0034" })), "0034");
    assert.equal(await tripMoneyColumns(createMemoryD1({ through: "0035" })), "0035");
    assert.equal(await tripMoneyColumns(createMemoryD1()), "0041");
  });

  test("selectReimbursement brings extras_cents next to reimbursement_cents only with 0035", () => {
    const row = "SELECT t.payout_cents, t.reimbursement_cents FROM trips t";
    assert.equal(selectReimbursement(row, "0035"), "SELECT t.payout_cents, t.reimbursement_cents, t.extras_cents FROM trips t");
    assert.equal(selectReimbursement(row, "0034"), row);
    assert.equal(selectReimbursement(row, false), "SELECT t.payout_cents, NULL AS reimbursement_cents FROM trips t");
    const sum = "SELECT COALESCE(SUM(reimbursement_cents), 0) AS reimbursement_cents FROM trips";
    assert.equal(
      selectReimbursement(sum, "0035"),
      "SELECT COALESCE(SUM(reimbursement_cents), 0) AS reimbursement_cents, COALESCE(SUM(extras_cents), 0) AS extras_cents FROM trips"
    );
    assert.equal(selectReimbursement(sum, false), "SELECT 0 AS reimbursement_cents FROM trips");
  });
});

describe("turo Extras parsing", () => {
  test("Extras parses to cents; blank is 0; negative is 0; unreadable is unknown", () => {
    assert.equal(turoExtrasCents({ Extras: "$30.00" }), 3000);
    assert.equal(turoExtrasCents({ Extras: "" }), 0);
    assert.equal(turoExtrasCents({}), 0);
    assert.equal(turoExtrasCents({ Extras: "-$5.00" }), 0);
    assert.equal(turoExtrasCents({ Extras: "abc" }), null);
    const csv = turoCsv([turoRow()]);
    const parsed = turoMapper.parse({ file: { filename: "t.csv", text: csv, bytes: csv.length } });
    if (!parsed.ok) assert.fail(parsed.error);
    assert.equal(parsed.value.trips[0].extrasCents, 3000);
    assert.equal(parsed.value.trips[0].reimbursementCents, 4300, "Extras is not a reimbursement");
  });

  test("income helpers take retained extras out with tax, delivery and reimbursements", () => {
    const row = { payout_cents: 50000, tax_cents: 0, delivery_cents: 10800, reimbursement_cents: 4300, extras_cents: 3000 };
    assert.equal(extrasOf(row), 3000);
    assert.equal(extrasOf({}), 0, "pre-0035 row shape reads 0");
    assert.equal(passThroughOf(row), 18100);
    assert.equal(ownerIncomeOf(row), 31900);
  });
});

describe("turo Extras in owner money and Business Financials", () => {
  test("statement, report, fee and manager pay exclude Extras; Business Financials rolls them up", async () => {
    const { env, carId } = await setup();
    await importCommit(env, turoCsv([turoRow()]));
    assert.equal(await extrasOfTrip(env, "X100"), 3000);
    // Owner income = 500.00 - 108.00 delivery - 43.00 reimbursements - 30.00 extras = 319.00; 3 days = 20% fee = 63.80.
    const s = (await call(env, "GET", "/api/portal/admin/cars/" + carId + "/statement?month=2026-11")).data?.statement as {
      incomeCents: number; managementFeeCents: number;
    };
    assert.equal(s.incomeCents, 31900);
    assert.equal(s.managementFeeCents, 6380);
    const report = (await call(env, "GET", "/api/portal/admin/cars/" + carId + "/report?month=2026-11")).data as {
      monthTotals: { payoutCents: number; incomeCents: number };
      trips: { externalTripId: string; reimbursementCents: number }[];
    };
    assert.equal(report.monthTotals.payoutCents, 50000);
    assert.equal(report.monthTotals.incomeCents, 31900);
    const tripsByCar = await tripsForCars(requireDb(env), [carId]);
    const accrual = buildManagerAccrual({
      rates: [{ share_bps: 5000, effective_from: "2026-11-01" }],
      assignments: [{ id: 1, car_id: carId, start_date: "2026-11-01", end_date: null }],
      tripsByCar,
    });
    assert.equal(accrual.trips[0].incomeCents, 31900);
    assert.equal(accrual.trips[0].shareCents, 3190 + 5400, "no manager share of the extras");

    const bf = (await call(env, "GET", "/api/portal/admin/business-financials?month=2026-11")).data as {
      summary: { managementFeeCents: number; retainedExtrasCents: number; grossRevenueCents: number; netProfitCents: number };
      retainedExtras: { label: string; months: { month: string; extrasCents: number }[] };
    };
    assert.equal(bf.summary.managementFeeCents, 6380);
    assert.equal(bf.summary.retainedExtrasCents, 3000);
    assert.equal(bf.summary.grossRevenueCents, 6380 + 3000 + 4300, "fee + retained extras + renter reimbursements");
    assert.deepEqual(bf.retainedExtras.months, [{ month: "2026-11", extrasCents: 3000 }]);
    const dec = (await call(env, "GET", "/api/portal/admin/business-financials?month=2026-12")).data as {
      summary: { retainedExtrasCents: number };
    };
    assert.equal(dec.summary.retainedExtrasCents, 0, "another month is untouched");
  });

  test("re-import updates extras_cents; unreadable keeps the stored value; non-income trips are not rolled up", async () => {
    const { env, carId } = await setup();
    await importCommit(env, turoCsv([turoRow({ Extras: "" })]));
    assert.equal(await extrasOfTrip(env, "X100"), 0);
    await importCommit(env, turoCsv([turoRow({ Extras: "$45.00" })]));
    assert.equal(await extrasOfTrip(env, "X100"), 4500);
    await importCommit(env, turoCsv([turoRow({ Extras: "abc" })]));
    assert.equal(await extrasOfTrip(env, "X100"), 4500);
    const s = (await call(env, "GET", "/api/portal/admin/cars/" + carId + "/statement?month=2026-11")).data?.statement as { incomeCents: number };
    assert.equal(s.incomeCents, 50000 - 10800 - 4300 - 4500);
    await requireDb(env).prepare("UPDATE trips SET counts_as_income = 0").run();
    assert.deepEqual(await fleetRetainedExtrasByMonth(requireDb(env), "2026-12"), []);
  });

  test("businessSummary adds retained extras to gross revenue and net profit", () => {
    const s = businessSummary(1000, 250, 400, 100, 300);
    assert.equal(s.retainedExtrasCents, 300);
    assert.equal(s.grossRevenueCents, 1550);
    assert.equal(s.netProfitCents, 1050);
    assert.equal(businessSummary(1000, 250, 400, 100).retainedExtrasCents, 0);
  });

  test("before 0035 Business Financials reads no retained extras and still answers", async () => {
    const db = createMemoryD1({ through: "0034" });
    assert.deepEqual(await fleetRetainedExtrasByMonth(db, "2026-12"), []);
    const bf = await businessFinancials(db, ALL, "2026-12-12");
    assert.equal(bf.summary.retainedExtrasCents, 0);
    assert.deepEqual(bf.retainedExtras.months, []);
  });
});

describe("wheelbase Addon Amount and the double-deduction guard", () => {
  test("full overlap: a $6.00 toll add-on equal to the toll renter charge retains nothing", () => {
    assert.equal(wheelbaseRetainedExtrasCents({ addonCents: 600, tollFuelChargesCents: 600, payoutCents: 58555, taxCents: 5274 }), 0);
  });

  test("partial overlap and partly collected fuel: only the add-on above the toll/fuel charges is retained", () => {
    // A $35.00 fuel charge only $9.03 collected: still fully a reimbursement / uncollected, never a retained extra.
    assert.equal(wheelbaseRetainedExtrasCents({ addonCents: 3500, tollFuelChargesCents: 3500, payoutCents: 75097, taxCents: 7150 }), 0);
    // $50.00 of add-ons, of which $35.00 is the post-trip fuel charge: $15.00 prepaid add-on retained.
    assert.equal(wheelbaseRetainedExtrasCents({ addonCents: 5000, tollFuelChargesCents: 3500, payoutCents: 75097, taxCents: 7150 }), 1500);
  });

  test("prepaid-only add-on with zero renter charges is retained in full; never more than payout - tax; unparsed is null", () => {
    assert.equal(wheelbaseRetainedExtrasCents({ addonCents: 2000, tollFuelChargesCents: 0, payoutCents: 30000, taxCents: 2000 }), 2000);
    assert.equal(wheelbaseRetainedExtrasCents({ addonCents: 2000, tollFuelChargesCents: 0, payoutCents: 2500, taxCents: 1000 }), 1500);
    assert.equal(wheelbaseRetainedExtrasCents({ addonCents: 2000, tollFuelChargesCents: 0, payoutCents: -500, taxCents: 0 }), 0);
    assert.equal(wheelbaseRetainedExtrasCents({ addonCents: null, tollFuelChargesCents: 0, payoutCents: 1000, taxCents: 0 }), null);
  });

  test("partly paid booking whose payout does not cover subtotal minus addon retains 0; fully paid keeps extras", () => {
    // Booking 17348337: addon $265.00, payout $187.58, tax $59.81, subtotal $731.95. payout <= 731.95 - 265.00.
    assert.equal(
      wheelbaseRetainedExtrasCents({ addonCents: 26500, tollFuelChargesCents: 0, payoutCents: 18758, taxCents: 5981, grossCents: 73195 }),
      0
    );
    // Fully paid: payout covers the subtotal, so the collected addon stays retained.
    assert.equal(
      wheelbaseRetainedExtrasCents({ addonCents: 2000, tollFuelChargesCents: 0, payoutCents: 32000, taxCents: 2000, grossCents: 30000 }),
      2000
    );
  });

  test("tollFuelChargesCents sums pre-tax toll and fuel charges of the booking, any status; other types and bookings do not count", async () => {
    const { env, carId } = await setup();
    const db = requireDb(env);
    const add = (id: number, booking: string, type: string, cents: number, status: string) =>
      db
        .prepare(
          "INSERT INTO renter_charges (id, renter, platform, booking_id, car_id, type, description, amount_cents, tax_cents, status, created_by) VALUES (?, 'Test Renter', 'wheelbase', ?, ?, ?, 'Test', ?, 0, ?, 'test')"
        )
        .bind(id, booking, carId, type, cents, status)
        .run();
    await add(1, "WBX1", "toll", 600, "paid");
    await add(2, "WBX1", "fuel", 3500, "open");
    await add(3, "WBX1", "damage", 9000, "open");
    await add(4, "WBX2", "toll", 100, "paid");
    assert.equal(await tollFuelChargesCents(db, "WBX1"), 4100);
    assert.equal(await tollFuelChargesCents(db, "WBX3"), 0);
    assert.equal(await tollFuelChargesCents(createMemoryD1({ through: "0030" }), "WBX1"), 0, "before 0031");
  });

  test("the Wheelbase mapper parses Addon Amount (raw; the guard runs at commit)", () => {
    const reservations = [
      "Booking ID,Status,Vehicle Internal ID,Start,End,Start Time,End Time,Rental Amount,Addon Amount,Subtotal",
      "WBT1,Returned,TEST-TEST001,2026-11-01,2026-11-04,36000,36000,$300.00,$20.00,$320.00",
      "WBT2,Returned,TEST-TEST001,2026-11-05,2026-11-06,36000,36000,$100.00,,$100.00",
    ].join("\n");
    const transactions = [
      "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit",
      "2026-11-01,2026-11-03,#WBT1,Full Reservation Charge,$320.00,$9.44,$0.00,$310.56,$0.00",
      "2026-11-05,2026-11-07,#WBT2,Full Reservation Charge,$100.00,$2.95,$0.00,$97.05,$0.00",
    ].join("\n");
    const parsed = wheelbaseMapper.parse({
      reservations: { filename: "booking-export.csv", text: reservations, bytes: reservations.length },
      transactions: { filename: "transactions-export.csv", text: transactions, bytes: transactions.length },
    });
    if (!parsed.ok) assert.fail(parsed.error);
    const byId = new Map(parsed.value.trips.map((t) => [t.externalTripId, t]));
    assert.equal(byId.get("WBT1")?.extrasCents, 2000);
    assert.equal(byId.get("WBT2")?.extrasCents, 0);
  });
});

describe("renter reimbursements and the 2026-11-01 rollup start in Business Financials", () => {
  const NOV = { kind: "month" as const, label: "November 2026", month: "2026-11", start: "2026-11-01", end: "2026-12-01" };
  const OCT = { kind: "month" as const, label: "October 2026", month: "2026-10", start: "2026-10-01", end: "2026-11-01" };
  const DEC = { kind: "month" as const, label: "December 2026", month: "2026-12", start: "2026-12-01", end: "2027-01-01" };

  async function seedWheelbase(env: PortalEnv, carId: number, booking: string, chargeId: number, start: string, end: string, tollDate: string) {
    const db = requireDb(env);
    await db
      .prepare(
        "INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents, tax_cents) " +
          "VALUES (?, 'wheelbase', ?, ?, ?, 'Completed', 1, 50000, 0)"
      )
      .bind(carId, booking, start, end)
      .run();
    const pay = (fingerprint: string, type: string, txn: string, payout: number, fees: number) =>
      db
        .prepare(
          "INSERT INTO wheelbase_payments (booking_id, fingerprint, type_raw, txn_date, deposit_date, payout_cents, platform_fees_cents, trip_days) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, 4)"
        )
        .bind(booking, booking + fingerprint, type, txn, txn, payout, fees)
        .run();
    await pay("-f1", "Full Reservation Charge", start, 40000, 1200);
    await pay("-f2", "Manual Charge", start, 9000, 270); // rental add-on: stays owner income, never a reimbursement
    await pay("-f3", "Manual Charge", tollDate, 649, 20); // toll deposit: 6.69 charged
    await db
      .prepare(
        "INSERT INTO renter_charges (id, renter, platform, booking_id, car_id, type, description, amount_cents, tax_cents, status, created_by) " +
          "VALUES (?, 'Test Renter', 'wheelbase', ?, ?, 'toll', 'Test toll', 600, 69, 'paid', 'test')"
      )
      .bind(chargeId, booking, carId)
      .run();
    await db
      .prepare(
        "INSERT INTO renter_charge_attempts (charge_id, attempted_at, card_brand, card_last4, amount_cents, result, created_by) " +
          "VALUES (?, ?, 'visa', '0000', 669, 'success', 'test')"
      )
      .bind(chargeId, tollDate + "T02:50:00.000Z")
      .run();
  }

  async function seedOctTuro(env: PortalEnv, carId: number) {
    // Two pre-November Turo trips with $27.00 Extras each and $12.00 reimbursements each: never in Business Financials.
    for (const id of ["X090", "X091"]) {
      await requireDb(env)
        .prepare(
          "INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents, " +
            "delivery_cents, reimbursement_cents, extras_cents) VALUES (?, 'turo', ?, '2026-10-20', '2026-10-24', 'Completed', 1, 20000, 0, 1200, 2700)"
        )
        .bind(carId, id)
        .run();
    }
  }

  test("Turo + Wheelbase reimbursements roll into gross revenue and net profit; Oct is excluded from All time and Oct", async () => {
    const { env, carId } = await setup();
    await importCommit(env, turoCsv([turoRow()])); // Nov trip: $43.00 reimbursements, $30.00 extras
    await seedOctTuro(env, carId);
    await seedWheelbase(env, carId, "WBN", 1, "2026-12-01", "2026-12-05", "2026-12-10"); // Dec deposit $6.49
    await seedWheelbase(env, carId, "WBO", 2, "2026-10-01", "2026-10-05", "2026-10-08"); // Oct deposit: excluded
    const db = requireDb(env);

    const all = await businessFinancials(db, ALL, "2026-12-12");
    assert.equal(all.renterReimbursements.label, "Renter reimbursements (tolls / fuel / EV)");
    assert.equal(all.summary.retainedExtrasCents, 3000, "the two Oct $27.00 extras are not in All time");
    assert.equal(all.summary.renterReimbursementsCents, 4300 + 649);
    assert.deepEqual(all.renterReimbursements.months, [
      { month: "2026-11", turoCents: 4300, wheelbaseCents: 0, reimbursementCents: 4300 },
      { month: "2026-12", turoCents: 0, wheelbaseCents: 649, reimbursementCents: 649 },
    ]);
    assert.deepEqual(all.retainedExtras.months, [{ month: "2026-11", extrasCents: 3000 }]);
    assert.equal(
      all.summary.grossRevenueCents,
      all.summary.managementFeeCents + all.summary.retainedExtrasCents + all.summary.renterReimbursementsCents + all.summary.manualRevenueCents
    );
    assert.equal(all.summary.netProfitCents, all.summary.grossRevenueCents - all.summary.totalExpensesCents);

    const oct = await businessFinancials(db, OCT, "2026-12-12");
    assert.equal(oct.summary.retainedExtrasCents, 0);
    assert.equal(oct.summary.renterReimbursementsCents, 0);
    assert.deepEqual(oct.renterReimbursements.months, []);

    const nov = await businessFinancials(db, NOV, "2026-12-12");
    assert.equal(nov.summary.retainedExtrasCents, 3000);
    assert.equal(nov.summary.renterReimbursementsCents, 4300);
    const dec = await businessFinancials(db, DEC, "2026-12-12");
    assert.equal(dec.summary.retainedExtrasCents, 0);
    assert.equal(dec.summary.renterReimbursementsCents, 649);

    // The Wheelbase amount is the exact deposit the owner statement leaves out (40000 + 9000 stays owner income).
    const statement = (await call(env, "GET", "/api/portal/admin/cars/" + carId + "/statement?month=2026-12")).data?.statement as { incomeCents: number };
    assert.equal(statement.incomeCents, 40000 + 9000);

    // Through the route as well.
    const viaRoute = (await call(env, "GET", "/api/portal/admin/business-financials?month=2026-12")).data as {
      summary: { renterReimbursementsCents: number };
    };
    assert.equal(viaRoute.summary.renterReimbursementsCents, 649);
  });

  test("a reimbursed toll logged as an operating expense nets to zero in net profit", async () => {
    const { env } = await setup();
    await importCommit(env, turoCsv([turoRow()]));
    const before = await businessFinancials(requireDb(env), NOV, "2026-12-12");
    const created = await call(env, "POST", "/api/portal/admin/business-financials/expenses", {
      name: "Tolls and gas", category: "Tolls", amountCents: 4300, entryDate: "2026-11-04",
    });
    assert.equal(created.status, 201);
    const after = await businessFinancials(requireDb(env), NOV, "2026-12-12");
    assert.equal(after.summary.netProfitCents, before.summary.netProfitCents - 4300);
    // Revenue side carries +4300 reimbursements, the expense -4300: their net contribution is 0.
    assert.equal(after.summary.renterReimbursementsCents - after.summary.operatingExpensesCents, 0);
  });

  test("non-income trips and future months are not rolled up", async () => {
    const { env, carId } = await setup();
    await importCommit(env, turoCsv([turoRow()]));
    await seedWheelbase(env, carId, "WBN", 1, "2026-12-01", "2026-12-05", "2026-12-10");
    const db = requireDb(env);
    assert.deepEqual(
      (await fleetRenterReimbursementsByMonth(db, "2026-11")).map((row) => row.month),
      ["2026-11"],
      "December is after the current month"
    );
    await db.prepare("UPDATE trips SET counts_as_income = 0").run();
    assert.deepEqual(await fleetRenterReimbursementsByMonth(db, "2026-12"), []);
  });

  test("businessSummary adds renter reimbursements to gross revenue and net profit", () => {
    const s = businessSummary(1000, 250, 400, 100, 300, 500);
    assert.equal(s.renterReimbursementsCents, 500);
    assert.equal(s.grossRevenueCents, 2050);
    assert.equal(s.netProfitCents, 1550);
    assert.equal(businessSummary(1000, 250, 400, 100).renterReimbursementsCents, 0);
  });

  test("before 0034 and before 0035 Business Financials still answers (Turo reimbursements and extras read as 0)", async () => {
    for (const through of ["0033", "0034"] as const) {
      const db = createMemoryD1({ through });
      assert.deepEqual(await fleetRenterReimbursementsByMonth(db, "2026-12"), []);
      const bf = await businessFinancials(db, ALL, "2026-12-12");
      assert.equal(bf.summary.renterReimbursementsCents, 0);
      assert.equal(bf.summary.retainedExtrasCents, 0);
      assert.deepEqual(bf.renterReimbursements.months, []);
    }
  });
});
