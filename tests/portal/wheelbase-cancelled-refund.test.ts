import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { wheelbaseMapper } from "../../lib/portal/import/wheelbase";
import { call, csvFile, devEnv, PANAMERICA, requireDb, uploadImport } from "./support";

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
}

function parseFixtures(bookings: string, transactions: string) {
  const parsed = wheelbaseMapper.parse({
    reservations: { filename: bookings, text: fixture(bookings), bytes: fixture(bookings).length },
    transactions: { filename: transactions, text: fixture(transactions), bytes: fixture(transactions).length },
  });
  if (!parsed.ok) throw new Error(`parse failed: ${parsed.error}`);
  assert.equal(JSON.stringify(parsed.value).includes("Test Guest"), false);
  return parsed.value;
}

describe("wheelbase cancelled refunds", () => {
  test("booking 17572377: fully refunded Owner Cancelled nets to zero, is not income, and has no pending payout", () => {
    const value = parseFixtures(
      "wheelbase_cancelled_full_refund_bookings.csv",
      "wheelbase_cancelled_full_refund_transactions.csv"
    );
    assert.equal(value.trips.length, 1);
    const trip = value.trips[0];
    assert.equal(trip.externalTripId, "17572377");
    assert.equal(trip.status, "Owner Cancelled");
    assert.equal(trip.grossCents, 11400);
    assert.equal(trip.plate, null);
    assert.deepEqual(trip.plateCandidates, []);
    assert.equal(trip.externalVehicleId, "586460");
    // Charge credits 114.00 + 90.58 = 204.58; clawback debits 90.24 + 114.34 = 204.58.
    assert.equal(trip.payoutCents, 0);
    assert.equal(trip.countsAsIncome, false);
    assert.equal(trip.hasPending, false);
    assert.equal(trip.pendingPayoutCents, 0);
    assert.deepEqual(value.reviewItems, []);
    assert.equal((trip.payments ?? []).reduce((sum, payment) => sum + payment.payoutCents, 0), 0);
  });

  test("a partially refunded Renter Cancelled booking keeps the remaining net as income", () => {
    const value = parseFixtures(
      "wheelbase_cancelled_partial_refund_bookings.csv",
      "wheelbase_cancelled_partial_refund_transactions.csv"
    );
    assert.deepEqual(value.reviewItems, []);
    const trip = value.trips[0];
    assert.equal(trip.externalTripId, "17572378");
    assert.equal(trip.status, "Renter Cancelled");
    assert.equal(trip.payoutCents, 11646 - 3882);
    assert.equal(trip.countsAsIncome, true);
    assert.equal(trip.hasPending, false);
  });

  test("blank Vehicle Internal ID maps Rental ID 586460 to car 11 from fleet data", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    await db
      .prepare(
        `INSERT INTO cars (id, owner_id, year, make, model, color, license_plate, vin)
         VALUES (11, 1, 2015, 'Kia', 'Optima', 'Blue', 'TEST011', '1TSTCAR0000000011')`
      )
      .bind()
      .run();
    const mapped = await db
      .prepare(`SELECT COUNT(*) AS n FROM car_platform_ids WHERE platform = 'wheelbase'`)
      .bind()
      .first<{ n: number }>();
    assert.equal(Number(mapped?.n), 0);

    const form = new FormData();
    form.set("reservations", csvFile("booking-export.csv", fixture("wheelbase_cancelled_full_refund_bookings.csv")));
    form.set(
      "transactions",
      csvFile("transactions-export.csv", fixture("wheelbase_cancelled_full_refund_transactions.csv"))
    );
    const uploaded = await uploadImport(env, form);
    assert.equal(uploaded.status, 201, uploaded.text);
    const payload = uploaded.data as {
      rows: {
        externalTripId: string | null;
        matchStatus: string;
        carId: number | null;
        error: string | null;
        countsAsIncome: boolean;
        payoutCents: number | null;
        hasPending: boolean;
        pendingPayoutCents: number | null;
        grossCents: number | null;
      }[];
      reviewItems: { detail: Record<string, string> }[];
    };
    const row = payload.rows.find((item) => item.externalTripId === "17572377");
    assert.equal(row?.matchStatus, "matched");
    assert.equal(row?.carId, 11);
    assert.equal(row?.error, null);
    assert.equal(row?.grossCents, 11400);
    assert.equal(row?.countsAsIncome, false);
    assert.equal(row?.hasPending, false);
    assert.equal(row?.pendingPayoutCents, 0);
    assert.equal(row?.payoutCents, 0);
    assert.equal(payload.reviewItems.length, 0);

    const committed = await call(env, "POST", `/api/portal/admin/imports/${(uploaded.data as { import: { id: number } }).import.id}/commit`);
    assert.equal(committed.status, 200, committed.text);
    const trip = await db
      .prepare(
        `SELECT car_id, payout_cents, counts_as_income, has_pending, pending_payout_cents
         FROM trips WHERE platform = 'wheelbase' AND external_trip_id = '17572377'`
      )
      .bind()
      .first<{ car_id: number; payout_cents: number; counts_as_income: number; has_pending: number; pending_payout_cents: number }>();
    assert.equal(Number(trip?.car_id), 11);
    assert.equal(Number(trip?.payout_cents), 0);
    assert.equal(Number(trip?.counts_as_income), 0);
    assert.equal(Number(trip?.has_pending), 0);
    assert.equal(Number(trip?.pending_payout_cents), 0);
    const payments = await db
      .prepare(`SELECT COALESCE(SUM(payout_cents), 0) AS total FROM wheelbase_payments WHERE booking_id = '17572377'`)
      .bind()
      .first<{ total: number }>();
    assert.equal(Number(payments?.total), 0);
    const remembered = await db
      .prepare(`SELECT COUNT(*) AS n FROM car_platform_ids WHERE platform = 'wheelbase' AND external_vehicle_id = '586460'`)
      .bind()
      .first<{ n: number }>();
    assert.equal(Number(remembered?.n), 0);
  });

  test("blank Vehicle Internal ID stays no_vehicle_key when Rental ID is not mapped", async () => {
    const env = devEnv(PANAMERICA);
    const created = await call(env, "POST", "/api/portal/admin/cars", {
      ownerId: 1,
      year: 2015,
      make: "Kia",
      model: "Optima",
      color: "Blue",
      licensePlate: "TEST011",
      vin: "1TSTCAR0000000011",
    });
    assert.equal(created.status, 201, created.text);

    const form = new FormData();
    form.set("reservations", csvFile("booking-export.csv", fixture("wheelbase_cancelled_full_refund_bookings.csv")));
    form.set(
      "transactions",
      csvFile("transactions-export.csv", fixture("wheelbase_cancelled_full_refund_transactions.csv"))
    );
    const uploaded = await uploadImport(env, form);
    assert.equal(uploaded.status, 201, uploaded.text);
    const payload = uploaded.data as {
      rows: { externalTripId: string | null; matchStatus: string; carId: number | null; error: string | null }[];
    };
    const row = payload.rows.find((item) => item.externalTripId === "17572377");
    assert.equal(row?.matchStatus, "unmatched");
    assert.equal(row?.carId, null);
    assert.equal(row?.error, "no_vehicle_key");
  });

  test("a completed booking keeps the prior reconcile check when Debit is the full Amount", () => {
    const reservations = [
      "Booking ID,Status,Vehicle Internal ID,Start,End,Start Time,End Time,Subtotal",
      "91000001,On Vacation,Rio-TEST101,2026-11-20,2026-11-27,36000,36000,280.00",
    ].join("\n");
    const transactions = [
      "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit",
      "2026-11-20,2026-11-21,#91000001 - Test Guest,Full Reservation Charge,$300.00,$9.00,$0.00,$291.00,$0.00",
      "2026-11-25,2026-11-25,#91000001 - Test Guest,Refund,($100.00),($3.00),$0.00,$0.00,$0.00",
      "2026-11-25,0001-01-01,#91000001 - Test Guest,Reversal,($100.00),($3.00),$0.00,$0.00,$100.00",
    ].join("\n");
    const parsed = wheelbaseMapper.parse({
      reservations: { filename: "r.csv", text: reservations, bytes: reservations.length },
      transactions: { filename: "t.csv", text: transactions, bytes: transactions.length },
    });
    if (!parsed.ok) throw new Error(parsed.error);
    assert.equal(parsed.value.trips[0].payoutCents, 29100);
    assert.deepEqual(
      parsed.value.reviewItems.map((item) => item.detail.reason),
      ["refund_reversal_mismatch", "refund_reversal_mismatch"]
    );
  });

  test("a cancelled same-amount pair stays in review when the clawback is not a matching debit", () => {
    const bookings = fixture("wheelbase_cancelled_partial_refund_bookings.csv");
    const header = "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit";
    const charge = "2026-12-23,2026-12-24,#17572378 - Test Guest,Full Reservation Charge,$120.00,$3.54,$0.00,$116.46,$0.00";
    const refund = "2026-12-23,2026-12-24,#17572378 - Test Guest,Refund,($10.00),($0.30),$0.00,$0.00,$0.00";
    const smallDebit = "2026-12-23,2026-12-24,#17572378 - Test Guest,Reversal,($10.00),($0.30),$0.00,$0.00,$1.00";
    const asCredit = "2026-12-23,2026-12-24,#17572378 - Test Guest,Reversal,($10.00),($0.30),$0.00,$9.70,$0.00";
    for (const clawback of [smallDebit, asCredit]) {
      const parsed = wheelbaseMapper.parse({
        reservations: { filename: "r.csv", text: bookings, bytes: bookings.length },
        transactions: { filename: "t.csv", text: [header, charge, refund, clawback].join("\n"), bytes: 1 },
      });
      if (!parsed.ok) throw new Error(parsed.error);
      assert.equal(parsed.value.trips[0].payoutCents, 11646);
      assert.deepEqual(
        parsed.value.reviewItems.map((item) => item.detail.reason),
        ["refund_reversal_mismatch", "refund_reversal_mismatch"]
      );
    }
  });

  test("a cancelled booking with no charge lines is a review item and keeps prior income", () => {
    const bookings = [
      "Booking ID,Status,Rental ID,Vehicle Internal ID,Start,End,Start Time,End Time,Subtotal",
      "17572379,Owner Cancelled,586460,,2026-12-20,2026-12-21,36000,36000,0.00",
    ].join("\n");
    const transactions = [
      "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit",
      "2026-12-20,0001-01-01,#17572379 - Test Guest,Owner Refund,$14.95,$0.00,$0.00,$0.00,$0.00",
    ].join("\n");
    const parsed = wheelbaseMapper.parse({
      reservations: { filename: "r.csv", text: bookings, bytes: bookings.length },
      transactions: { filename: "t.csv", text: transactions, bytes: transactions.length },
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const trip = parsed.value.trips[0];
    assert.equal(trip.payoutCents, 1495);
    assert.equal(trip.countsAsIncome, true);
    assert.equal(trip.hasPending, true);
    assert.equal(trip.pendingPayoutCents, 1495);
    assert.equal(parsed.value.reviewItems.some((item) => item.detail.reason === "cancelled_without_charges"), true);
  });

  test("a cancelled booking with a negative charge net keeps pending income and is reviewed", () => {
    const bookings = [
      "Booking ID,Status,Rental ID,Vehicle Internal ID,Start,End,Start Time,End Time,Subtotal",
      "17572380,Owner Cancelled,586460,,2026-12-20,2026-12-21,36000,36000,50.00",
    ].join("\n");
    const transactions = [
      "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit",
      "2026-12-20,0001-01-01,#17572380 - Test Guest,Full Reservation Charge,$50.00,$1.50,$0.00,$48.50,$0.00",
      "2026-12-20,0001-01-01,#17572380 - Test Guest,Refund,($80.00),$0.00,$0.00,$0.00,$0.00",
    ].join("\n");
    const parsed = wheelbaseMapper.parse({
      reservations: { filename: "r.csv", text: bookings, bytes: bookings.length },
      transactions: { filename: "t.csv", text: transactions, bytes: transactions.length },
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const trip = parsed.value.trips[0];
    // Charge credit 48.50 is still pending; a negative net is not a full reversal.
    assert.equal(trip.payoutCents, 4850);
    assert.equal(trip.countsAsIncome, true);
    assert.equal(trip.hasPending, true);
    assert.equal(trip.pendingPayoutCents, 4850);
    assert.equal(parsed.value.reviewItems.some((item) => item.detail.reason === "cancelled_negative_net"), true);
  });

  test("an unparseable charge Amount is a review item", () => {
    const bookings = [
      "Booking ID,Status,Vehicle Internal ID,Start,End,Start Time,End Time,Subtotal",
      "91000009,Returned,TEST001,2026-11-01,2026-11-02,0,0,10.00",
    ].join("\n");
    const transactions = [
      "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit",
      "2026-11-01,2026-11-02,#91000009 - Test Guest,Full Reservation Charge,abc,$1.00,$0.00,$19.00,$0.00",
    ].join("\n");
    const parsed = wheelbaseMapper.parse({
      reservations: { filename: "r.csv", text: bookings, bytes: bookings.length },
      transactions: { filename: "t.csv", text: transactions, bytes: transactions.length },
    });
    if (!parsed.ok) throw new Error(parsed.error);
    assert.equal(parsed.value.trips[0].payoutCents, 1900);
    assert.equal(parsed.value.trips[0].countsAsIncome, false);
    assert.equal(parsed.value.reviewItems.some((item) => item.detail.reason === "unparsed_charge_amount"), true);
  });

  test("commit stores a blank-plate Rental ID only when no mapping exists, and never overwrites", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    await db
      .prepare(
        `INSERT INTO cars (id, owner_id, year, make, model, color, license_plate, vin)
         VALUES (11, 1, 2015, 'Kia', 'Optima', 'Blue', 'TEST011', '1TSTCAR0000000011')`
      )
      .bind()
      .run();
    await db
      .prepare(
        `INSERT INTO cars (id, owner_id, year, make, model, color, license_plate, vin)
         VALUES (12, 1, 2014, 'Kia', 'Soul', 'Silver', 'TEST012', '1TSTCAR0000000012')`
      )
      .bind()
      .run();
    const form = new FormData();
    form.set("reservations", csvFile("booking-export.csv", fixture("wheelbase_cancelled_full_refund_bookings.csv")));
    form.set(
      "transactions",
      csvFile("transactions-export.csv", fixture("wheelbase_cancelled_full_refund_transactions.csv"))
    );
    const uploaded = await uploadImport(env, form);
    assert.equal(uploaded.status, 201, uploaded.text);
    const payload = uploaded.data as { import: { id: number }; rows: { carId: number | null }[] };
    assert.equal(payload.rows[0].carId, 11);
    await db
      .prepare(
        `INSERT INTO car_platform_ids (car_id, platform, external_vehicle_id, created_by)
         VALUES (12, 'wheelbase', '586460', 1)`
      )
      .bind()
      .run();
    const committed = await call(env, "POST", `/api/portal/admin/imports/${payload.import.id}/commit`);
    assert.equal(committed.status, 200, committed.text);
    const stored = await db
      .prepare(`SELECT car_id FROM car_platform_ids WHERE platform = 'wheelbase' AND external_vehicle_id = '586460'`)
      .bind()
      .first<{ car_id: number }>();
    assert.equal(Number(stored?.car_id), 12);
    const trip = await db
      .prepare(`SELECT COUNT(*) AS n FROM trips WHERE platform = 'wheelbase' AND external_trip_id = '17572377'`)
      .bind()
      .first<{ n: number }>();
    assert.equal(Number(trip?.n), 0);
    const conflict = await db
      .prepare(`SELECT detail FROM import_review_items WHERE import_id = ? AND detail LIKE '%rental_id_mapping_conflict%'`)
      .bind(payload.import.id)
      .first<{ detail: string }>();
    assert.ok(conflict);
  });

  test("commit leaves an existing trip untouched when a cancelled booking has no charge lines", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    await db
      .prepare(
        `INSERT INTO cars (id, owner_id, year, make, model, color, license_plate, vin)
         VALUES (11, 1, 2015, 'Kia', 'Optima', 'Blue', 'TEST011', '1TSTCAR0000000011')`
      )
      .bind()
      .run();
    await db.prepare(`UPDATE cars SET ledger_start_date = '2000-01-01' WHERE id = 11`).bind().run();
    await db
      .prepare(
        `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, gross_cents, platform_fees_cents, payout_cents, tax_cents, pending_payout_cents, has_pending)
         VALUES (11, 'wheelbase', '17572379', '2026-12-20', '2026-12-21', 'Owner Cancelled', 1, 0, 0, 1495, 0, 1495, 1)`
      )
      .bind()
      .run();
    const reservations = [
      "Booking ID,Status,Rental ID,Vehicle Internal ID,Start,End,Start Time,End Time,Subtotal",
      "17572379,Owner Cancelled,586460,,2026-12-20,2026-12-21,36000,36000,0.00",
    ].join("\n");
    const transactions = [
      "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit",
      "2026-12-20,0001-01-01,#17572379 - Test Guest,Owner Refund,$20.00,$0.00,$0.00,$0.00,$0.00",
    ].join("\n");
    const form = new FormData();
    form.set("reservations", csvFile("booking-export.csv", reservations));
    form.set("transactions", csvFile("transactions-export.csv", transactions));
    const uploaded = await uploadImport(env, form);
    assert.equal(uploaded.status, 201, uploaded.text);
    const importId = (uploaded.data as { import: { id: number } }).import.id;
    const committed = await call(env, "POST", `/api/portal/admin/imports/${importId}/commit`);
    assert.equal(committed.status, 200, committed.text);
    const trip = await db
      .prepare(
        `SELECT payout_cents, counts_as_income, pending_payout_cents, has_pending FROM trips WHERE external_trip_id = '17572379'`
      )
      .bind()
      .first<{ payout_cents: number; counts_as_income: number; pending_payout_cents: number; has_pending: number }>();
    assert.deepEqual(
      {
        payout: Number(trip?.payout_cents),
        income: Number(trip?.counts_as_income),
        pending: Number(trip?.pending_payout_cents),
        hasPending: Number(trip?.has_pending),
      },
      { payout: 1495, income: 1, pending: 1495, hasPending: 1 }
    );
  });

  test("commit leaves an existing trip untouched when a cancelled charge Amount is unparsed", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    await db
      .prepare(
        `INSERT INTO cars (id, owner_id, year, make, model, color, license_plate, vin)
         VALUES (11, 1, 2015, 'Kia', 'Optima', 'Blue', 'TEST011', '1TSTCAR0000000011')`
      )
      .bind()
      .run();
    await db
      .prepare(
        `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, gross_cents, platform_fees_cents, payout_cents, tax_cents, pending_payout_cents, has_pending)
         VALUES (11, 'wheelbase', '17572381', '2026-12-20', '2026-12-21', 'Owner Cancelled', 1, 5000, 0, 4800, 0, 0, 0)`
      )
      .bind()
      .run();
    const reservations = [
      "Booking ID,Status,Rental ID,Vehicle Internal ID,Start,End,Start Time,End Time,Subtotal",
      "17572381,Owner Cancelled,586460,,2026-12-20,2026-12-21,36000,36000,50.00",
    ].join("\n");
    const transactions = [
      "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit",
      "2026-12-20,2026-12-21,#17572381 - Test Guest,Full Reservation Charge,abc,$1.50,$0.00,$48.50,$0.00",
    ].join("\n");
    const parsed = wheelbaseMapper.parse({
      reservations: { filename: "r.csv", text: reservations, bytes: reservations.length },
      transactions: { filename: "t.csv", text: transactions, bytes: transactions.length },
    });
    if (!parsed.ok) throw new Error(parsed.error);
    assert.equal(parsed.value.trips[0].countsAsIncome, false);
    assert.equal(parsed.value.reviewItems.some((item) => item.detail.reason === "unparsed_charge_amount"), true);

    const form = new FormData();
    form.set("reservations", csvFile("booking-export.csv", reservations));
    form.set("transactions", csvFile("transactions-export.csv", transactions));
    const uploaded = await uploadImport(env, form);
    assert.equal(uploaded.status, 201, uploaded.text);
    const importId = (uploaded.data as { import: { id: number } }).import.id;
    const committed = await call(env, "POST", `/api/portal/admin/imports/${importId}/commit`);
    assert.equal(committed.status, 200, committed.text);
    const trip = await db
      .prepare(`SELECT payout_cents, counts_as_income FROM trips WHERE external_trip_id = '17572381'`)
      .bind()
      .first<{ payout_cents: number; counts_as_income: number }>();
    assert.equal(Number(trip?.payout_cents), 4800);
    assert.equal(Number(trip?.counts_as_income), 1);
  });

  test("a stored Rental ID that disagrees with fleet data is parked and the trip is not committed", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    await db
      .prepare(
        `INSERT INTO cars (id, owner_id, year, make, model, color, license_plate, vin)
         VALUES (11, 1, 2015, 'Kia', 'Optima', 'Blue', 'TEST011', '1TSTCAR0000000011')`
      )
      .bind()
      .run();
    await db
      .prepare(
        `INSERT INTO cars (id, owner_id, year, make, model, color, license_plate, vin)
         VALUES (12, 1, 2014, 'Kia', 'Soul', 'Silver', 'TEST012', '1TSTCAR0000000012')`
      )
      .bind()
      .run();
    await db
      .prepare(
        `INSERT INTO car_platform_ids (car_id, platform, external_vehicle_id, created_by)
         VALUES (12, 'wheelbase', '586460', 1)`
      )
      .bind()
      .run();
    const form = new FormData();
    form.set("reservations", csvFile("booking-export.csv", fixture("wheelbase_cancelled_full_refund_bookings.csv")));
    form.set(
      "transactions",
      csvFile("transactions-export.csv", fixture("wheelbase_cancelled_full_refund_transactions.csv"))
    );
    const uploaded = await uploadImport(env, form);
    assert.equal(uploaded.status, 201, uploaded.text);
    const payload = uploaded.data as {
      import: { id: number };
      rows: { matchStatus: string; carId: number | null; error: string | null }[];
      reviewItems: { detail: Record<string, string> }[];
    };
    assert.equal(payload.rows[0].matchStatus, "unmatched");
    assert.equal(payload.rows[0].carId, null);
    assert.equal(payload.rows[0].error, "rental_id_mapping_conflict");
    assert.equal(payload.reviewItems.some((item) => item.detail.reason === "rental_id_mapping_conflict"), true);
    const committed = await call(env, "POST", `/api/portal/admin/imports/${payload.import.id}/commit`);
    assert.equal(committed.status, 200, committed.text);
    const trip = await db
      .prepare(`SELECT COUNT(*) AS n FROM trips WHERE platform = 'wheelbase' AND external_trip_id = '17572377'`)
      .bind()
      .first<{ n: number }>();
    assert.equal(Number(trip?.n), 0);
    const stored = await db
      .prepare(`SELECT car_id FROM car_platform_ids WHERE platform = 'wheelbase' AND external_vehicle_id = '586460'`)
      .bind()
      .first<{ car_id: number }>();
    assert.equal(Number(stored?.car_id), 12);
  });

  test("a Returned booking with an unparsed charge Amount is not income and does not overwrite the trip", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    await db
      .prepare(
        `INSERT INTO cars (id, owner_id, year, make, model, color, license_plate, vin)
         VALUES (1, 1, 2020, 'Test', 'Car', 'White', 'TEST001', '1TSTCAR0000000001')`
      )
      .bind()
      .run();
    await db
      .prepare(
        `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, gross_cents, platform_fees_cents, payout_cents, tax_cents, pending_payout_cents, has_pending)
         VALUES (1, 'wheelbase', '91000009', '2026-11-01', '2026-11-02', 'Returned', 1, 1000, 0, 900, 0, 0, 0)`
      )
      .bind()
      .run();
    const reservations = [
      "Booking ID,Status,Vehicle Internal ID,Start,End,Start Time,End Time,Subtotal",
      "91000009,Returned,TEST001,2026-11-01,2026-11-02,0,0,10.00",
    ].join("\n");
    const transactions = [
      "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit",
      "2026-11-01,2026-11-02,#91000009 - Test Guest,Full Reservation Charge,abc,$1.00,$0.00,$19.00,$0.00",
    ].join("\n");
    const parsed = wheelbaseMapper.parse({
      reservations: { filename: "r.csv", text: reservations, bytes: reservations.length },
      transactions: { filename: "t.csv", text: transactions, bytes: transactions.length },
    });
    if (!parsed.ok) throw new Error(parsed.error);
    assert.equal(parsed.value.trips[0].countsAsIncome, false);
    assert.equal(parsed.value.reviewItems.some((item) => item.detail.reason === "unparsed_charge_amount"), true);

    const form = new FormData();
    form.set("reservations", csvFile("booking-export.csv", reservations));
    form.set("transactions", csvFile("transactions-export.csv", transactions));
    const uploaded = await uploadImport(env, form);
    assert.equal(uploaded.status, 201, uploaded.text);
    const importId = (uploaded.data as { import: { id: number } }).import.id;
    const committed = await call(env, "POST", `/api/portal/admin/imports/${importId}/commit`);
    assert.equal(committed.status, 200, committed.text);
    const trip = await db
      .prepare(`SELECT payout_cents, counts_as_income FROM trips WHERE external_trip_id = '91000009'`)
      .bind()
      .first<{ payout_cents: number; counts_as_income: number }>();
    assert.equal(Number(trip?.payout_cents), 900);
    assert.equal(Number(trip?.counts_as_income), 1);
  });

  test("a cancelled booking with one unparsed charge Credit and one valid charge is not committed", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    await db
      .prepare(
        `INSERT INTO cars (id, owner_id, year, make, model, color, license_plate, vin)
         VALUES (11, 1, 2015, 'Kia', 'Optima', 'Blue', 'TEST011', '1TSTCAR0000000011')`
      )
      .bind()
      .run();
    await db
      .prepare(
        `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, gross_cents, platform_fees_cents, payout_cents, tax_cents, pending_payout_cents, has_pending)
         VALUES (11, 'wheelbase', '17572382', '2026-12-20', '2026-12-21', 'Owner Cancelled', 1, 5000, 0, 4800, 0, 0, 0)`
      )
      .bind()
      .run();
    const reservations = [
      "Booking ID,Status,Rental ID,Vehicle Internal ID,Start,End,Start Time,End Time,Subtotal",
      "17572382,Owner Cancelled,586460,,2026-12-20,2026-12-21,36000,36000,20.00",
    ].join("\n");
    const transactions = [
      "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit",
      "2026-12-20,2026-12-21,#17572382 - Test Guest,Full Reservation Charge,$10.00,$0.00,$0.00,abc,$0.00",
      "2026-12-20,2026-12-21,#17572382 - Test Guest,Remainder Charge,$10.00,$0.00,$0.00,$10.00,$0.00",
    ].join("\n");
    const parsed = wheelbaseMapper.parse({
      reservations: { filename: "r.csv", text: reservations, bytes: reservations.length },
      transactions: { filename: "t.csv", text: transactions, bytes: transactions.length },
    });
    if (!parsed.ok) throw new Error(parsed.error);
    assert.equal(parsed.value.trips[0].countsAsIncome, false);
    assert.equal(parsed.value.reviewItems.some((item) => item.detail.reason === "unparsed_charge"), true);

    const form = new FormData();
    form.set("reservations", csvFile("booking-export.csv", reservations));
    form.set("transactions", csvFile("transactions-export.csv", transactions));
    const uploaded = await uploadImport(env, form);
    assert.equal(uploaded.status, 201, uploaded.text);
    const importId = (uploaded.data as { import: { id: number } }).import.id;
    const committed = await call(env, "POST", `/api/portal/admin/imports/${importId}/commit`);
    assert.equal(committed.status, 200, committed.text);
    const trip = await db
      .prepare(`SELECT payout_cents, counts_as_income FROM trips WHERE external_trip_id = '17572382'`)
      .bind()
      .first<{ payout_cents: number; counts_as_income: number }>();
    assert.equal(Number(trip?.payout_cents), 4800);
    assert.equal(Number(trip?.counts_as_income), 1);
  });

  test("a cancelled net-zero booking with no matching clawback keeps pending income and is reviewed", () => {
    const bookings = [
      "Booking ID,Status,Vehicle Internal ID,Start,End,Start Time,End Time,Subtotal",
      "91000020,Owner Cancelled,TEST001,2026-12-20,2026-12-21,36000,36000,100.00",
    ].join("\n");
    const transactions = [
      "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit",
      "2026-12-20,0001-01-01,#91000020 - Test Guest,Full Reservation Charge,$100.00,$10.00,$0.00,$90.00,$0.00",
      "2026-12-20,0001-01-01,#91000020 - Test Guest,Refund,($100.00),$0.00,$0.00,$0.00,$0.00",
    ].join("\n");
    const parsed = wheelbaseMapper.parse({
      reservations: { filename: "r.csv", text: bookings, bytes: bookings.length },
      transactions: { filename: "t.csv", text: transactions, bytes: transactions.length },
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const trip = parsed.value.trips[0];
    assert.equal(trip.payoutCents, 9000);
    assert.equal(trip.countsAsIncome, true);
    assert.equal(trip.hasPending, true);
    assert.equal(trip.pendingPayoutCents, 9000);
    assert.equal(parsed.value.reviewItems.some((item) => item.detail.reason === "cancelled_clawback_mismatch"), true);
  });

  test("booking 17284424 raises a review item when the clawback does not equal the credited payout", () => {
    const bookings = readFileSync(
      new URL("./fixtures/wheelbase_owner_refund_bookings_20261220.csv", import.meta.url),
      "utf8"
    );
    const transactions = readFileSync(
      new URL("./fixtures/wheelbase_owner_refund_transactions_20261220.csv", import.meta.url),
      "utf8"
    );
    const parsed = wheelbaseMapper.parse({
      reservations: { filename: "booking-export.csv", text: bookings, bytes: bookings.length },
      transactions: { filename: "transactions-export.csv", text: transactions, bytes: transactions.length },
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const trip = parsed.value.trips.find((item) => item.externalTripId === "17284424");
    assert.equal(trip?.payoutCents, -72);
    assert.equal(
      parsed.value.reviewItems.some(
        (item) => item.externalTripId === "17284424" && item.detail.reason === "cancelled_clawback_mismatch"
      ),
      true
    );
  });

  test("an Owner Refund payout on booking 17572377 is not a full reversal", () => {
    const bookings = fixture("wheelbase_cancelled_full_refund_bookings.csv");
    const transactions = [
      fixture("wheelbase_cancelled_full_refund_transactions.csv").trimEnd(),
      "2026-12-21,0001-01-01,#17572377 - Test Guest,Owner Refund,$14.95,$0.00,$0.00,$0.00,$0.00",
    ].join("\n");
    const parsed = wheelbaseMapper.parse({
      reservations: { filename: "booking-export.csv", text: bookings, bytes: bookings.length },
      transactions: { filename: "transactions-export.csv", text: transactions, bytes: transactions.length },
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const trip = parsed.value.trips[0];
    assert.equal(trip.payoutCents, 1495);
    assert.equal(trip.hasPending, true);
    assert.equal(trip.pendingPayoutCents, 1495);
    assert.equal(parsed.value.reviewItems.some((item) => item.detail.reason === "cancelled_clawback_mismatch"), true);
  });

  test("a full-reversal candidate stays unmatched when a Refund row moves money", () => {
    const bookings = fixture("wheelbase_cancelled_full_refund_bookings.csv");
    const transactions = fixture("wheelbase_cancelled_full_refund_transactions.csv").replace(
      "Refund,($87.64),$0.00,$0.00,$0.00,$0.00",
      "Refund,($87.64),$0.00,$0.00,$1.00,$0.00"
    );
    const parsed = wheelbaseMapper.parse({
      reservations: { filename: "booking-export.csv", text: bookings, bytes: bookings.length },
      transactions: { filename: "transactions-export.csv", text: transactions, bytes: transactions.length },
    });
    if (!parsed.ok) throw new Error(parsed.error);
    assert.equal(parsed.value.reviewItems.some((item) => item.detail.reason === "cancelled_clawback_mismatch"), true);
    assert.equal(parsed.value.trips[0].hasPending, true);
  });

  test("a clawback on a cancelled booking with a $0 charge and no refund is reviewed", () => {
    const bookings = [
      "Booking ID,Status,Vehicle Internal ID,Start,End,Start Time,End Time,Subtotal",
      "91000021,Owner Cancelled,TEST001,2026-12-20,2026-12-21,36000,36000,0.00",
    ].join("\n");
    const transactions = [
      "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit",
      "2026-12-20,2026-12-21,#91000021 - Test Guest,Full Reservation Charge,$0.00,$0.00,$0.00,$0.00,$0.00",
      "2026-12-20,2026-12-21,#91000021 - Test Guest,Reversal,($10.00),$0.00,$0.00,$0.00,$10.00",
    ].join("\n");
    const parsed = wheelbaseMapper.parse({
      reservations: { filename: "r.csv", text: bookings, bytes: bookings.length },
      transactions: { filename: "t.csv", text: transactions, bytes: transactions.length },
    });
    if (!parsed.ok) throw new Error(parsed.error);
    assert.equal(parsed.value.trips[0].payoutCents, 0);
    assert.equal(
      parsed.value.reviewItems.some(
        (item) => item.detail.reason === "cancelled_clawback_mismatch" || item.detail.reason === "reversal_without_refund"
      ),
      true
    );
    assert.notEqual(parsed.value.reviewItems.length, 0);
  });

  test("a cancelled pair is reviewed when the clawback equals the net refund but the fees differ", () => {
    const bookings = [
      "Booking ID,Status,Vehicle Internal ID,Start,End,Start Time,End Time,Subtotal",
      "91000022,Owner Cancelled,TEST001,2026-12-20,2026-12-21,36000,36000,120.00",
    ].join("\n");
    const transactions = [
      "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit",
      "2026-12-20,2026-12-21,#91000022 - Test Guest,Full Reservation Charge,$120.00,$3.00,$0.00,$117.00,$0.00",
      "2026-12-20,2026-12-21,#91000022 - Test Guest,Refund,($100.00),($3.00),$0.00,$0.00,$0.00",
      "2026-12-20,2026-12-21,#91000022 - Test Guest,Reversal,($100.00),($1.00),$0.00,$0.00,$99.00",
    ].join("\n");
    const parsed = wheelbaseMapper.parse({
      reservations: { filename: "r.csv", text: bookings, bytes: bookings.length },
      transactions: { filename: "t.csv", text: transactions, bytes: transactions.length },
    });
    if (!parsed.ok) throw new Error(parsed.error);
    assert.equal(parsed.value.trips[0].payoutCents, 11700);
    assert.deepEqual(
      parsed.value.reviewItems.filter((item) => item.detail.reason === "refund_reversal_mismatch").map((item) => item.typeRaw),
      ["Refund", "Reversal"]
    );
  });

  for (const scenario of [
    {
      name: "a cancelled booking with a $90 credit and two $90 clawbacks is parked and commit writes nothing",
      id: "91000023",
      storedPayout: 9000,
      storedIncome: 1,
      lines: [
        "2026-12-20,0001-01-01,#91000023 - Test Guest,Full Reservation Charge,$100.00,$0.00,$0.00,$90.00,$0.00",
        "2026-12-20,0001-01-01,#91000023 - Test Guest,Refund,($100.00),$0.00,$0.00,$0.00,$0.00",
        "2026-12-20,0001-01-01,#91000023 - Test Guest,Reversal,($100.00),$0.00,$0.00,$0.00,$90.00",
        "2026-12-20,0001-01-01,#91000023 - Test Guest,Withdrawal,($100.00),$0.00,$0.00,$0.00,$90.00",
      ],
    },
    {
      name: "booking 17284424 with a clawback mismatch is parked and keeps its stored -$0.72",
      id: "17284424",
      storedPayout: -72,
      storedIncome: 0,
      lines: [
        "2026-12-04,2026-12-07,#17284424 - Test Guest,Full Reservation Charge,$81.25,$2.40,$0.00,$54.47,$0.00",
        "2026-12-04,2026-12-04,#17284424 - Test Guest,Refund,($56.87),($1.68),$0.00,$0.00,$0.00",
        "2026-12-04,2026-12-07,#17284424 - Test Guest,Withdrawal,($56.87),($1.68),$0.00,$0.00,$55.19",
        "2026-12-04,0001-01-01,#17284424 - Test Guest,Refund,($24.38),$0.00,$0.00,$0.00,$0.00",
      ],
    },
  ]) {
    for (const existing of [true, false]) {
      test(existing ? scenario.name : scenario.name + " (no stored trip)", async () => {
        const env = devEnv(PANAMERICA);
        const db = requireDb(env);
        await db
          .prepare(
            `INSERT INTO cars (id, owner_id, year, make, model, color, license_plate, vin)
             VALUES (11, 1, 2015, 'Kia', 'Optima', 'Blue', 'TEST011', '1TSTCAR0000000011')`
          )
          .bind()
          .run();
        await db.prepare(`UPDATE cars SET ledger_start_date = '2000-01-01' WHERE id = 11`).bind().run();
        if (existing) {
          await db
            .prepare(
              `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income, gross_cents, platform_fees_cents, payout_cents, tax_cents, pending_payout_cents, has_pending)
               VALUES (11, 'wheelbase', ?, '2026-12-03', '2026-12-04', 'Owner Cancelled', ?, 10000, 0, ?, 0, 0, 0)`
            )
            .bind(scenario.id, scenario.storedIncome, scenario.storedPayout)
            .run();
          await db
            .prepare(
              `INSERT INTO wheelbase_payments (platform, booking_id, fingerprint, type_raw, txn_date, deposit_date, payout_cents)
               VALUES ('wheelbase', ?, ?, 'Full Reservation Charge', '2026-12-04', '2026-12-07', ?)`
            )
            .bind(scenario.id, "stored-" + scenario.id, scenario.storedPayout)
            .run();
        }
        const snapshot = async () => ({
          trips: (
            await db
              .prepare(`SELECT * FROM trips WHERE platform = 'wheelbase' AND external_trip_id = ?`)
              .bind(scenario.id)
              .all<Record<string, unknown>>()
          ).results.map((row) => ({ ...row })),
          payments: (
            await db
              .prepare(`SELECT * FROM wheelbase_payments WHERE booking_id = ? ORDER BY id`)
              .bind(scenario.id)
              .all<Record<string, unknown>>()
          ).results.map((row) => ({ ...row })),
        });
        const before = await snapshot();
        if (existing) {
          assert.equal(before.trips.length, 1);
          assert.equal(Number(before.trips[0].payout_cents), scenario.storedPayout);
          assert.equal(before.payments.length, 1);
        }

        const reservations = [
          "Booking ID,Status,Rental ID,Vehicle Internal ID,Start,End,Start Time,End Time,Subtotal",
          scenario.id + ",Owner Cancelled,586460,,2026-12-03,2026-12-04,36000,36000,90.00",
          "91000024,Returned,586460,,2026-12-05,2026-12-06,36000,36000,50.00",
        ].join("\n");
        const transactions = [
          "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit",
          ...scenario.lines,
          "2026-12-05,2026-12-06,#91000024 - Test Guest,Full Reservation Charge,$50.00,$0.00,$0.00,$50.00,$0.00",
        ].join("\n");
        const form = new FormData();
        form.set("reservations", csvFile("booking-export.csv", reservations));
        form.set("transactions", csvFile("transactions-export.csv", transactions));
        const uploaded = await uploadImport(env, form);
        assert.equal(uploaded.status, 201, uploaded.text);
        const data = uploaded.data as {
          import: { id: number };
          reviewItems: { externalTripId: string | null; detail: Record<string, string> }[];
        };
        const mismatch = (items: typeof data.reviewItems) =>
          items.some((item) => item.externalTripId === scenario.id && item.detail.reason === "cancelled_clawback_mismatch");
        assert.equal(mismatch(data.reviewItems), true);

        const committed = await call(env, "POST", `/api/portal/admin/imports/${data.import.id}/commit`);
        assert.equal(committed.status, 200, committed.text);
        assert.deepEqual(await snapshot(), before);

        const review = await db
          .prepare(`SELECT detail FROM import_review_items WHERE import_id = ? AND external_trip_id = ?`)
          .bind(data.import.id, scenario.id)
          .all<{ detail: string }>();
        assert.equal(
          review.results.some((item) => (JSON.parse(item.detail) as { reason?: string }).reason === "cancelled_clawback_mismatch"),
          true
        );
        const other = await db
          .prepare(`SELECT payout_cents FROM trips WHERE platform = 'wheelbase' AND external_trip_id = '91000024'`)
          .bind()
          .first<{ payout_cents: number }>();
        assert.equal(Number(other?.payout_cents), 5000);
      });
    }
  }
});
