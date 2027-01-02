import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { extrasOf, ownerIncomeOf, passThroughOf, passThroughTaxCents } from "../../lib/portal/reimbursements";
import { reconcileTrip } from "../../lib/portal/reconcile";
import { call, csvFile, devEnv, PANAMERICA, requireDb, uploadImport } from "./support";

// Production amounts for Wheelbase booking 17348337 (trip 236, car 4, Dec 11-16 2026).
// Guest names are not used. Other fixture trips come from the 2026-12-20 Wheelbase export.
const BOOKINGS = readFileSync(new URL("./fixtures/wheelbase_owner_refund_bookings_20261220.csv", import.meta.url), "utf8");
const TRANSACTIONS = readFileSync(
  new URL("./fixtures/wheelbase_owner_refund_transactions_20261220.csv", import.meta.url),
  "utf8"
);

const PARTIAL = {
  platform: "wheelbase",
  payout_cents: 18758,
  tax_cents: 5981,
  extras_cents: 12777,
  gross_cents: 73195,
  delivery_cents: 0,
  reimbursement_cents: 0,
};

async function setupCar(plate: string, vin: string) {
  const env = devEnv(PANAMERICA);
  const created = await call(env, "POST", "/api/portal/admin/cars", {
    ownerId: 1, year: 2022, make: "Testmake", model: "Rio", color: "White", licensePlate: plate, vin,
  });
  assert.equal(created.status, 201, created.text);
  return { env, carId: (created.data?.car as { id: number }).id };
}

