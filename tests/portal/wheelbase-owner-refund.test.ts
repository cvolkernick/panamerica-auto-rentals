import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  isOwnerRefundType,
  ownerRefundMovement,
  wheelbaseMapper,
} from "../../lib/portal/import/wheelbase";
import { call, csvFile, devEnv, PANAMERICA, requireDb, uploadImport } from "./support";

// Synthetic data only. Booking ids, plates, and amounts are made up.
const RESERVATIONS_HEADER = "Booking ID,Status,Vehicle Internal ID,Start,End,Start Time,End Time,Subtotal";
const TRANSACTIONS_HEADER = "Date,Deposit Date,Reservation,Type,Amount,CC Fee,Wheelbase Fee,Credit,Debit";

const RESERVATION = "91000011,Returned,Rio-TEST111,2026-11-20,2026-11-27,36000,36000,280.00";
const CHARGE = "2026-11-20,2026-11-21,#91000011 - Test Guest,Full Reservation Charge,$300.00,$9.00,$0.00,$291.00,$0.00";
const OWNER_REFUND = "2026-11-25,2026-11-25,#91000011 - Test Guest,Owner Refund,($100.00),($3.00),$0.00,$0.00,$0.00";

function parse(reservationRows: string[], transactionRows: string[]) {
  const reservations = [RESERVATIONS_HEADER, ...reservationRows].join("\n");
  const transactions = [TRANSACTIONS_HEADER, ...transactionRows].join("\n");
  const parsed = wheelbaseMapper.parse({
    reservations: { filename: "booking-export.csv", text: reservations, bytes: reservations.length },
    transactions: { filename: "transactions-export.csv", text: transactions, bytes: transactions.length },
  });
  if (!parsed.ok) throw new Error(`parse failed: ${parsed.error}`);
  assert.equal(JSON.stringify(parsed.value).includes("Test Guest"), false);
  return parsed.value;
}

describe("owner refund type matching", () => {
  test("is case and space insensitive, including underscores", () => {
    for (const label of ["Owner Refund", "owner refund", "owner_refund", "OWNER_REFUND", "OwnerRefund", "  owner-refund  "]) {
      assert.equal(isOwnerRefundType(label), true, label);
    }
    assert.equal(isOwnerRefundType("Refund"), false);
    assert.equal(isOwnerRefundType("Reversal"), false);
    assert.equal(isOwnerRefundType("Legacy Adjustment"), false);
    assert.equal(isOwnerRefundType("Partial Refund"), false);
  });

  test("always deducts, whether Amount, Credit, or Debit is signed", () => {
    // Credit/Debit already show a net clawback (Reversal shape).
    assert.deepEqual(ownerRefundMovement(-10000, 0, 9700, -300, 0), {
      credit: 0,
      debit: 9700,
      ccFee: -300,
      wheelbaseFee: 0,
    });
    // Same net reported as a credit instead of a debit.
    assert.deepEqual(ownerRefundMovement(10000, 9700, 0, 300, 0), {
      credit: 0,
      debit: 9700,
      ccFee: -300,
      wheelbaseFee: 0,
    });
    // Credit and Debit both zero: |Amount| minus returned fees.
    assert.deepEqual(ownerRefundMovement(-10000, 0, 0, -300, 0), {
      credit: 0,
      debit: 9700,
      ccFee: -300,
      wheelbaseFee: 0,
    });
    assert.deepEqual(ownerRefundMovement(10000, 0, 0, 300, 0), {
      credit: 0,
      debit: 9700,
      ccFee: -300,
      wheelbaseFee: 0,
    });
  });
});

