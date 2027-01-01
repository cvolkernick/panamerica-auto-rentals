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
    // Charge credits 114.00 + 90.58, then Withdrawal 95.66 and Reversal 127.11.
    assert.equal(trip.payoutCents, 11400 + 9058 - 9566 - 12711);
    assert.equal(trip.countsAsIncome, false);
    assert.equal(trip.hasPending, false);
    assert.equal(trip.pendingPayoutCents, 0);
    assert.deepEqual(value.reviewItems, []);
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
    assert.equal(payload.reviewItems.length, 0);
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

  test("a cancelled booking with a negative charge net is not income, clears pending, and is reviewed", () => {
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
    assert.equal(trip.countsAsIncome, false);
    assert.equal(trip.hasPending, false);
    assert.equal(trip.pendingPayoutCents, 0);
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
    assert.equal(parsed.value.reviewItems[0].detail.reason, "unparsed_charge_amount");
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
    const conflict = await db
      .prepare(`SELECT detail FROM import_review_items WHERE import_id = ? AND detail LIKE '%rental_id_mapping_conflict%'`)
      .bind(payload.import.id)
      .first<{ detail: string }>();
    assert.ok(conflict);
  });
});
