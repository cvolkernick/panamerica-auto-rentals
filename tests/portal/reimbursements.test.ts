import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { PortalEnv } from "../../lib/portal/env";
import { TURO_HEADERS, turoMapper, turoReimbursementCents } from "../../lib/portal/import/turo";
import { buildManagerAccrual, tripsForCars } from "../../lib/portal/managers";
import { expandPaymentTrips, withoutReimbursements, type PaymentInput } from "../../lib/portal/payout-statements";
import {
  linkReimbursementPayments,
  ownerIncomeOf,
  passThroughOf,
  reimbursementColumnReady,
  selectReimbursement,
  TURO_REIMBURSEMENT_HEADERS,
  withoutReimbursementWrite,
  type LinkablePayment,
  type ReimbursementAttempt,
} from "../../lib/portal/reimbursements";
import type { StatementTripInput } from "../../lib/portal/statement";
import { createMemoryD1, loadMigrationSql } from "./memory-d1";
import { call, csvFile, devEnv, PANAMERICA, requireDb, uploadImport } from "./support";

// Synthetic data only: no real owners, renters, cars, plates, VINs or booking ids.

function csvEscape(value: string): string {
  if (/[",\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

function turoCsv(rows: Record<string, string>[]): string {
  return [
    TURO_HEADERS.join(","),
    ...rows.map((row) => TURO_HEADERS.map((header) => csvEscape(row[header] ?? "")).join(",")),
  ].join("\n");
}

// Total earnings $500.00 already includes a $108.00 Delivery and $43.00 of tolls + gas reimbursements.
function turoRow(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    "Reservation ID": "R100",
    Vehicle: "2022 Test Model 3 (TEST001)",
    "Vehicle name": "2022 Test Model 3",
    "Vehicle id": "10001",
    VIN: "1TSTCAR0000000001",
    "Trip start": "2026-11-01 11:00 AM",
    "Trip end": "2026-11-04 03:30 PM",
    "Trip status": "Completed",
    "Trip price": "$300.00",
    Delivery: "$108.00",
    "Tolls & tickets": "$18.00",
    "Gas reimbursement": "$25.00",
    "Total earnings": "$500.00",
    ...overrides,
  };
}

function parse(rows: Record<string, string>[]) {
  const csv = turoCsv(rows);
  const parsed = turoMapper.parse({ file: { filename: "t.csv", text: csv, bytes: csv.length } });
  if (!parsed.ok) assert.fail(parsed.error);
  return parsed.value.trips;
}

async function importCommit(env: PortalEnv, csv: string) {
  const form = new FormData();
  form.set("platform", "turo");
  form.set("file", csvFile("trip_earnings_export.csv", csv));
  const up = await uploadImport(env, form);
  assert.equal(up.status, 201);
  const id = (up.data as unknown as { import: { id: number } }).import.id;
  assert.equal((await call(env, "POST", `/api/portal/admin/imports/${id}/commit`)).status, 200);
}

async function setup() {
  const env = devEnv(PANAMERICA);
  const created = await call(env, "POST", "/api/portal/admin/cars", {
    ownerId: 1, year: 2022, make: "Testmake", model: "Testmodel", color: "White", licensePlate: "TEST001", vin: "1TSTCAR0000000001",
  });
  return { env, carId: (created.data?.car as { id: number }).id };
}

async function reimbursementOfTrip(env: PortalEnv, externalId: string): Promise<number | null> {
  const row = await requireDb(env)
    .prepare(`SELECT reimbursement_cents FROM trips WHERE platform = 'turo' AND external_trip_id = ?`)
    .bind(externalId)
    .first<{ reimbursement_cents: number }>();
  return row ? Number(row.reimbursement_cents) : null;
}

const RATES = [{ share_bps: 5000, effective_from: "2026-11-01" }];

describe("0034 migration", () => {
  test("is additive: two columns, no row changes, with a rollback note", () => {
    const sql = loadMigrationSql("0034_trip_reimbursements.sql");
    assert.match(sql, /ALTER TABLE trips ADD COLUMN reimbursement_cents INTEGER NOT NULL DEFAULT 0;/);
    assert.match(sql, /ALTER TABLE trip_import_rows ADD COLUMN reimbursement_cents INTEGER;/);
    assert.match(sql, /Rollback/);
    const statements = sql.split("\n").filter((line) => !line.startsWith("--")).join("\n");
    assert.doesNotMatch(statements, /DROP|DELETE|UPDATE|INSERT/i);
  });

  test("before 0034 readers see 0 and writers leave the column out", async () => {
    const old = createMemoryD1({ through: "0033" });
    assert.equal(await reimbursementColumnReady(old), false);
    assert.equal(await reimbursementColumnReady(createMemoryD1()), true);
    assert.equal(
      selectReimbursement("SELECT t.payout_cents, t.reimbursement_cents FROM trips t", false),
      "SELECT t.payout_cents, NULL AS reimbursement_cents FROM trips t"
    );
    assert.equal(
      selectReimbursement("SELECT COALESCE(SUM(reimbursement_cents), 0) AS reimbursement_cents FROM trips", false),
      "SELECT 0 AS reimbursement_cents FROM trips"
    );
    const insert = "INSERT INTO x (a, delivery_cents, reimbursement_cents, b) VALUES (?, ?, ?, ?)";
    assert.equal(withoutReimbursementWrite(insert, false), "INSERT INTO x (a, delivery_cents, b) VALUES (?, ?, ?)");
    assert.equal(withoutReimbursementWrite(insert, true), insert);
  });
});

describe("turo reimbursement parsing", () => {
  test("sums tolls, gas, on-trip and post-trip EV charging; Delivery stays separate", () => {
    assert.deepEqual([...TURO_REIMBURSEMENT_HEADERS], ["Tolls & tickets", "Gas reimbursement", "On-trip EV charging", "Post-trip EV charging", "Gas fee"]);
    for (const header of TURO_REIMBURSEMENT_HEADERS) assert.ok((TURO_HEADERS as readonly string[]).includes(header), header);
    const [trip, ev, none] = parse([
      turoRow(),
      turoRow({ "Reservation ID": "R101", "Tolls & tickets": "", "Gas reimbursement": "", "On-trip EV charging": "$10.50", "Post-trip EV charging": "$4.25" }),
      turoRow({ "Reservation ID": "R102", "Tolls & tickets": "$0.00", "Gas reimbursement": "" }),
    ]);
    assert.equal(trip.reimbursementCents, 4300);
    assert.equal(trip.deliveryCents, 10800);
    assert.equal(trip.payoutCents, 50000);
    assert.equal(ev.reimbursementCents, 1475);
    assert.equal(none.reimbursementCents, 0);
  });

  test("Gas fee counts; Fines and Cleaning are not reimbursements; a correction nets; unreadable is unknown", () => {
    assert.equal(turoReimbursementCents({ "Fines (paid to host)": "$30.00", Cleaning: "$20.00" }), 0);
    assert.equal(turoReimbursementCents({ "Gas fee": "$15.00", "Fines (paid to host)": "$30.00", Cleaning: "$20.00" }), 1500);
    assert.equal(turoReimbursementCents({ "Tolls & tickets": "$18.00", "Gas reimbursement": "- $3.00" }), 1500);
    assert.equal(turoReimbursementCents({ "Tolls & tickets": "- $3.00" }), 0);
    assert.equal(turoReimbursementCents({ "Tolls & tickets": "abc" }), null);
  });
});

describe("turo reimbursements in money", () => {
  test("statement, report, fee and manager pay all exclude reimbursements", async () => {
    const { env, carId } = await setup();
    await importCommit(env, turoCsv([turoRow()]));
    assert.equal(await reimbursementOfTrip(env, "R100"), 4300);
    // Owner income = 500.00 - 108.00 delivery - 43.00 reimbursements = 349.00; 3 days = 20% fee = 69.80.
    const statement = await call(env, "GET", `/api/portal/admin/cars/${carId}/statement?month=2026-11`);
    const s = statement.data?.statement as { incomeCents: number; managementFeeCents: number };
    assert.equal(s.incomeCents, 34900);
    assert.equal(s.managementFeeCents, 6980);
    const report = await call(env, "GET", `/api/portal/admin/cars/${carId}/report?month=2026-11`);
    const totals = report.data?.monthTotals as { payoutCents: number; deliveryCents: number; incomeCents: number };
    assert.equal(totals.payoutCents, 50000);
    assert.equal(totals.incomeCents, 34900);
    const tripsByCar = await tripsForCars(requireDb(env), [carId]);
    assert.equal(tripsByCar.get(carId)?.[0].reimbursementCents, 4300);
    const accrual = buildManagerAccrual({
      rates: RATES,
      assignments: [{ id: 1, car_id: carId, start_date: "2026-11-01", end_date: null }],
      tripsByCar,
    });
    const t = accrual.trips[0];
    assert.equal(t.incomeCents, 34900);
    assert.equal(t.feeCents, 6980);
    // Fee share 34.90 + delivery share 54.00; no share of the 43.00 reimbursements.
    assert.equal(t.shareCents, 3490 + 5400);
  });

  test("admin business financials books the reduced management fee", async () => {
    const { env } = await setup();
    await importCommit(env, turoCsv([turoRow()]));
    const response = await call(env, "GET", "/api/portal/admin/business-financials?month=2026-11");
    assert.equal(response.status, 200);
    const data = response.data as { managementFees: { months: { month: string; feeCents: number }[] } };
    assert.deepEqual(data.managementFees.months, [{ month: "2026-11", feeCents: 6980 }]);
  });

  test("re-import backfills reimbursement_cents on stored trips; unreadable keeps the stored value", async () => {
    const { env, carId } = await setup();
    // As imported before 0034 parsing: no reimbursement cells.
    await importCommit(env, turoCsv([turoRow({ "Tolls & tickets": "", "Gas reimbursement": "" })]));
    assert.equal(await reimbursementOfTrip(env, "R100"), 0);
    let s = (await call(env, "GET", `/api/portal/admin/cars/${carId}/statement?month=2026-11`)).data?.statement as { incomeCents: number };
    assert.equal(s.incomeCents, 39200);
    await importCommit(env, turoCsv([turoRow()]));
    assert.equal(await reimbursementOfTrip(env, "R100"), 4300);
    s = (await call(env, "GET", `/api/portal/admin/cars/${carId}/statement?month=2026-11`)).data?.statement as { incomeCents: number };
    assert.equal(s.incomeCents, 34900);
    const n = await requireDb(env).prepare(`SELECT COUNT(*) AS n FROM trips`).bind().first<{ n: number }>();
    assert.equal(Number(n?.n), 1);
    await importCommit(env, turoCsv([turoRow({ "Tolls & tickets": "abc" })]));
    assert.equal(await reimbursementOfTrip(env, "R100"), 4300);
  });

  test("Gas fee is a reimbursement and stays out of income and the fee base", async () => {
    const { env, carId } = await setup();
    await importCommit(env, turoCsv([turoRow({ "Tolls & tickets": "", "Gas reimbursement": "", "Gas fee": "$20.00" })]));
    assert.equal(await reimbursementOfTrip(env, "R100"), 2000);
    const s = (await call(env, "GET", `/api/portal/admin/cars/${carId}/statement?month=2026-11`)).data?.statement as {
      incomeCents: number;
      managementFeeCents: number;
    };
    assert.equal(s.incomeCents, 37200);
    assert.equal(s.managementFeeCents, 7440);
  });

  test("income helpers: payout - tax - delivery - reimbursements", () => {
    assert.equal(ownerIncomeOf({ payout_cents: 50000, tax_cents: 1000, delivery_cents: 10800, reimbursement_cents: 4300 }), 33900);
    assert.equal(passThroughOf({ tax_cents: null, delivery_cents: null }), 0);
    assert.equal(ownerIncomeOf({ payout_cents: 50000 }), 50000);
  });
});

function payment(id: number, typeRaw: string, txnDate: string, payoutCents: number, platformFeesCents: number): LinkablePayment {
  return { id, typeRaw, txnDate, payoutCents, platformFeesCents };
}

function attempt(attemptId: number, amountCents: number, attemptDate: string): ReimbursementAttempt {
  return { chargeId: 1, attemptId, bookingId: "B1", amountCents, attemptDate };
}

describe("wheelbase toll/fuel Manual Charge linkage", () => {
  test("links the Manual Charge whose gross equals a successful attempt; add-on Manual Charges stay", () => {
    const payments = [
      payment(1, "Full Reservation Charge", "2026-11-13", 36023, 1096),
      payment(2, "Manual Charge", "2026-11-21", 32134, 1080), // rental extension (add-on)
      payment(3, "Manual Charge", "2026-12-10", 649, 20), // toll: 6.00 + 0.69 tax = 6.69 charged
    ];
    assert.deepEqual([...linkReimbursementPayments(payments, [attempt(1, 669, "2026-12-10")])], [3]);
  });

  test("partial fuel payment matches only its own deposit; no attempt means nothing is linked", () => {
    const payments = [payment(1, "Manual Charge", "2026-12-10", 876, 27), payment(2, "Manual Charge", "2026-12-01", 11415, 347)];
    assert.deepEqual([...linkReimbursementPayments(payments, [attempt(1, 903, "2026-12-10")])], [1]);
    assert.equal(linkReimbursementPayments(payments, []).size, 0);
  });

  test("no false positives: other types, wrong amount, or outside the date window", () => {
    assert.equal(linkReimbursementPayments([payment(1, "Remainder Charge", "2026-12-10", 649, 20)], [attempt(1, 669, "2026-12-10")]).size, 0);
    assert.equal(linkReimbursementPayments([payment(1, "Manual Charge", "2026-12-10", 650, 20)], [attempt(1, 669, "2026-12-10")]).size, 0);
    assert.equal(linkReimbursementPayments([payment(1, "Manual Charge", "2026-12-20", 649, 20)], [attempt(1, 669, "2026-12-10")]).size, 0);
    assert.equal(linkReimbursementPayments([payment(1, "Manual Charge", "2026-12-08", 649, 20)], [attempt(1, 669, "2026-12-10")]).size, 0);
  });

  test("one attempt claims one payment; two attempts claim two", () => {
    const twins = [payment(1, "Manual Charge", "2026-12-10", 649, 20), payment(2, "Manual Charge", "2026-12-11", 649, 20)];
    assert.deepEqual([...linkReimbursementPayments(twins, [attempt(1, 669, "2026-12-10")])], [1]);
    assert.deepEqual([...linkReimbursementPayments(twins, [attempt(1, 669, "2026-12-10"), attempt(2, 669, "2026-12-11")])].sort(), [1, 2]);
  });
});

describe("wheelbase reimbursements in statements and manager pay", () => {
  const trip: StatementTripInput = {
    id: 1, platform: "wheelbase", externalTripId: "B1", startDate: "2026-11-20", endDate: "2026-11-30",
    status: "Completed", countsAsIncome: true, incomeCents: 40649, hasPending: false, pendingPayoutCents: null, passThroughCents: 0,
  };
  const payments: PaymentInput[] = [
    { id: 1, depositDate: "2026-11-21", txnDate: "2026-11-20", payoutCents: 30000, tripDays: 10 },
    { id: 2, depositDate: "2026-11-25", txnDate: "2026-11-24", payoutCents: 10000, tripDays: 10 }, // add-on Manual Charge
    { id: 3, depositDate: "2026-12-11", txnDate: "2026-12-10", payoutCents: 649, tripDays: 10, reimbursement: true },
  ];

  test("withoutReimbursements moves the linked payout out of income", () => {
    const out = withoutReimbursements(trip, payments);
    assert.equal(out.trip.incomeCents, 40000);
    assert.equal(out.trip.reimbursementCents, 649);
    assert.deepEqual(out.payments?.map((p) => p.id), [1, 2]);
    assert.equal(withoutReimbursements(trip, payments.slice(0, 2)).trip, trip);
  });

  test("statement lines and fee base skip the reimbursement; the add-on stays owner income", () => {
    const lines = expandPaymentTrips([trip], new Map([["B1", payments]]), { today: "2026-12-12" });
    assert.deepEqual(lines.map((l) => l.incomeCents), [40000]);
    // 10 days = 15% of 400.00, nothing on the 6.49 toll, and no December line for it.
    const total = lines.reduce((sum, l) => sum + (l.feeCentsOverride ?? 0), 0);
    assert.equal(total, 6000);
    const accrual = buildManagerAccrual({
      rates: RATES,
      assignments: [{ id: 1, car_id: 1, start_date: "2026-11-01", end_date: null }],
      tripsByCar: new Map([[1, lines]]),
    });
    assert.equal(accrual.accruedCents, 3000);
  });
});

describe("carMoneyReport and Wheelbase reimbursements", () => {
  test("matched toll/fuel Manual Charges are excluded; add-on Manual Charges stay", async () => {
    const { env, carId } = await setup();
    const db = requireDb(env);
    await db
      .prepare(
        `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, payout_cents, tax_cents)
         VALUES (?, 'wheelbase', 'WB1', '2026-12-01', '2026-12-05', 'Completed', 1, 50000, 0)`
      )
      .bind(carId)
      .run();
    const pay = (fingerprint: string, type: string, txn: string, payout: number, fees: number) =>
      db
        .prepare(
          `INSERT INTO wheelbase_payments (booking_id, fingerprint, type_raw, txn_date, deposit_date, payout_cents, platform_fees_cents, trip_days)
           VALUES ('WB1', ?, ?, ?, ?, ?, ?, 4)`
        )
        .bind(fingerprint, type, txn, txn, payout, fees)
        .run();
    await pay("f1", "Full Reservation Charge", "2026-12-01", 40000, 1200);
    await pay("f2", "Manual Charge", "2026-12-02", 9000, 270); // rental add-on, no renter charge
    await pay("f3", "Manual Charge", "2026-12-10", 649, 20); // toll deposit: 6.69 charged
    await db
      .prepare(
        `INSERT INTO renter_charges (id, renter, platform, booking_id, car_id, type, description, amount_cents, tax_cents, status, created_by)
         VALUES (1, 'Test Renter', 'wheelbase', 'WB1', ?, 'toll', 'Test toll', 600, 69, 'paid', 'test')`
      )
      .bind(carId)
      .run();
    await db
      .prepare(
        `INSERT INTO renter_charge_attempts (charge_id, attempted_at, card_brand, card_last4, amount_cents, result, created_by)
         VALUES (1, '2026-12-10T02:50:00.000Z', 'visa', '0000', 669, 'success', 'test')`
      )
      .run();
    const report = (await call(env, "GET", `/api/portal/admin/cars/${carId}/report?month=2026-12`)).data as {
      monthTotals: { payoutCents: number; incomeCents: number };
      toDate: { incomeCents: number };
      allTime: { incomeCents: number };
      platforms: { platform: string; incomeCents: number }[];
      trips: { externalTripId: string; reimbursementCents: number }[];
    };
    // Payment-based from the cutover: stored payments 400.00 + 90.00 + 6.49 toll, not the trip row 500.00.
    assert.equal(report.monthTotals.payoutCents, 40000 + 9000 + 649);
    assert.equal(report.monthTotals.incomeCents, 40000 + 9000);
    assert.equal(report.toDate.incomeCents, 40000 + 9000);
    assert.equal(report.allTime.incomeCents, 40000 + 9000);
    assert.equal(report.platforms.find((row) => row.platform === "wheelbase")?.incomeCents, 40000 + 9000);
    assert.equal(report.trips.find((row) => row.externalTripId === "WB1")?.reimbursementCents, 649);
    // Statements count the stored payments (400.00 + 90.00), not the trip row total, so the toll is out of both.
    const statement = (await call(env, "GET", `/api/portal/admin/cars/${carId}/statement?month=2026-12`)).data?.statement as { incomeCents: number };
    assert.equal(statement.incomeCents, 40000 + 9000);
    assert.equal(report.monthTotals.incomeCents, statement.incomeCents);
    // Another month is untouched.
    const nov = (await call(env, "GET", `/api/portal/admin/cars/${carId}/report?month=2026-11`)).data as { monthTotals: { incomeCents: number } };
    assert.equal(nov.monthTotals.incomeCents, 0);
  });
});