describe("wheelbase owner refunds", () => {
  test("an Owner Refund is taken out of that trip's payout, not parked for mapping", () => {
    const value = parse([RESERVATION], [CHARGE, OWNER_REFUND]);
    assert.deepEqual(value.reviewItems, []);
    assert.equal(value.trips.length, 1);
    const trip = value.trips[0];
    // Charge payout 291.00. Refund of 100.00 returns a 3.00 card fee, so
    // payout drops by 97.00 and platform fees drop by 3.00.
    assert.equal(trip.payoutCents, 29100 - 9700);
    assert.equal(trip.platformFeesCents, 900 - 300);
    assert.equal(trip.grossCents, 28000);
    assert.equal(trip.countsAsIncome, true);
    assert.equal(trip.error, null);
  });

  test("a positive Amount cell deducts the same amount", () => {
    const positive = OWNER_REFUND.replace("($100.00)", "$100.00").replace("($3.00)", "$3.00");
    const value = parse([RESERVATION], [CHARGE, positive]);
    assert.deepEqual(value.reviewItems, []);
    assert.equal(value.trips[0].payoutCents, 29100 - 9700);
    assert.equal(value.trips[0].platformFeesCents, 900 - 300);
  });

  test("Credit/Debit already filled in are used as the deduction, with either sign", () => {
    const asDebit = "2026-11-25,2026-11-25,#91000011 - Test Guest,Owner Refund,($100.00),($3.00),$0.00,$0.00,$97.00";
    const asCredit = "2026-11-25,2026-11-25,#91000011 - Test Guest,owner_refund,$100.00,$3.00,$0.00,$97.00,$0.00";
    const debit = parse([RESERVATION], [CHARGE, asDebit]);
    const credit = parse([RESERVATION], [CHARGE, asCredit]);
    assert.deepEqual(debit.reviewItems, []);
    assert.deepEqual(credit.reviewItems, []);
    assert.equal(debit.trips[0].payoutCents, 29100 - 9700);
    assert.equal(credit.trips[0].payoutCents, 29100 - 9700);
  });

  test("a typo or related name still needs a mapping", () => {
    const typo = "2026-11-25,2026-11-25,#91000011 - Test Guest,Partial Refund,($100.00),($3.00),$0.00,$0.00,$0.00";
    const value = parse([RESERVATION], [CHARGE, typo]);
    assert.equal(value.trips[0].payoutCents, 29100);
    assert.equal(value.reviewItems.length, 1);
    assert.equal(value.reviewItems[0].kind, "unknown_type");
    assert.equal(value.reviewItems[0].typeRaw, "Partial Refund");
    assert.equal(value.reviewItems[0].externalTripId, "91000011");
  });

  test("without a booking id the row stays in review and does not invent a trip", () => {
    const orphan = "2026-11-25,2026-11-25,Test Guest,Owner Refund,($100.00),($3.00),$0.00,$0.00,$0.00";
    const value = parse([RESERVATION], [CHARGE, orphan]);
    assert.equal(value.trips[0].payoutCents, 29100);
    assert.equal(value.trips.length, 1);
    assert.equal(value.reviewItems.length, 1);
    assert.equal(value.reviewItems[0].kind, "unmatched_booking");
    assert.equal(value.reviewItems[0].typeRaw, "Owner Refund");
    assert.equal(value.reviewItems[0].externalTripId, null);
  });

  test("re-import after an Owner Refund upserts payout and does not add an expense", async () => {
    const env = devEnv(PANAMERICA);
    const created = await call(env, "POST", "/api/portal/admin/cars", {
      ownerId: 1,
      year: 2022,
      make: "Testmake",
      model: "Rio",
      color: "White",
      licensePlate: "TEST111",
      vin: "1TSTCAR0000000111",
    });
    assert.equal(created.status, 201, created.text);
    const carId = (created.data?.car as { id: number }).id;

    async function importAndCommit(transactionRows: string[]) {
      const form = new FormData();
      form.set("reservations", csvFile("booking-export.csv", [RESERVATIONS_HEADER, RESERVATION].join("\n")));
      form.set(
        "transactions",
        csvFile("transactions-export.csv", [TRANSACTIONS_HEADER, ...transactionRows].join("\n"))
      );
      const uploaded = await uploadImport(env, form);
      assert.equal(uploaded.status, 201, uploaded.text);
      const payload = uploaded.data as { import: { id: number }; reviewItems: unknown[] };
      const committed = await call(env, "POST", `/api/portal/admin/imports/${payload.import.id}/commit`);
      assert.equal(committed.status, 200, committed.text);
      return payload;
    }

    const before = await importAndCommit([CHARGE]);
    assert.equal(before.reviewItems.length, 0);

    const after = await importAndCommit([CHARGE, OWNER_REFUND]);
    assert.equal(after.reviewItems.length, 0);

    const trip = await requireDb(env)
      .prepare(
        `SELECT COUNT(*) AS n, MAX(payout_cents) AS payout, MAX(platform_fees_cents) AS fees, MAX(gross_cents) AS gross
         FROM trips WHERE platform = 'wheelbase' AND external_trip_id = '91000011'`
      )
      .bind()
      .first<{ n: number; payout: number; fees: number; gross: number }>();
    assert.equal(Number(trip?.n), 1);
    assert.equal(Number(trip?.payout), 19400);
    assert.equal(Number(trip?.fees), 600);
    assert.equal(Number(trip?.gross), 28000);

    const expenses = await requireDb(env)
      .prepare(`SELECT COUNT(*) AS n FROM expenses WHERE car_id = ?`)
      .bind(carId)
      .first<{ n: number }>();
    assert.equal(Number(expenses?.n), 0);

    const report = await call(env, "GET", `/api/portal/admin/cars/${carId}/report?month=2026-11`);
    assert.equal(report.status, 200, report.text);
    const totals = report.data?.monthTotals as { incomeCents: number; payoutCents: number; expenseCents: number };
    // Income is payout minus tax (none on this fixture), not an expense.
    assert.equal(totals.payoutCents, 19400);
    assert.equal(totals.incomeCents, 19400);
    assert.equal(totals.expenseCents, 0);
  });
});
