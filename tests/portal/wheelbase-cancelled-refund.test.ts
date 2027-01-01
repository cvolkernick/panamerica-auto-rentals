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

  test("blank Vehicle Internal ID maps Rental ID 586460 to car 11 when that mapping exists", async () => {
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
        `INSERT INTO car_platform_ids (car_id, platform, external_vehicle_id, created_by)
         VALUES (11, 'wheelbase', '586460', 1)`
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
});