async function insertTrip(
  env: ReturnType<typeof devEnv>,
  carId: number,
  trip: {
    booking: string;
    start: string;
    end: string;
    payout: number;
    tax: number;
    gross: number;
    extras?: number;
    status?: string;
    income?: number;
  }
) {
  await requireDb(env)
    .prepare(
      `INSERT INTO trips (car_id, platform, external_trip_id, start_date, end_date, status, counts_as_income,
         payout_cents, tax_cents, gross_cents, extras_cents)
       VALUES (?, 'wheelbase', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      carId,
      trip.booking,
      trip.start,
      trip.end,
      trip.status ?? "Returned",
      trip.income ?? 1,
      trip.payout,
      trip.tax,
      trip.gross,
      trip.extras ?? 0
    )
    .run();
}

describe("partial Wheelbase statement income (booking 17348337)", () => {
  test("income 17225, pass-through tax 1533, extras 0; 20% fee is 3445", async () => {
    assert.equal(passThroughTaxCents({ payoutCents: 18758, taxCents: 5981, grossCents: 73195, platform: "wheelbase" }), 1533);
    assert.equal(extrasOf(PARTIAL), 0);
    assert.equal(passThroughOf(PARTIAL), 1533);
    assert.equal(ownerIncomeOf(PARTIAL), 17225);

    const { env, carId } = await setupCar("TEST236", "1TSTCAR0000000236");
    await insertTrip(env, carId, {
      booking: "17348337", start: "2026-12-11", end: "2026-12-16",
      payout: 18758, tax: 5981, gross: 73195, extras: 12777,
    });
    const statement = (await call(env, "GET", "/api/portal/admin/cars/" + carId + "/statement?month=2026-12")).data?.statement as {
      incomeCents: number;
      managementFeeCents: number;
      trips: { externalTripId?: string; incomeCents: number; feeRateBps: number }[];
    };
    const line = statement.trips.find((trip) => trip.externalTripId === "17348337");
    assert.ok(line);
    assert.equal(line!.incomeCents, 17225);
    assert.equal(line!.feeRateBps, 2000);
    assert.equal(statement.incomeCents, 17225);
    assert.equal(statement.managementFeeCents, 3445);

    const owner = (await call(env, "GET", "/api/portal/cars/" + carId + "/statement?month=2026-12")).data?.statement as {
      incomeCents: number;
    };
    assert.equal(owner.incomeCents, 17225);
  });

  test("reconcile does not label the partly paid booking Paid in full", async () => {
    const due = 73195 + 5981 - 18758;
    const short = reconcileTrip(
      {
        endDate: "2026-12-16",
        tripPayoutCents: 18758,
        depositedCents: 18758,
        pendingCount: 0,
        partlyPaid: true,
        renterDueCents: due,
      },
      "2027-01-01"
    );
    assert.notEqual(short.status, "settled");
    assert.notEqual(short.reason, "Paid in full.");
    assert.match(short.reason, /still to come|short/);

    const { env, carId } = await setupCar("TEST237", "1TSTCAR0000000237");
    await insertTrip(env, carId, {
      booking: "17348337", start: "2026-12-11", end: "2026-12-16",
      payout: 18758, tax: 5981, gross: 73195, extras: 12777,
    });
    await requireDb(env)
      .prepare(
        "INSERT INTO wheelbase_payments (booking_id, fingerprint, type_raw, txn_date, deposit_date, payout_cents, trip_days) VALUES (?, ?, 'Full Reservation Charge', ?, ?, ?, 5)"
      )
      .bind("17348337", "fp-17348337", "2026-12-11", "2026-12-14", 18758)
      .run();
    const recon = await call(env, "GET", "/api/portal/admin/wheelbase-reconciliation");
    assert.equal(recon.status, 200, recon.text);
    const row = (recon.data?.rows as { bookingId: string; reconcile: { status: string; reason: string } }[]).find(
      (item) => item.bookingId === "17348337"
    );
    assert.ok(row);
    assert.notEqual(row!.reconcile.status, "settled");
    assert.notEqual(row!.reconcile.reason, "Paid in full.");
    assert.match(row!.reconcile.reason, /still to come|short/);

    const statement = (await call(env, "GET", "/api/portal/admin/cars/" + carId + "/statement?month=2026-12")).data?.statement as {
      trips: { externalTripId?: string; payment?: { reconcile: { status: string; reason: string } } }[];
    };
    const line = statement.trips.find((trip) => trip.externalTripId === "17348337");
    assert.ok(line?.payment);
    assert.notEqual(line!.payment!.reconcile.status, "settled");
    assert.notEqual(line!.payment!.reconcile.reason, "Paid in full.");
  });

  test("a fully paid booking with a collected addon keeps its extras", async () => {
    const paid = {
      platform: "wheelbase",
      payout_cents: 32000,
      tax_cents: 2000,
      extras_cents: 2500,
      gross_cents: 30000,
    };
    assert.equal(extrasOf(paid), 2500);
    assert.equal(ownerIncomeOf(paid), 32000 - 2000 - 2500);

    const { env, carId } = await setupCar("TEST238", "1TSTCAR0000000238");
    await insertTrip(env, carId, {
      booking: "FULLADDON", start: "2026-12-01", end: "2026-12-04",
      payout: 32000, tax: 2000, gross: 30000, extras: 2500,
    });
    const statement = (await call(env, "GET", "/api/portal/admin/cars/" + carId + "/statement?month=2026-12")).data?.statement as {
      incomeCents: number;
    };
    assert.equal(statement.incomeCents, 27500);
  });
});

describe("Wheelbase fixture statement income stays the same for fully paid trips", () => {
  test("every other Wheelbase fixture trip's statement income is unchanged vs payout minus full tax minus extras", async () => {
    const env = devEnv(PANAMERICA);
    for (const [plate, vin] of [["TEST111", "1TSTCAR0000000111"], ["TEST112", "1TSTCAR0000000112"]]) {
      const created = await call(env, "POST", "/api/portal/admin/cars", {
        ownerId: 1, year: 2022, make: "Testmake", model: "Rio", color: "White", licensePlate: plate, vin,
      });
      assert.equal(created.status, 201, created.text);
    }
    const form = new FormData();
    form.set("reservations", csvFile("booking-export.csv", BOOKINGS));
    form.set("transactions", csvFile("transactions-export.csv", TRANSACTIONS));
    const uploaded = await uploadImport(env, form);
    assert.equal(uploaded.status, 201, uploaded.text);
    const id = (uploaded.data as { import: { id: number } }).import.id;
    assert.equal((await call(env, "POST", "/api/portal/admin/imports/" + id + "/commit")).status, 200);

    const cars = (await call(env, "GET", "/api/portal/admin/cars")).data?.cars as { id: number; licensePlate: string }[];
    const incomeByBooking = new Map<string, number>();
    for (const car of cars) {
      for (const month of ["2026-11", "2026-12"]) {
        const statement = (await call(env, "GET", "/api/portal/admin/cars/" + car.id + "/statement?month=" + month)).data?.statement as {
          trips: { externalTripId?: string; incomeCents: number }[];
        };
        for (const trip of statement.trips) {
          if (!trip.externalTripId) continue;
          incomeByBooking.set(trip.externalTripId, (incomeByBooking.get(trip.externalTripId) ?? 0) + trip.incomeCents);
        }
      }
    }

    const rows = (
      await requireDb(env)
        .prepare(
          "SELECT external_trip_id, payout_cents, tax_cents, extras_cents, gross_cents, counts_as_income FROM trips WHERE platform = 'wheelbase'"
        )
        .bind()
        .all<{
          external_trip_id: string;
          payout_cents: number;
          tax_cents: number | null;
          extras_cents: number | null;
          gross_cents: number | null;
          counts_as_income: number;
        }>()
    ).results;

    // Current statement income for the fully paid fixture trips (tax 0, extras 0). Payment-month
    // attribution can differ from trip payout when a fee payment is still pending.
    const unchanged: Record<string, number> = {
      "16893560": 31468,
      "17052800": 58555,
      "17204557": 81596,
    };
    for (const row of rows) {
      if (row.external_trip_id === "17348337") continue;
      if (Number(row.counts_as_income) !== 1) continue;
      if (!(row.external_trip_id in unchanged)) continue;
      assert.equal(Number(row.tax_cents ?? 0), 0, row.external_trip_id);
      assert.equal(Number(row.extras_cents ?? 0), 0, row.external_trip_id);
      assert.ok(Number(row.payout_cents) >= Number(row.gross_cents ?? 0), row.external_trip_id);
      assert.equal(
        incomeByBooking.get(row.external_trip_id) ?? 0,
        unchanged[row.external_trip_id],
        row.external_trip_id + " statement income changed"
      );
    }
    // Fixture 17348337 has no tax or addon columns, so its income stays the collected payout.
    assert.equal(incomeByBooking.get("17348337"), 18758);
  });
});
