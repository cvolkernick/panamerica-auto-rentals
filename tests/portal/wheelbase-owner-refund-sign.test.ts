import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { ownerRefundMovement, wheelbaseMapper } from "../../lib/portal/import/wheelbase";
import { call, csvFile, devEnv, PANAMERICA, requireDb, uploadImport } from "./support";

// The 2026-12-20 Wheelbase exports, with guest names replaced by "Test Guest" and plates made up.
const BOOKINGS = readFileSync(new URL("./fixtures/wheelbase_owner_refund_bookings_20261220.csv", import.meta.url), "utf8");
const TRANSACTIONS = readFileSync(
  new URL("./fixtures/wheelbase_owner_refund_transactions_20261220.csv", import.meta.url),
  "utf8"
);

function parseExport() {
  const parsed = wheelbaseMapper.parse({
    reservations: { filename: "booking-export.csv", text: BOOKINGS, bytes: BOOKINGS.length },
    transactions: { filename: "transactions-export.csv", text: TRANSACTIONS, bytes: TRANSACTIONS.length },
  });
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

function tripOf(id: string) {
  const trip = parseExport().trips.find((t) => t.externalTripId === id);
  assert.ok(trip, id);
  return trip!;
}

describe("Wheelbase Owner Refund sign (2026-12-20 export)", () => {
  test("a positive Owner Refund with no Credit, Debit or fees is a payout to the owner", () => {
    assert.deepEqual(ownerRefundMovement(25434, 0, 0, 0, 0), { credit: 25434, debit: 0, ccFee: 0, wheelbaseFee: 0 });
    assert.deepEqual(ownerRefundMovement(1495, 0, 0, 0, 0), { credit: 1495, debit: 0, ccFee: 0, wheelbaseFee: 0 });
  });

  test("other Owner Refund shapes are still taken out of the payout", () => {
    assert.equal(ownerRefundMovement(-10000, 0, 0, -300, 0).debit, 9700);
    assert.equal(ownerRefundMovement(10000, 0, 0, 300, 0).debit, 9700);
    assert.equal(ownerRefundMovement(10000, 9700, 0, 0, 0).debit, 9700);
    assert.equal(ownerRefundMovement(-10000, 0, 9700, 0, 0).debit, 9700);
  });

  test("#17348337 nets +$187.58, not -$321.10", () => {
    const trip = tripOf("17348337");
    // 161.81 + 69.16 - 1.00 - 296.73 + 254.34 = 187.58
    assert.equal(trip.payoutCents, 18758);
    assert.equal(
      parseExport().reviewItems.every((item) => item.externalTripId === "17284424"),
      true
    );
    const ownerRefund = trip.payments?.find((p) => p.typeRaw === "Owner Refund");
    assert.equal(ownerRefund?.payoutCents, 25434);
    assert.equal(ownerRefund?.depositDate, "2026-12-17");
    assert.equal(trip.payments!.reduce((sum, p) => sum + p.payoutCents, 0), trip.payoutCents);
  });

  test("#17204557 Owner Refund $14.95 is added (bank deposit +$14.95 on 2026-12-01)", () => {
    const trip = tripOf("17204557");
    // Old rule stored 780.08 (subtracted 14.95). Adding it instead moves the payout by 29.90.
    assert.equal(trip.payoutCents, 78008 + 2 * 1495);
    assert.equal(trip.pendingPayoutCents, -598);
    assert.equal(trip.payments?.find((p) => p.typeRaw === "Owner Refund")?.payoutCents, 1495);
  });

  test("cancelled #17284424 has no Owner Refund and stays -$0.72", () => {
    const trip = tripOf("17284424");
    // Full Reservation Charge 54.47, Refund + Withdrawal clawback 55.19, renter-side Refund 24.38 = 0.
    assert.equal(trip.payoutCents, -72);
    assert.equal(trip.countsAsIncome, false);
    assert.equal(trip.payments?.some((p) => p.typeRaw === "Owner Refund"), false);
    assert.equal(
      parseExport().reviewItems.some(
        (item) => item.externalTripId === "17284424" && item.detail.reason === "cancelled_clawback_mismatch"
      ),
      true
    );
  });

  test("Refund + Reversal on #17052800 and trips without Owner Refund are unchanged", () => {
    assert.equal(tripOf("17052800").payoutCents, 58555);
    assert.equal(tripOf("16893560").payoutCents, 31468);
    assert.equal(tripOf("17440594").payoutCents, 32063);
  });

  test("re-importing corrects an Owner Refund payment stored with the old negative sign", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    for (const [plate, vin] of [["TEST111", "1TSTCAR0000000111"], ["TEST112", "1TSTCAR0000000112"]]) {
      const created = await call(env, "POST", "/api/portal/admin/cars", {
        ownerId: 1, year: 2022, make: "Testmake", model: "Rio", color: "White", licensePlate: plate, vin,
      });
      assert.equal(created.status, 201, created.text);
    }
    async function importAndCommit() {
      const form = new FormData();
      form.set("reservations", csvFile("booking-export.csv", BOOKINGS));
      form.set("transactions", csvFile("transactions-export.csv", TRANSACTIONS));
      const uploaded = await uploadImport(env, form);
      assert.equal(uploaded.status, 201, uploaded.text);
      const id = (uploaded.data as { import: { id: number } }).import.id;
      const committed = await call(env, "POST", "/api/portal/admin/imports/" + id + "/commit");
      assert.equal(committed.status, 200, committed.text);
    }
    await importAndCommit();
    // Simulate rows stored by the old rule.
    await db.prepare("UPDATE wheelbase_payments SET payout_cents = -payout_cents WHERE type_raw = 'Owner Refund'").bind().run();
    await importAndCommit();
    const rows = (
      await db
        .prepare("SELECT booking_id, payout_cents FROM wheelbase_payments WHERE type_raw = 'Owner Refund' ORDER BY booking_id")
        .bind()
        .all<{ booking_id: string; payout_cents: number }>()
    ).results.map((r) => [r.booking_id, Number(r.payout_cents)]);
    assert.deepEqual(rows, [["17204557", 1495], ["17348337", 25434]]);
    const trip = await db
      .prepare("SELECT payout_cents FROM trips WHERE platform = 'wheelbase' AND external_trip_id = '17348337'")
      .bind()
      .first<{ payout_cents: number }>();
    assert.equal(Number(trip?.payout_cents), 18758);
  });
});
